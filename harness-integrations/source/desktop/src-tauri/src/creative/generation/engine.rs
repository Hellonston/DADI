//! The job engine: drives persisted jobs one step at a time.
//!
//! Invariants (M08.2):
//! - Request identity and the *attempt* are persisted before `submit` is called.
//! - Acceptance is persisted as soon as the provider returns an id.
//! - A send with no recorded acceptance is never repeated. It goes to Reconciling,
//!   is looked up with `find_by_client_ref`, and otherwise fails with
//!   "Acceptance unknown; not resubmitted" for the user to decide.
//! - Polling, downloading and importing only ever read provider state.
//! - Each provider output id is imported once.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::jobs::JobStore;
use super::provider::*;
use super::types::*;
use crate::creative::store::{now_millis, CreativeError, ImportOptions, ProjectStore, Result};

pub const ACCEPTANCE_UNKNOWN: &str = "Acceptance unknown; not resubmitted";
pub const CANCEL_BILLING_NOTE: &str =
    "Cancel was requested. Whether a cancelled job is billed is the provider's rule; the recorded charge is what the provider reported.";

#[derive(Default)]
pub struct Providers {
    map: RwLock<HashMap<String, Arc<dyn Provider>>>,
}

impl Providers {
    #[allow(dead_code)] // called by provider tasks once they land
    pub fn register(&self, provider: Arc<dyn Provider>) {
        self.map
            .write()
            .unwrap()
            .insert(provider.id().to_string(), provider);
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn Provider>> {
        self.map.read().unwrap().get(id).cloned()
    }

    pub fn all(&self) -> Vec<Arc<dyn Provider>> {
        self.map.read().unwrap().values().cloned().collect()
    }
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub poll_interval: Duration,
    /// Consecutive failed polls or downloads after which `run_job` returns and
    /// leaves the job to the next recovery pass. The job is never failed for it.
    pub max_idle_failures: u32,
    pub reconcile_retries: u32,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(3),
            max_idle_failures: 40,
            reconcile_retries: 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Continue,
    Wait,
    Done,
    /// Cannot make progress now (provider missing or repeatedly unreachable).
    Blocked,
}

pub struct Engine {
    jobs: Arc<JobStore>,
    assets: Arc<ProjectStore>,
    providers: Arc<Providers>,
    cfg: EngineConfig,
    project_path: Option<String>,
    notify: Box<dyn Fn(&JobView) + Send + Sync>,
    hook: Box<dyn Fn(&str) + Send + Sync>,
}

impl Engine {
    pub fn new(
        jobs: Arc<JobStore>,
        assets: Arc<ProjectStore>,
        providers: Arc<Providers>,
        cfg: EngineConfig,
    ) -> Self {
        Self {
            jobs,
            assets,
            providers,
            cfg,
            project_path: None,
            notify: Box::new(|_| {}),
            hook: Box::new(|_| {}),
        }
    }

    pub fn with_notify(mut self, f: impl Fn(&JobView) + Send + Sync + 'static) -> Self {
        self.notify = Box::new(f);
        self
    }

    /// Named points in the flow, for fault injection. Production sets none.
    #[allow(dead_code)] // fault injection: tests and the fault runner
    pub fn with_hook(mut self, f: impl Fn(&str) + Send + Sync + 'static) -> Self {
        self.hook = Box::new(f);
        self
    }

    pub fn jobs(&self) -> &Arc<JobStore> {
        &self.jobs
    }

    fn point(&self, name: &str) {
        (self.hook)(name);
    }

    fn update(&self, id: &str, f: impl FnOnce(&mut JobRecord) -> Result<()>) -> Result<JobRecord> {
        let record = self.jobs.update(id, f)?;
        (self.notify)(&record.view());
        Ok(record)
    }

    fn provider_request(&self, job: &JobRecord) -> ProviderRequest {
        ProviderRequest {
            client_ref: job.request_id.clone(),
            kind: job.kind.clone(),
            prompt: job.prompt.clone(),
            model: job.model.clone(),
            params: job.params.clone(),
            references: job.references.clone(),
        }
    }

    fn provider_for(&self, name: &str) -> Result<Arc<dyn Provider>> {
        let provider = self.providers.get(name).ok_or_else(|| {
            CreativeError::new(
                "provider_unavailable",
                format!("provider `{name}` is not available"),
            )
        })?;
        let Some(path) = self.project_path.clone() else {
            return Ok(provider);
        };
        Ok(provider
            .scoped(&Scope {
                project_path: path,
                assets: self.assets.clone(),
            })
            .unwrap_or(provider))
    }

    pub fn with_project_path(mut self, path: &str) -> Self {
        self.project_path = Some(path.to_string());
        self
    }

    // ---- create / estimate ------------------------------------------------

    pub fn estimate(&self, req: &JobRequest) -> Result<Estimate> {
        let provider = self.provider_for(&req.provider)?;
        validate_request(&*provider, req)?;
        provider
            .estimate(&ProviderRequest {
                client_ref: String::new(),
                kind: req.kind.clone(),
                prompt: req.prompt.clone(),
                model: req.model.clone(),
                params: req.params.clone(),
                references: req.references.clone(),
            })
            .map_err(|e| CreativeError::new("provider_error", e.to_string()))
    }

    /// Creates (or finds, by idempotency key) the job and queues it. The estimate is
    /// checked against the allowance before anything can be sent.
    pub fn start(&self, req: &JobRequest) -> Result<JobRecord> {
        self.enqueue_estimated(req, self.estimate(req)?)
    }

    pub fn start_confirmed(&self, req: &JobRequest, expected: Estimate) -> Result<JobRecord> {
        let current = self.estimate(req)?;
        if current != expected {
            return Err(CreativeError::new(
                "estimate_changed",
                "The generation estimate changed. Prepare and confirm again.",
            ));
        }
        self.enqueue_estimated(req, current)
    }

    fn enqueue_estimated(&self, req: &JobRequest, estimate: Estimate) -> Result<JobRecord> {
        let (draft, created) = self.jobs.create(req, estimate)?;
        if !created && draft.state != JobState::Draft {
            return Ok(draft);
        }
        (self.notify)(&draft.view());
        let queued = match self.jobs.enqueue(&draft.id) {
            Ok(q) => q,
            Err(e) => {
                // Never submitted, so nothing to keep: the caller gets the error.
                if created {
                    self.jobs.discard_draft(&draft.id).ok();
                }
                return Err(e);
            }
        };
        (self.notify)(&queued.view());
        Ok(queued)
    }

    pub fn resubmit(&self, id: &str) -> Result<JobRecord> {
        let record = self.jobs.resubmit(id)?;
        (self.notify)(&record.view());
        Ok(record)
    }

    /// Jobs that were mid-flight when the process last stopped.
    pub fn recoverable(&self) -> Result<Vec<String>> {
        Ok(self
            .jobs
            .list()?
            .into_iter()
            .filter(|j| j.state.is_active())
            .map(|j| j.id)
            .collect())
    }

    // ---- driving ------------------------------------------------------------

    /// Runs `advance` until the job is terminal or cannot progress.
    pub fn run_job(&self, id: &str) -> Result<Step> {
        loop {
            match self.advance(id)? {
                Step::Continue => {}
                Step::Wait => {
                    if !self.cfg.poll_interval.is_zero() {
                        std::thread::sleep(self.cfg.poll_interval);
                    }
                }
                other => return Ok(other),
            }
        }
    }

    pub fn advance(&self, id: &str) -> Result<Step> {
        let job = self.jobs.get(id)?;
        match job.state {
            JobState::Draft | JobState::Complete | JobState::Failed | JobState::Cancelled => {
                Ok(Step::Done)
            }
            JobState::Queued => self.dispatch(job),
            JobState::Reconciling => self.reconcile(job),
            JobState::Accepted => {
                self.update(id, |j| {
                    if j.state == JobState::Accepted {
                        j.state = JobState::Polling;
                    }
                    Ok(())
                })?;
                Ok(Step::Continue)
            }
            JobState::Polling => self.poll(job),
        }
    }

    fn dispatch(&self, job: JobRecord) -> Result<Step> {
        // An attempt with no answer: the request may have reached the provider.
        // Never send again; find out instead.
        if job.attempts.iter().any(|a| a.outcome == "sent") {
            self.update(&job.id, |j| {
                if j.state == JobState::Queued {
                    j.state = JobState::Reconciling;
                    j.receipts.push(receipt(
                        "reconciled",
                        None,
                        None,
                        Some("send interrupted before acceptance was recorded"),
                    ));
                }
                Ok(())
            })?;
            return Ok(Step::Continue);
        }
        let provider = match self.provider_for(&job.provider) {
            Ok(p) => p,
            Err(_) => return Ok(Step::Blocked),
        };
        // Write-ahead: the attempt is durable before the request leaves.
        let n = job.attempts.len() as u32 + 1;
        let recorded = self.update(&job.id, |j| {
            if j.state != JobState::Queued || j.attempts.iter().any(|a| a.outcome == "sent") {
                return Err(CreativeError::new(
                    "invalid_state",
                    "job is no longer waiting to be sent",
                ));
            }
            let now = now_millis();
            j.attempts.push(Attempt {
                n,
                sent_at: now,
                outcome: "sent".into(),
                finished_at: None,
                error: None,
            });
            j.started_at.get_or_insert(now);
            Ok(())
        });
        let Ok(job) = recorded else {
            return Ok(Step::Continue);
        };
        self.point("before_send");
        let result = provider.submit(&self.provider_request(&job));
        self.point("send_returned");
        match result {
            Ok(accepted) => {
                self.update(&job.id, |j| {
                    resolve_attempt(j, "accepted", None);
                    accept(j, accepted.provider_job_id, "accepted");
                    Ok(())
                })?;
                self.point("after_acceptance");
                Ok(Step::Continue)
            }
            Err(e) if matches!(e.kind, ErrorKind::Rejected | ErrorKind::Unsupported) => {
                self.update(&job.id, |j| {
                    resolve_attempt(j, "rejected", Some(e.message.clone()));
                    fail(
                        j,
                        e.code.as_deref().unwrap_or("rejected"),
                        &e.message,
                        Charge::None,
                    );
                    Ok(())
                })?;
                Ok(Step::Done)
            }
            Err(e) => {
                self.update(&job.id, |j| {
                    resolve_attempt(j, "unknown", Some(e.message.clone()));
                    j.state = JobState::Reconciling;
                    j.last_error = Some(e.message.clone());
                    j.receipts.push(receipt(
                        "reconciled",
                        None,
                        None,
                        Some("no acceptance received; looking the job up"),
                    ));
                    Ok(())
                })?;
                Ok(Step::Continue)
            }
        }
    }

    fn reconcile(&self, job: JobRecord) -> Result<Step> {
        let Ok(provider) = self.provider_for(&job.provider) else {
            return Ok(Step::Blocked);
        };
        let unknown = |engine: &Self, reason: &str| -> Result<Step> {
            engine.update(&job.id, |j| {
                fail(j, "acceptance_unknown", ACCEPTANCE_UNKNOWN, Charge::Unknown);
                j.receipts.push(receipt("failed", None, None, Some(reason)));
                Ok(())
            })?;
            Ok(Step::Done)
        };
        if !provider.capabilities().find_by_client_ref {
            return unknown(self, "provider cannot look a job up by client reference");
        }
        match provider.find_by_client_ref(&job.request_id) {
            Ok(Some(found)) => {
                self.update(&job.id, |j| {
                    if j.state == JobState::Reconciling {
                        resolve_attempt(j, "accepted", Some("found by client reference".into()));
                        accept(j, found.provider_job_id.clone(), "reconciled");
                    }
                    Ok(())
                })?;
                Ok(Step::Continue)
            }
            Ok(None) => unknown(self, "provider has no job for this client reference"),
            Err(e) if e.kind == ErrorKind::Unsupported => {
                unknown(self, "provider cannot look a job up by client reference")
            }
            Err(e) => {
                let failures = job.reconcile_failures + 1;
                if failures > self.cfg.reconcile_retries {
                    return unknown(self, &format!("lookup kept failing: {}", e.message));
                }
                self.update(&job.id, |j| {
                    j.reconcile_failures = failures;
                    j.last_error = Some(e.message.clone());
                    Ok(())
                })?;
                Ok(Step::Wait)
            }
        }
    }

    fn poll(&self, job: JobRecord) -> Result<Step> {
        if job.outputs_listed {
            return self.import_outputs(job);
        }
        let Ok(provider) = self.provider_for(&job.provider) else {
            return Ok(Step::Blocked);
        };
        let Some(pid) = job.provider_job_id.clone() else {
            return Err(CreativeError::new(
                "store",
                "polling job has no provider job id",
            ));
        };
        self.point("polling");
        match provider.poll(&pid) {
            Err(e) => {
                let failures = job.poll_failures + 1;
                self.update(&job.id, |j| {
                    j.poll_failures = failures;
                    j.last_error = Some(e.message.clone());
                    Ok(())
                })?;
                Ok(if failures >= self.cfg.max_idle_failures {
                    Step::Blocked
                } else {
                    Step::Wait
                })
            }
            Ok(PollStatus::Queued) => self.note_poll(&job, "queued", None),
            Ok(PollStatus::Running { progress }) => self.note_poll(&job, "running", progress),
            Ok(PollStatus::Succeeded { outputs, charge }) => {
                self.record_success(&job.id, outputs, charge)?;
                self.point("after_completion");
                Ok(Step::Continue)
            }
            Ok(PollStatus::Failed { message, charge }) => {
                self.update(&job.id, |j| {
                    if j.state.is_terminal() {
                        return Ok(());
                    }
                    j.receipts
                        .push(receipt("poll", Some(&pid), Some("failed"), Some(&message)));
                    fail(
                        j,
                        "provider_failed",
                        &message,
                        charge.map_or(Charge::Unknown, |credits| Charge::Known { credits }),
                    );
                    Ok(())
                })?;
                Ok(Step::Done)
            }
            Ok(PollStatus::Cancelled { charge }) => {
                self.update(&job.id, |j| {
                    if j.state.is_terminal() {
                        return Ok(());
                    }
                    j.receipts
                        .push(receipt("poll", Some(&pid), Some("cancelled"), None));
                    finish(
                        j,
                        JobState::Cancelled,
                        charge.map_or(Charge::Unknown, |credits| Charge::Known { credits }),
                    );
                    Ok(())
                })?;
                Ok(Step::Done)
            }
        }
    }

    /// Records progress without growing the receipts on every poll: a receipt is
    /// added only when the provider's status changes.
    fn note_poll(&self, job: &JobRecord, status: &str, progress: Option<f64>) -> Result<Step> {
        let detail = progress.map(|p| format!("progress {p:.2}"));
        self.update(&job.id, |j| {
            j.poll_failures = 0;
            j.last_error = None;
            let changed = j
                .receipts
                .iter()
                .rev()
                .find(|r| r.kind == "poll")
                .and_then(|r| r.status.as_deref())
                != Some(status);
            if changed {
                j.receipts.push(receipt(
                    "poll",
                    j.provider_job_id.clone().as_deref(),
                    Some(status),
                    detail.as_deref(),
                ));
            }
            Ok(())
        })?;
        Ok(Step::Wait)
    }

    /// Idempotent: a second completion (duplicate delivery, or a reconcile that
    /// finds an already finished job) neither re-lists nor duplicates outputs.
    pub fn record_success(
        &self,
        id: &str,
        outputs: Vec<OutputRef>,
        charge: Option<f64>,
    ) -> Result<JobRecord> {
        self.update(id, |j| {
            if j.state.is_terminal() || j.outputs_listed {
                return Ok(());
            }
            for out in &outputs {
                if j.outputs.iter().any(|o| o.provider_output_id == out.id) {
                    continue;
                }
                j.outputs.push(OutputRecord {
                    provider_output_id: out.id.clone(),
                    name: out.name.clone(),
                    mime: out.mime.clone(),
                    expected_size: out.size,
                    expected_sha256: out.sha256.clone().map(|s| s.to_ascii_lowercase()),
                    state: OutputState::Pending,
                    bytes: 0,
                    sha256: None,
                    asset_id: None,
                    verify_failures: 0,
                    error: None,
                });
            }
            j.charge = charge.map_or(Charge::Unknown, |credits| Charge::Known { credits });
            j.outputs_listed = true;
            j.poll_failures = 0;
            let pid = j.provider_job_id.clone();
            j.receipts.push(receipt(
                "completed",
                pid.as_deref(),
                Some("succeeded"),
                Some(&format!("{} output(s)", j.outputs.len())),
            ));
            if j.outputs.is_empty() {
                let charge = j.charge;
                fail(
                    j,
                    "output_failed",
                    "the provider reported success with no outputs",
                    charge,
                );
            }
            Ok(())
        })
    }

    // ---- outputs ------------------------------------------------------------

    fn part_path(&self, job: &JobRecord, output_id: &str) -> PathBuf {
        let key: String = Sha256::digest(output_id.as_bytes())
            .iter()
            .take(8)
            .map(|b| format!("{b:02x}"))
            .collect();
        self.assets
            .dir()
            .join("downloads")
            .join(&job.id)
            .join(format!("{key}.part"))
    }

    fn import_outputs(&self, job: JobRecord) -> Result<Step> {
        let Ok(provider) = self.provider_for(&job.provider) else {
            return Ok(Step::Blocked);
        };
        let Some(idx) = job
            .outputs
            .iter()
            .position(|o| matches!(o.state, OutputState::Pending | OutputState::Downloaded))
        else {
            return self.finish_outputs(job);
        };
        let output = job.outputs[idx].clone();
        let part = self.part_path(&job, &output.provider_output_id);
        if output.state == OutputState::Pending {
            // The next pass imports what this one verified.
            return self.download(&*provider, &job, &output, &part);
        }
        self.import_one(&job, &output.provider_output_id, &part)?;
        Ok(Step::Continue)
    }

    fn download(
        &self,
        provider: &dyn Provider,
        job: &JobRecord,
        output: &OutputRecord,
        part: &PathBuf,
    ) -> Result<Step> {
        fs::create_dir_all(part.parent().unwrap())?;
        let mut offset = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
        if output.expected_size.is_some_and(|s| offset > s)
            || (offset > 0 && !provider.capabilities().resumable_downloads)
        {
            fs::remove_file(part).ok();
            offset = 0;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(part)?;
        let pid = job.provider_job_id.clone().unwrap_or_default();
        let oref = OutputRef {
            id: output.provider_output_id.clone(),
            name: output.name.clone(),
            mime: output.mime.clone(),
            size: output.expected_size,
            sha256: output.expected_sha256.clone(),
        };
        let fetched = provider.fetch_outputs(&pid, &oref, offset, &mut file);
        file.flush().ok();
        file.sync_all().ok();
        let on_disk = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
        if let Err(e) = fetched {
            // What arrived stays on disk; the next pass resumes from it.
            let failures = job.poll_failures + 1;
            self.update(&job.id, |j| {
                j.poll_failures = failures;
                j.last_error = Some(format!(
                    "download of {} interrupted at {on_disk} bytes: {}",
                    output.provider_output_id, e.message
                ));
                if let Some(o) = j
                    .outputs
                    .iter_mut()
                    .find(|o| o.provider_output_id == output.provider_output_id)
                {
                    o.bytes = on_disk;
                }
                Ok(())
            })?;
            return Ok(if failures >= self.cfg.max_idle_failures {
                Step::Blocked
            } else {
                Step::Wait
            });
        }
        let (sha, size) = hash_file(part)?;
        let bad = if output.expected_size.is_some_and(|s| s != size) {
            Some(format!(
                "size mismatch: expected {} bytes, received {size}",
                output.expected_size.unwrap()
            ))
        } else if output.expected_sha256.as_ref().is_some_and(|h| *h != sha) {
            Some("sha256 mismatch against the provider's hash".to_string())
        } else {
            None
        };
        if let Some(reason) = bad {
            fs::remove_file(part).ok();
            self.update(&job.id, |j| {
                if let Some(o) = j
                    .outputs
                    .iter_mut()
                    .find(|o| o.provider_output_id == output.provider_output_id)
                {
                    o.verify_failures += 1;
                    o.bytes = 0;
                    o.error = Some(reason.clone());
                    // A second bad download of the same output is final.
                    if o.verify_failures >= 2 {
                        o.state = OutputState::Failed;
                    }
                }
                Ok(())
            })?;
            return Ok(Step::Continue);
        }
        self.update(&job.id, |j| {
            if let Some(o) = j
                .outputs
                .iter_mut()
                .find(|o| o.provider_output_id == output.provider_output_id)
            {
                o.state = OutputState::Downloaded;
                o.bytes = size;
                o.sha256 = Some(sha.clone());
                o.error = None;
            }
            j.poll_failures = 0;
            Ok(())
        })?;
        Ok(Step::Continue)
    }

    fn import_one(&self, job: &JobRecord, output_id: &str, part: &PathBuf) -> Result<()> {
        let fresh = self.jobs.get(&job.id)?;
        let output = fresh
            .outputs
            .iter()
            .find(|o| o.provider_output_id == output_id)
            .cloned()
            .ok_or_else(|| CreativeError::new("store", "output vanished"))?;
        if output.state == OutputState::Imported {
            return Ok(());
        }
        let sha = output
            .sha256
            .clone()
            .ok_or_else(|| CreativeError::new("store", "downloaded output has no hash"))?;
        // Crash window: imported into the asset store but not yet marked here.
        // Recognise our own earlier import instead of importing (and sighting) twice.
        let asset_id = match self.assets.find_by_sha(&sha)? {
            Some(a) if self.assets.has_reference(&a.id, "generation", &job.id)? => a.id,
            _ => {
                let options = ImportOptions {
                    source_kind: Some("generation".into()),
                    original_name: Some(output.name.clone()),
                    parent_asset_ids: job.references.iter().map(|r| r.asset_id.clone()).collect(),
                    created_by: job.created_by.clone(),
                    rights_note: Some(provenance(job, &output)),
                    ..Default::default()
                };
                let outcome = self.assets.import_file(part, options)?;
                self.point("after_import");
                self.assets
                    .add_reference(&outcome.asset.id, "generation", &job.id)?;
                outcome.asset.id
            }
        };
        self.update(&job.id, |j| {
            if let Some(o) = j
                .outputs
                .iter_mut()
                .find(|o| o.provider_output_id == output_id)
            {
                o.state = OutputState::Imported;
                o.asset_id = Some(asset_id.clone());
                o.error = None;
            }
            Ok(())
        })?;
        fs::remove_file(part).ok();
        Ok(())
    }

    fn finish_outputs(&self, job: JobRecord) -> Result<Step> {
        let failed = job
            .outputs
            .iter()
            .find(|o| o.state == OutputState::Failed)
            .cloned();
        self.update(&job.id, |j| {
            if j.state.is_terminal() {
                return Ok(());
            }
            match &failed {
                Some(o) => {
                    let msg = format!(
                        "output {} failed verification: {}",
                        o.provider_output_id,
                        o.error.clone().unwrap_or_default()
                    );
                    let charge = j.charge;
                    fail(j, "output_failed", &msg, charge);
                }
                None => {
                    let charge = j.charge;
                    finish(j, JobState::Complete, charge)
                }
            }
            Ok(())
        })?;
        fs::remove_dir_all(self.assets.dir().join("downloads").join(&job.id)).ok();
        Ok(Step::Done)
    }

    // ---- cancel -------------------------------------------------------------

    pub fn cancel(&self, id: &str) -> Result<JobRecord> {
        let job = self.jobs.get(id)?;
        match job.state {
            s if s.is_terminal() => Ok(job),
            JobState::Draft => {
                self.mark_cancelled(id, Charge::None, "cancelled before it was queued", false)
            }
            JobState::Queued if job.attempts.is_empty() => {
                self.mark_cancelled(id, Charge::None, "cancelled before it was sent", false)
            }
            JobState::Queued | JobState::Reconciling => Err(CreativeError::new(
                "invalid_state",
                "acceptance is not known yet; wait for reconciliation before cancelling",
            )),
            JobState::Accepted | JobState::Polling => {
                let provider = self.provider_for(&job.provider)?;
                if !provider.capabilities().cancel {
                    return Err(CreativeError::new(
                        "unsupported",
                        "this provider does not support cancelling a job",
                    ));
                }
                let pid = job.provider_job_id.clone().unwrap_or_default();
                let outcome = provider
                    .cancel(&pid)
                    .map_err(|e| CreativeError::new("provider_error", e.to_string()))?;
                if !outcome.cancelled {
                    // Finished first: keep going; the poll loop collects the outputs.
                    self.update(id, |j| {
                        j.receipts.push(receipt(
                            "cancel",
                            Some(&pid),
                            Some("refused"),
                            outcome.note.as_deref().or(Some("job had already finished")),
                        ));
                        Ok(())
                    })?;
                    return self.jobs.get(id);
                }
                let charge = outcome
                    .charge
                    .map_or(Charge::Unknown, |credits| Charge::Known { credits });
                self.mark_cancelled(
                    id,
                    charge,
                    outcome
                        .note
                        .as_deref()
                        .unwrap_or("provider accepted the cancel"),
                    true,
                )
            }
            _ => Ok(job),
        }
    }

    fn mark_cancelled(
        &self,
        id: &str,
        charge: Charge,
        detail: &str,
        sent: bool,
    ) -> Result<JobRecord> {
        self.update(id, |j| {
            if j.state.is_terminal() {
                return Ok(());
            }
            let pid = j.provider_job_id.clone();
            j.receipts.push(receipt(
                "cancel",
                pid.as_deref(),
                Some("cancelled"),
                Some(detail),
            ));
            if sent {
                j.cancel_note = Some(CANCEL_BILLING_NOTE.to_string());
            }
            finish(j, JobState::Cancelled, charge);
            Ok(())
        })
    }
}

fn validate_request(provider: &dyn Provider, req: &JobRequest) -> Result<()> {
    let caps = provider.capabilities();
    if !matches!(req.kind.as_str(), "image" | "video") {
        return Err(CreativeError::invalid("kind must be image or video"));
    }
    if req.prompt.trim().is_empty() {
        return Err(CreativeError::invalid("prompt is required"));
    }
    if req.model.trim().is_empty() {
        return Err(CreativeError::invalid("model must be chosen explicitly"));
    }
    if !caps.kinds.is_empty() && !caps.kinds.contains(&req.kind) {
        return Err(CreativeError::invalid(format!(
            "provider `{}` does not support {} generation",
            provider.id(),
            req.kind
        )));
    }
    if !caps.models.is_empty() && !caps.models.contains(&req.model) {
        return Err(CreativeError::invalid(format!(
            "provider `{}` has no model `{}`",
            provider.id(),
            req.model
        )));
    }
    Ok(())
}

fn provenance(job: &JobRecord, output: &OutputRecord) -> String {
    let mut s = format!(
        "Generated by {} model {}; job {}; request {}; provider output {}",
        job.provider, job.model, job.id, job.request_id, output.provider_output_id
    );
    if let Some(h) = &job.handoff_id {
        s.push_str(&format!("; handoff {h}"));
    }
    s
}

fn receipt(
    kind: &str,
    provider_job_id: Option<&str>,
    status: Option<&str>,
    detail: Option<&str>,
) -> Receipt {
    Receipt {
        at: now_millis(),
        kind: kind.into(),
        provider_job_id: provider_job_id.map(str::to_string),
        status: status.map(str::to_string),
        detail: detail.map(str::to_string),
    }
}

fn resolve_attempt(j: &mut JobRecord, outcome: &str, error: Option<String>) {
    if let Some(a) = j
        .attempts
        .iter_mut()
        .rev()
        .find(|a| a.outcome == "sent" || a.outcome == "unknown")
    {
        a.outcome = outcome.into();
        a.finished_at = Some(now_millis());
        if error.is_some() {
            a.error = error;
        }
    }
}

fn accept(j: &mut JobRecord, provider_job_id: String, kind: &str) {
    j.receipts.push(receipt(
        kind,
        Some(&provider_job_id),
        Some("accepted"),
        None,
    ));
    j.provider_job_id = Some(provider_job_id);
    j.state = JobState::Accepted;
    j.reconcile_failures = 0;
    j.last_error = None;
}

fn finish(j: &mut JobRecord, state: JobState, charge: Charge) {
    j.state = state;
    j.charge = charge;
    j.completed_at = Some(now_millis());
}

fn fail(j: &mut JobRecord, code: &str, message: &str, charge: Charge) {
    j.failure = Some(Failure {
        code: code.into(),
        message: message.into(),
    });
    finish(j, JobState::Failed, charge);
}

fn hash_file(path: &PathBuf) -> Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    let mut digest = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
        size += n as u64;
    }
    Ok((
        digest
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
        size,
    ))
}
