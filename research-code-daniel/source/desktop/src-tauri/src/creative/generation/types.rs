//! Job record types (M08.2). `JobRecord` is what is persisted; `JobView` adds the
//! protocol SPEC §12 `generation` projection (`status`, `takes`, `estimate`) that
//! commands return and events carry.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::creative::store::CreatedBy;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Draft,
    Queued,
    Accepted,
    Polling,
    Reconciling,
    Complete,
    Failed,
    Cancelled,
}

impl JobState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            JobState::Complete | JobState::Failed | JobState::Cancelled
        )
    }

    /// Credits are held against the allowance while a job can still be charged.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            JobState::Queued | JobState::Accepted | JobState::Polling | JobState::Reconciling
        )
    }

    /// SPEC §12 `generation.status`.
    pub fn spec_status(self) -> &'static str {
        match self {
            JobState::Draft | JobState::Queued | JobState::Accepted => "queued",
            JobState::Polling | JobState::Reconciling => "running",
            JobState::Complete => "done",
            JobState::Failed | JobState::Cancelled => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    pub asset_id: String,
    pub sha256: String,
}

/// What a caller supplies. `model` is always explicit; nothing is defaulted.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRequest {
    pub kind: String,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub references: Vec<Reference>,
    #[serde(default)]
    pub handoff_id: Option<String>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub created_by: CreatedBy,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Estimate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// The actual charge. `None`: nothing was submitted, so nothing was charged.
/// `Unknown`: the job reached the provider but no amount was reported.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Charge {
    None,
    Known { credits: f64 },
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub n: u32,
    pub sent_at: i64,
    /// `sent` (in flight or never answered), `accepted`, `rejected`, `unknown`.
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub at: i64,
    /// `accepted`, `reconciled`, `poll`, `completed`, `cancel`, `failed`, `user`.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutputState {
    Pending,
    Downloaded,
    Imported,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputRecord {
    pub provider_output_id: String,
    pub name: String,
    pub mime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_sha256: Option<String>,
    pub state: OutputState,
    /// Bytes on disk in the resumable download.
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<String>,
    #[serde(default)]
    pub verify_failures: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    /// `acceptance_unknown`, `rejected`, `provider_failed`, `output_failed`.
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub id: String,
    pub project_id: String,
    /// ULID, sent to the provider as the client reference.
    pub request_id: String,
    pub idempotency_key: String,
    /// sha256 of the canonical request (see [`request_hash`]).
    pub request_hash: String,
    pub kind: String,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    pub params: Value,
    pub references: Vec<Reference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,
    pub created_by: CreatedBy,
    pub state: JobState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_job_id: Option<String>,
    pub attempts: Vec<Attempt>,
    pub receipts: Vec<Receipt>,
    pub outputs: Vec<OutputRecord>,
    /// True once the provider's completion (its output list) has been recorded.
    #[serde(default)]
    pub outputs_listed: bool,
    pub estimate: Estimate,
    pub charge: Charge,
    /// Set on cancel: what was asked, and that billing is the provider's rule.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    #[serde(default)]
    pub poll_failures: u32,
    #[serde(default)]
    pub reconcile_failures: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_at: Option<i64>,
    /// First dispatch to the provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Take {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<String>,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The record plus its SPEC §12 `generation` fields. `state` is the M08.2 state;
/// `status` is the coarse SPEC value.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    #[serde(flatten)]
    pub record: JobRecord,
    pub status: &'static str,
    pub takes: Vec<Take>,
}

impl JobRecord {
    pub fn view(&self) -> JobView {
        let takes = self
            .outputs
            .iter()
            .map(|o| Take {
                id: o.provider_output_id.clone(),
                asset_id: o.asset_id.clone(),
                status: match o.state {
                    OutputState::Imported => "done",
                    OutputState::Failed => "failed",
                    _ => "running",
                },
                error: o.error.clone(),
            })
            .collect();
        JobView {
            record: self.clone(),
            status: self.state.spec_status(),
            takes,
        }
    }
}

/// Recursively key-sorted JSON, so equal requests hash equally.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap(),
                        canonical_json(&map[k])
                    )
                })
                .collect();
            format!("{{{}}}", body.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => other.to_string(),
    }
}

/// Hash of everything that decides what the provider is asked to make. It leaves
/// out the idempotency key, handoff and creator: those do not change the paid work.
pub fn request_hash(req: &JobRequest) -> String {
    let refs: Vec<Value> = req
        .references
        .iter()
        .map(|r| serde_json::json!({ "assetId": r.asset_id, "sha256": r.sha256 }))
        .collect();
    let canonical = canonical_json(&serde_json::json!({
        "kind": req.kind,
        "prompt": req.prompt,
        "provider": req.provider,
        "model": req.model,
        "params": if req.params.is_null() { serde_json::json!({}) } else { req.params.clone() },
        "references": refs,
    }));
    Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// A ULID: 48-bit millisecond timestamp, 80 random bits, Crockford base32.
pub fn new_ulid(now_ms: i64) -> String {
    let rand = uuid::Uuid::new_v4();
    let mut n: u128 = ((now_ms.max(0) as u128) & 0xFFFF_FFFF_FFFF) << 80;
    n |= u128::from_be_bytes(*rand.as_bytes()) & ((1u128 << 80) - 1);
    (0..26)
        .rev()
        .map(|i| CROCKFORD[((n >> (i * 5)) & 31) as usize] as char)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(params: Value) -> JobRequest {
        JobRequest {
            kind: "image".into(),
            prompt: "a fox".into(),
            provider: "fake".into(),
            model: "m1".into(),
            params,
            references: vec![],
            handoff_id: None,
            idempotency_key: None,
            created_by: CreatedBy::User,
        }
    }

    #[test]
    fn hash_ignores_key_order_and_null_params() {
        let a = request_hash(&req(serde_json::json!({"a": 1, "b": {"x": 1, "y": 2}})));
        let b = request_hash(&req(serde_json::json!({"b": {"y": 2, "x": 1}, "a": 1})));
        assert_eq!(a, b);
        assert_eq!(
            request_hash(&req(Value::Null)),
            request_hash(&req(serde_json::json!({})))
        );
        assert_ne!(a, request_hash(&req(serde_json::json!({"a": 2}))));
    }

    #[test]
    fn ulid_is_26_crockford_chars_and_sortable() {
        let a = new_ulid(1_700_000_000_000);
        let b = new_ulid(1_700_000_000_001);
        assert_eq!(a.len(), 26);
        assert!(a.bytes().all(|c| CROCKFORD.contains(&c)));
        assert!(a < b);
    }

    #[test]
    fn spec_status_mapping_covers_every_state() {
        use JobState::*;
        let map: Vec<_> = [
            Draft,
            Queued,
            Accepted,
            Polling,
            Reconciling,
            Complete,
            Failed,
            Cancelled,
        ]
        .iter()
        .map(|s| s.spec_status())
        .collect();
        assert_eq!(
            map,
            ["queued", "queued", "queued", "running", "running", "done", "failed", "failed"]
        );
    }
}
