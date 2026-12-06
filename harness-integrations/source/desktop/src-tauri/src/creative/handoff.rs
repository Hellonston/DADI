//! Handoff from an approved brief to a generator session (M07.3).
//!
//! A [`HandoffPackage`] is what a generator session may know: the exact reference
//! assets the owner kept, the brief version and hash, the approved brand
//! constraints, copy lines, aspect and duration. It is written once
//! (`handoffs/<id>.json`, never rewritten) and carries its own sha256, so a
//! stored package that was edited is refused on read. The session's tool token
//! is scoped to the package's assets (see `tools::tokens::Scope`).

use std::collections::BTreeSet;
use std::fs;
use std::io::Write;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::brief::{self, canonical, hex};
use super::store::{now_millis, CreativeError, ProjectStore, Result};

pub const COPY_MAX_LINES: usize = 20;
pub const COPY_MAX_CHARS: usize = 500;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefRef {
    pub id: String,
    pub version: u32,
    pub sha256: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRef {
    pub asset_id: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrandPin {
    pub version: u32,
    pub sha256: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPackage {
    pub handoff_id: String,
    pub project_id: String,
    pub brief: BriefRef,
    pub assets: Vec<AssetRef>,
    /// `None` only when the project has no approved brand constraints.
    pub brand_constraints: Option<BrandPin>,
    pub copy: Vec<String>,
    pub aspect_ratio: String,
    pub duration_ms: u64,
    pub created_at: i64,
    /// Over every other field (canonical JSON).
    pub sha256: String,
}

fn package_hash(package: &HandoffPackage) -> String {
    let mut value = serde_json::to_value(package).expect("package serializes");
    value.as_object_mut().expect("object").remove("sha256");
    hex(&Sha256::digest(canonical(&value).as_bytes()))
}

impl HandoffPackage {
    pub fn asset_ids(&self) -> BTreeSet<String> {
        self.assets.iter().map(|a| a.asset_id.clone()).collect()
    }

    /// The same package as `role-handoffs` inputs (`roles/src/handoff.mjs`): one `asset`
    /// input per selected asset and a `brief` input pinned to the version's hash.
    pub fn role_inputs(&self) -> Vec<Value> {
        let mut inputs: Vec<Value> = self
            .assets
            .iter()
            .map(|a| json!({ "kind": "asset", "id": a.asset_id, "sha256": a.sha256 }))
            .collect();
        inputs.push(json!({ "kind": "brief", "id": self.brief.id, "revision": self.brief.sha256 }));
        inputs
    }
}

fn dir(store: &ProjectStore) -> std::path::PathBuf {
    store.dir().join("handoffs")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Builds and stores a package from an **approved** brief version. `selected` are the
/// reference assets to keep (all of the brief's sources when `None`).
pub fn create(
    store: &ProjectStore,
    brief_id: &str,
    version: u32,
    selected: Option<&[String]>,
    copy: &[String],
) -> Result<HandoffPackage> {
    create_with_request(store, brief_id, version, selected, copy, None)
}

pub fn create_with_request(
    store: &ProjectStore,
    brief_id: &str,
    version: u32,
    selected: Option<&[String]>,
    copy: &[String],
    request_id: Option<&str>,
) -> Result<HandoffPackage> {
    if request_id.is_some_and(|id| id.is_empty() || id.len() > 128) {
        return Err(CreativeError::invalid("invalid handoff request id"));
    }
    let view = brief::get(store, brief_id)?;
    let v = view
        .brief
        .versions
        .iter()
        .find(|v| v.version == version)
        .ok_or_else(|| CreativeError::new("not_found", "no such brief version"))?;
    if v.state != "approved" {
        return Err(CreativeError::new(
            "not_approved",
            format!(
                "brief version {version} is {}; only an approved version can be handed off",
                v.state
            ),
        ));
    }
    if !view.intact
        || brief::content_hash(&v.content) != v.sha256
        || v.approval.as_ref().map(|a| a.sha256.as_str()) != Some(v.sha256.as_str())
    {
        return Err(CreativeError::new(
            "hash_mismatch",
            "the approved version no longer matches its hash",
        ));
    }
    let latest = brief::brand_latest_approved(store)?;
    let pinned = v
        .content
        .brand_constraints
        .as_ref()
        .map(|b| (b.version, b.sha256.as_str()));
    if pinned != latest.as_ref().map(|b| (b.version, b.sha256.as_str())) {
        return Err(CreativeError::new("stale_brand", "the brief's brand constraints are not the current approved version; re-review the brief"));
    }
    let chosen: Vec<String> = match selected {
        None => v.content.sources.clone(),
        Some(ids) => {
            let mut out: Vec<String> = Vec::new();
            for id in ids {
                if !v.content.sources.contains(id) {
                    return Err(CreativeError::new(
                        "not_a_source",
                        format!("asset {id} is not a reference of this brief"),
                    ));
                }
                if !out.contains(id) {
                    out.push(id.clone());
                }
            }
            out
        }
    };
    if chosen.is_empty() {
        return Err(CreativeError::invalid(
            "select at least one reference asset",
        ));
    }
    let mut assets = Vec::new();
    for id in &chosen {
        assets.push(AssetRef {
            asset_id: id.clone(),
            sha256: store.get(id)?.sha256,
        });
    }
    let copy: Vec<String> = copy
        .iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if copy.len() > COPY_MAX_LINES || copy.iter().any(|l| l.chars().count() > COPY_MAX_CHARS) {
        return Err(CreativeError::invalid(format!(
            "copy is limited to {COPY_MAX_LINES} lines of {COPY_MAX_CHARS} characters"
        )));
    }
    let mut package = HandoffPackage {
        handoff_id: request_id
            .map(|id| format!("h-{}", &hex(&Sha256::digest(id.as_bytes()))[..32]))
            .unwrap_or_else(|| format!("h-{}", &uuid::Uuid::new_v4().simple().to_string()[..16])),
        project_id: store.project_id().to_string(),
        brief: BriefRef {
            id: brief_id.to_string(),
            version,
            sha256: v.sha256.clone(),
            title: v.content.title.clone(),
        },
        assets,
        brand_constraints: latest.map(|b| BrandPin {
            version: b.version,
            sha256: b.sha256,
            text: b.text,
        }),
        copy,
        aspect_ratio: v.content.deliverable.aspect_ratio.clone(),
        duration_ms: v.content.deliverable.duration_ms,
        created_at: now_millis(),
        sha256: String::new(),
    };
    package.sha256 = package_hash(&package);
    let dir = dir(store);
    fs::create_dir_all(&dir)?;
    if request_id.is_some() && dir.join(format!("{}.json", package.handoff_id)).exists() {
        let previous = get(store, &package.handoff_id)?;
        package.created_at = previous.created_at;
        package.sha256 = package_hash(&package);
        if package != previous {
            return Err(CreativeError::new(
                "conflict",
                "Handoff request id was already used for different input",
            ));
        }
        return Ok(previous);
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(format!("{}.json", package.handoff_id)))?;
    file.write_all(&serde_json::to_vec_pretty(&package).unwrap_or_default())?;
    Ok(package)
}

/// Reads a package, refusing one whose stored bytes no longer match their hash.
pub fn get(store: &ProjectStore, handoff_id: &str) -> Result<HandoffPackage> {
    if !valid_id(handoff_id) {
        return Err(CreativeError::new("not_found", "no such handoff"));
    }
    let bytes = fs::read(dir(store).join(format!("{handoff_id}.json")))
        .map_err(|_| CreativeError::new("not_found", "no such handoff"))?;
    let package: HandoffPackage = serde_json::from_slice(&bytes)
        .map_err(|_| CreativeError::new("hash_mismatch", "the stored handoff is unreadable"))?;
    if package.handoff_id != handoff_id || package_hash(&package) != package.sha256 {
        return Err(CreativeError::new(
            "hash_mismatch",
            "the stored handoff was modified",
        ));
    }
    Ok(package)
}

fn binding_path(store: &ProjectStore, session_id: &str) -> Option<std::path::PathBuf> {
    valid_id(session_id).then(|| {
        dir(store)
            .join("sessions")
            .join(format!("{session_id}.txt"))
    })
}

/// Persists `session_id → handoff_id` so the session stays package-scoped across restarts.
/// A session is bound once; rebinding to another package is refused.
pub fn bind_session(store: &ProjectStore, session_id: &str, handoff_id: &str) -> Result<()> {
    let path = binding_path(store, session_id)
        .ok_or_else(|| CreativeError::new("invalid_params", "invalid session id"))?;
    if let Some(existing) = bound_handoff(store, session_id) {
        return if existing == handoff_id {
            Ok(())
        } else {
            Err(CreativeError::new(
                "session_bound",
                "session is bound to another handoff",
            ))
        };
    }
    fs::create_dir_all(path.parent().expect("has parent"))?;
    fs::write(path, handoff_id)?;
    Ok(())
}

pub fn bound_handoff(store: &ProjectStore, session_id: &str) -> Option<String> {
    fs::read_to_string(binding_path(store, session_id)?)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// The scope a session's token must carry: `None` for a plain session, the package's
/// assets for a bound one. A bound session whose package cannot be verified is an error,
/// never a fall-back to a full-project token.
pub fn scope_for_session(
    store: &ProjectStore,
    session_id: &str,
) -> Result<Option<crate::creative::tools::tokens::HandoffScope>> {
    let Some(handoff_id) = bound_handoff(store, session_id) else {
        return Ok(None);
    };
    let package = get(store, &handoff_id)?;
    Ok(Some(crate::creative::tools::tokens::HandoffScope {
        handoff_id: package.handoff_id.clone(),
        assets: package.asset_ids(),
    }))
}

/// Every intact package of the project, newest first.
pub fn list(store: &ProjectStore) -> Vec<HandoffPackage> {
    let mut out: Vec<HandoffPackage> = fs::read_dir(dir(store))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            e.path()
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::to_string)
        })
        .filter_map(|id| get(store, &id).ok())
        .collect();
    out.sort_by_key(|item| std::cmp::Reverse(item.created_at));
    out
}

#[cfg(test)]
mod tests;
