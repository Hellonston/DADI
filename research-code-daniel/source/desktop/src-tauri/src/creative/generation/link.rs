use std::sync::Arc;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{
    engine::Engine,
    types::{canonical_json, Estimate, JobRecord, JobRequest, Reference},
};
use crate::creative::{
    brief::hex,
    handoff,
    store::{now_millis, CreatedBy, CreativeError, ProjectStore, Result},
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkRequest {
    kind: String,
    prompt: String,
    model: String,
    #[serde(default)]
    params: serde_json::Map<String, Value>,
    #[serde(default)]
    reference_asset_ids: Vec<String>,
    #[serde(default)]
    handoff_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Mutation {
    pub device_id: String,
    pub idem: String,
    pub project_id: String,
    pub project_path: String,
    request: LinkRequest,
    references: Vec<Reference>,
    #[serde(default)]
    pub preparation_id: Option<String>,
    #[serde(default)]
    pub submission_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    request_hash: String,
    account: String,
    estimate: Estimate,
    prepared_at: i64,
    expires_at: i64,
}

pub struct LinkGeneration {
    assets: Arc<ProjectStore>,
    engine: Arc<Engine>,
    provider: String,
    account: String,
    database: Connection,
}

fn valid_ulid(value: &str) -> bool {
    value.len() == 26
        && value.as_bytes()[0] <= b'7'
        && value
            .bytes()
            .all(|byte| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&byte))
}

fn refusal(reason: &'static str) -> CreativeError {
    CreativeError::new(reason, "Prepare and confirm this generation again.")
}

impl LinkGeneration {
    pub fn open(
        assets: Arc<ProjectStore>,
        engine: Arc<Engine>,
        provider: &str,
        account: &str,
    ) -> Result<Self> {
        let database = Connection::open(assets.dir().join("link-preparations.sqlite"))?;
        database.busy_timeout(std::time::Duration::from_secs(5))?;
        database.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS preparations(device_id TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(device_id,id));")?;
        Ok(Self {
            assets,
            engine,
            provider: provider.into(),
            account: account.into(),
            database,
        })
    }

    fn resolve(&self, input: &Mutation) -> Result<(JobRequest, String)> {
        let request = &input.request;
        if input.device_id.is_empty()
            || !valid_ulid(&input.idem)
            || input
                .submission_id
                .as_deref()
                .is_some_and(|id| !valid_ulid(id))
            || request.prompt.trim().is_empty()
            || request.prompt.len() > 20000
            || !["image", "video"].contains(&request.kind.as_str())
            || request.reference_asset_ids.len() > 16
        {
            return Err(refusal("preparation_mismatch"));
        }
        let mut references = Vec::new();
        for id in &request.reference_asset_ids {
            let asset = self
                .assets
                .get(id)
                .map_err(|_| refusal("reference_rejected"))?;
            references.push(Reference {
                asset_id: id.clone(),
                sha256: asset.sha256,
            });
        }
        if references != input.references {
            return Err(refusal("reference_changed"));
        }
        if let Some(id) = &request.handoff_id {
            let package = handoff::get(&self.assets, id)?;
            if references.iter().any(|reference| {
                !package.assets.iter().any(|asset| {
                    asset.asset_id == reference.asset_id && asset.sha256 == reference.sha256
                })
            }) {
                return Err(refusal("reference_rejected"));
            }
        }
        let mut public = json!({"projectId":input.project_id,"kind":request.kind,"prompt":request.prompt,"model":request.model,"params":request.params,"references":references});
        if let Some(id) = &request.handoff_id {
            public["handoffId"] = json!(id);
        }
        let hash = hex(&Sha256::digest(canonical_json(&public).as_bytes()));
        let native = self.native_request(input, references);
        Ok((native, hash))
    }

    fn native_request(&self, input: &Mutation, references: Vec<Reference>) -> JobRequest {
        let request = &input.request;
        JobRequest {
            kind: request.kind.clone(),
            prompt: request.prompt.clone(),
            provider: self.provider.clone(),
            model: request.model.clone(),
            params: Value::Object(request.params.clone()),
            references,
            handoff_id: request.handoff_id.clone(),
            idempotency_key: None,
            created_by: CreatedBy::default(),
        }
    }

    fn saved(&self, device: &str, id: &str) -> Result<Saved> {
        let value: Option<String> = self
            .database
            .query_row(
                "SELECT data FROM preparations WHERE device_id=?1 AND id=?2",
                params![device, id],
                |row| row.get(0),
            )
            .optional()?;
        serde_json::from_str(&value.ok_or_else(|| refusal("preparation_expired"))?)
            .map_err(|_| refusal("preparation_expired"))
    }

    pub fn prepare(&self, input: &Mutation, now: i64) -> Result<Value> {
        let (request, hash) = self.resolve(input)?;
        if let Ok(saved) = self.saved(&input.device_id, &input.idem) {
            if saved.request_hash != hash || saved.account != self.account {
                return Err(refusal("idempotency_mismatch"));
            }
            return Ok(public(&input.idem, &input.project_id, &saved));
        }
        let saved = Saved {
            request_hash: hash,
            account: self.account.clone(),
            estimate: self.engine.estimate(&request)?,
            prepared_at: now,
            expires_at: now + 300000,
        };
        self.database.execute(
            "INSERT INTO preparations(device_id,id,data) VALUES(?1,?2,?3)",
            params![
                input.device_id,
                input.idem,
                serde_json::to_string(&saved).map_err(|_| refusal("preparation_mismatch"))?
            ],
        )?;
        Ok(public(&input.idem, &input.project_id, &saved))
    }

    pub fn start(&self, input: &Mutation, now: i64) -> Result<JobRecord> {
        if input.device_id.is_empty()
            || !valid_ulid(&input.idem)
            || input
                .submission_id
                .as_deref()
                .is_some_and(|id| !valid_ulid(id))
        {
            return Err(refusal("preparation_mismatch"));
        }
        let mut request = self.native_request(input, input.references.clone());
        request.idempotency_key = Some(format!(
            "link:{}:{}",
            input.device_id,
            input.submission_id.as_deref().unwrap_or(&input.idem)
        ));
        if let Some(previous) = self
            .engine
            .jobs()
            .list()?
            .into_iter()
            .find(|job| Some(&job.idempotency_key) == request.idempotency_key.as_ref())
        {
            if previous.request_hash != super::types::request_hash(&request)
                || previous.handoff_id != request.handoff_id
            {
                return Err(refusal("idempotency_mismatch"));
            }
            return Ok(previous);
        }
        let (mut resolved, hash) = self.resolve(input)?;
        let saved = self.saved(
            &input.device_id,
            input
                .preparation_id
                .as_deref()
                .ok_or_else(|| refusal("confirmation_required"))?,
        )?;
        if saved.request_hash != hash {
            return Err(refusal("preparation_mismatch"));
        }
        resolved.idempotency_key = request.idempotency_key;
        if now >= saved.expires_at {
            return Err(refusal("preparation_expired"));
        }
        if self.account != saved.account {
            return Err(refusal("account_changed"));
        }
        self.engine.start_confirmed(&resolved, saved.estimate)
    }
}

fn public(id: &str, project_id: &str, saved: &Saved) -> Value {
    let mut estimate = json!({"credits":saved.estimate.credits});
    if let Some(duration) = saved.estimate.duration_ms {
        estimate["durationMs"] = json!(duration);
    }
    json!({"preparation":{"id":id,"projectId":project_id,"requestHash":saved.request_hash,"estimate":estimate,"preparedAt":saved.prepared_at,"expiresAt":saved.expires_at}})
}

pub fn handle(app: &tauri::AppHandle, action: &str, input: Value) -> Value {
    use tauri::Manager;
    let result = (|| -> Result<Value> {
        let state = app.state::<crate::connectors::ConnectorsState>();
        if !crate::connectors::magnific::generation_available(&state) {
            return Err(refusal("connector_unavailable"));
        }
        if action == "generation.catalog" {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Catalog {
                device_id: String,
                project_id: String,
                project_path: String,
            }
            let request: Catalog =
                serde_json::from_value(input).map_err(|_| refusal("preparation_mismatch"))?;
            if request.device_id.is_empty()
                || request.project_id.is_empty()
                || request.project_path.is_empty()
            {
                return Err(refusal("preparation_mismatch"));
            }
            let catalog = state
                .magnific
                .get()
                .and_then(|adapter| adapter.catalog())
                .ok_or_else(|| refusal("connector_unavailable"))?;
            let models: Vec<Value> = catalog
                .models
                .iter()
                .filter_map(|model| {
                    let kind = match model.tool.as_str() {
                        "images_generate" => "image",
                        "video_generate" => "video",
                        _ => return None,
                    };
                    let parameters: Vec<Value> = model
                        .params
                        .iter()
                        .filter(|parameter| editable_parameter(&parameter.name))
                        .map(|parameter| json!(parameter))
                        .collect();
                    Some(json!({"id":model.id,"kind":kind,"params":parameters}))
                })
                .collect();
            return Ok(
                json!({"catalog":{"fetchedAt":catalog.fetched_at,"fresh":true,"models":models}}),
            );
        }
        let input: Mutation =
            serde_json::from_value(input).map_err(|_| refusal("preparation_mismatch"))?;
        let account = state
            .registry
            .list()
            .into_iter()
            .find(|view| view.id == crate::connectors::magnific::CONNECTOR_ID)
            .and_then(|view| view.status.capabilities)
            .map(|capabilities| capabilities.account_id)
            .ok_or_else(|| refusal("account_changed"))?;
        let assets = crate::creative::project(app, &input.project_path)?;
        let engine = crate::creative::engine(app, &input.project_path)?;
        let link = LinkGeneration::open(assets, engine.clone(), "magnific", &account)?;
        match action {
            "generation.prepare" => link.prepare(&input, now_millis()),
            "generation.start" => {
                let job = link.start(&input, now_millis())?;
                if !job.state.is_terminal() {
                    app.state::<super::GenerationRegistry>().spawn(
                        &crate::creative::store::project_key(&input.project_path),
                        engine,
                        job.id.clone(),
                    );
                }
                Ok(json!({"job":job}))
            }
            _ => Err(refusal("capability_unavailable")),
        }
    })();
    match result {
        Ok(value) => json!({"ok":true,"result":value}),
        Err(error) => {
            let reason = match error.code {
                "preparation_expired"
                | "confirmation_required"
                | "preparation_mismatch"
                | "idempotency_mismatch"
                | "account_changed"
                | "estimate_changed"
                | "reference_rejected"
                | "reference_changed"
                | "credit_allowance_exceeded"
                | "estimate_unknown"
                | "connector_unavailable" => error.code,
                "allowance_exceeded" => "credit_allowance_exceeded",
                _ => "connector_unavailable",
            };
            json!({"ok":false,"code":"unavailable","error":{"message":"The generation could not start. Prepare and confirm again.","data":{"reason":reason}}})
        }
    }
}

fn editable_parameter(name: &str) -> bool {
    let lower = name.to_lowercase();
    ![
        "client_ref",
        "folder_id",
        "model",
        "mode",
        "slug",
        "references",
        "reference_images",
        "reference_ids",
        "reference_creation_ids",
        "image_references",
    ]
    .contains(&lower.as_str())
        && ![
            "key",
            "token",
            "secret",
            "password",
            "credential",
            "authorization",
            "account",
        ]
        .iter()
        .any(|word| lower.contains(word))
}

#[cfg(test)]
mod tests {
    use super::super::{
        engine::{EngineConfig, Providers},
        fake::{FakeProvider, Faults},
        jobs::JobStore,
    };
    use super::*;

    struct Fixture {
        _root: tempfile::TempDir,
        assets: Arc<ProjectStore>,
        engine: Arc<Engine>,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let project = root.path().join("project");
            std::fs::create_dir(&project).unwrap();
            let assets = Arc::new(
                ProjectStore::open_with(
                    &root.path().join("store"),
                    &project.to_string_lossy(),
                    Box::new(|| None),
                )
                .unwrap(),
            );
            let jobs = Arc::new(JobStore::open(assets.dir(), assets.project_id()).unwrap());
            let providers = Arc::new(Providers::default());
            providers.register(Arc::new(FakeProvider::new(
                &root.path().join("remote"),
                Faults::default(),
            )));
            let engine = Arc::new(Engine::new(
                jobs,
                assets.clone(),
                providers,
                EngineConfig::default(),
            ));
            Self {
                _root: root,
                assets,
                engine,
            }
        }
        fn link(&self, account: &str) -> LinkGeneration {
            LinkGeneration::open(self.assets.clone(), self.engine.clone(), "fake", account).unwrap()
        }
        fn input() -> Mutation {
            serde_json::from_value(json!({"deviceId":"phone","idem":"00000000000000000000000031","projectId":"project","projectPath":"project","request":{"kind":"image","prompt":"A fox","model":"fake-1"},"references":[]})).unwrap()
        }
    }

    #[test]
    fn preparation_survives_reopen_and_one_confirmation_creates_one_queued_job() {
        let fixture = Fixture::new();
        let mut input = Fixture::input();
        let first = fixture.link("account").prepare(&input, 1000).unwrap();
        assert_eq!(
            first,
            fixture.link("account").prepare(&input, 2000).unwrap()
        );
        assert!(fixture.engine.jobs().list().unwrap().is_empty());
        input.preparation_id = Some(input.idem.clone());
        input.idem = "00000000000000000000000032".into();
        let job = fixture.link("account").start(&input, 3000).unwrap();
        assert_eq!(
            job.id,
            fixture.link("account").start(&input, 400000).unwrap().id
        );
        assert_eq!(fixture.engine.jobs().list().unwrap().len(), 1);
        assert_eq!(
            first["preparation"]["estimate"]["credits"],
            json!(job.estimate.credits)
        );
    }

    #[test]
    fn expired_changed_or_foreign_confirmations_queue_no_work() {
        let fixture = Fixture::new();
        let mut input = Fixture::input();
        fixture.link("account").prepare(&input, 1000).unwrap();
        input.preparation_id = Some(input.idem.clone());
        input.idem = "00000000000000000000000032".into();
        assert_eq!(
            fixture
                .link("account")
                .start(&input, 301000)
                .unwrap_err()
                .code,
            "preparation_expired"
        );
        assert_eq!(
            fixture
                .link("other-account")
                .start(&input, 2000)
                .unwrap_err()
                .code,
            "account_changed"
        );
        input.request.prompt = "Changed request".into();
        assert_eq!(
            fixture
                .link("account")
                .start(&input, 2000)
                .unwrap_err()
                .code,
            "preparation_mismatch"
        );
        input.request.prompt = "A fox".into();
        input.device_id = "other-phone".into();
        assert_eq!(
            fixture
                .link("account")
                .start(&input, 2000)
                .unwrap_err()
                .code,
            "preparation_expired"
        );
        assert!(fixture.engine.jobs().list().unwrap().is_empty());
    }

    #[test]
    fn refreshing_an_estimate_keeps_one_business_submission_identity() {
        let fixture = Fixture::new();
        let mut input = Fixture::input();
        fixture.link("account").prepare(&input, 1000).unwrap();
        input.preparation_id = Some(input.idem.clone());
        input.idem = "00000000000000000000000032".into();
        input.submission_id = Some("00000000000000000000000039".into());
        let first = fixture.link("account").start(&input, 2000).unwrap();
        input.idem = "00000000000000000000000033".into();
        fixture.link("account").prepare(&input, 302000).unwrap();
        input.preparation_id = Some(input.idem.clone());
        input.idem = "00000000000000000000000034".into();
        assert_eq!(
            fixture.link("account").start(&input, 303000).unwrap().id,
            first.id
        );
        assert_eq!(fixture.engine.jobs().list().unwrap().len(), 1);
        input.request.prompt = "Different work".into();
        input.idem = "00000000000000000000000035".into();
        fixture.link("account").prepare(&input, 304000).unwrap();
        input.preparation_id = Some(input.idem.clone());
        input.idem = "00000000000000000000000036".into();
        assert_eq!(
            fixture
                .link("account")
                .start(&input, 305000)
                .unwrap_err()
                .code,
            "idempotency_mismatch"
        );
        assert_eq!(fixture.engine.jobs().list().unwrap().len(), 1);
    }

    #[test]
    fn native_request_hash_matches_the_shared_phone_protocol_vector() {
        let fixture = Fixture::new();
        let vector: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../protocol/vectors/generation-submission.json"
        )))
        .unwrap();
        let mut raw = vector["videoRequest"].clone();
        let project = raw.as_object_mut().unwrap().remove("projectId").unwrap();
        let mut input = Fixture::input();
        input.project_id = project.as_str().unwrap().into();
        input.request = serde_json::from_value(raw).unwrap();
        let (_, hash) = fixture.link("account").resolve(&input).unwrap();
        assert_eq!(
            hash,
            vector["videoPreparation"]["preparation"]["requestHash"]
                .as_str()
                .unwrap()
        );
    }

    #[test]
    fn engine_requires_the_estimate_the_owner_confirmed() {
        let fixture = Fixture::new();
        let input = Fixture::input();
        let (request, _) = fixture.link("account").resolve(&input).unwrap();
        let mut estimate = fixture.engine.estimate(&request).unwrap();
        estimate.credits = Some(999999.0);
        assert_eq!(
            fixture
                .engine
                .start_confirmed(&request, estimate)
                .unwrap_err()
                .code,
            "estimate_changed"
        );
        assert!(fixture.engine.jobs().list().unwrap().is_empty());
    }
}
