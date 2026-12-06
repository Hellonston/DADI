use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::creative::{
    brief, handoff,
    store::{ImportOptions, StoreRegistry, VersionRequest},
};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
enum Operation {
    Assets,
    Import {
        path: PathBuf,
        version: Option<VersionRequest>,
    },
    Briefs,
    Brief {
        id: String,
    },
    Handoffs,
    Handoff {
        id: String,
        version: u32,
        selected: Vec<String>,
        copy: Vec<String>,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Submit {
        id: String,
        version: u32,
    },
    Approve {
        id: String,
        version: u32,
        sha256: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    project_path: PathBuf,
    command: Operation,
}

pub(super) fn request(app_data: &Path, input: Value) -> Result<Value, String> {
    let request: Request = serde_json::from_value(input).map_err(|_| "Invalid Creator input")?;
    let canonical =
        std::fs::canonicalize(&request.project_path).map_err(|_| "Project is unavailable")?;
    if !canonical.is_dir() {
        return Err("Choose a project folder".into());
    }
    let registry = StoreRegistry::default();
    let project = registry
        .project(&app_data.join("creative"), &canonical.to_string_lossy())
        .map_err(|error| error.to_string())?;
    let result = match request.command {
        Operation::Assets => json!(project.list(None).map_err(|error| error.to_string())?),
        Operation::Import { path, version } => {
            if !path.is_absolute() {
                return Err("Choose an uploaded file".into());
            }
            let options = ImportOptions {
                source_kind: Some(
                    if version.is_some() {
                        "export"
                    } else {
                        "upload"
                    }
                    .into(),
                ),
                parent_asset_ids: version
                    .as_ref()
                    .map(|version| vec![version.base_asset_id.clone()])
                    .unwrap_or_default(),
                version,
                ..Default::default()
            };
            json!(project
                .import_file(&path, options)
                .map_err(|error| error.to_string())?)
        }
        Operation::Briefs => json!(brief::list(&project).map_err(|error| error.to_string())?),
        Operation::Brief { id } => {
            json!(brief::get(&project, &id).map_err(|error| error.to_string())?)
        }
        Operation::Handoffs => json!(handoff::list(&project)),
        Operation::Handoff {
            id,
            version,
            selected,
            copy,
            request_id,
        } => json!(handoff::create_with_request(
            &project,
            &id,
            version,
            Some(&selected),
            &copy,
            Some(&request_id)
        )
        .map_err(|error| error.to_string())?),
        Operation::Submit { id, version } => {
            let view = brief::get(&project, &id).map_err(|error| error.to_string())?;
            let current = view
                .brief
                .versions
                .iter()
                .find(|entry| entry.version == version)
                .ok_or("Brief version unavailable")?;
            if !view.intact {
                return Err("The brief failed its integrity check".into());
            }
            if current.state == "inReview" || current.state == "approved" {
                json!(current)
            } else {
                json!(
                    brief::submit_for_review(&project, &brief::Actor::User, &id, version)
                        .map_err(|error| error.to_string())?
                )
            }
        }
        Operation::Approve {
            id,
            version,
            sha256,
        } => {
            let view = brief::get(&project, &id).map_err(|error| error.to_string())?;
            let current = view
                .brief
                .versions
                .iter()
                .find(|entry| entry.version == version)
                .ok_or("Brief version unavailable")?;
            if !view.intact || current.sha256 != sha256 {
                return Err("The reviewed brief changed".into());
            }
            if current.state == "approved" {
                json!(current)
            } else {
                json!(
                    brief::approve(&project, &brief::Actor::User, &id, version, &sha256)
                        .map_err(|error| error.to_string())?
                )
            }
        }
    };
    Ok(result)
}

pub(super) fn discovery() -> Value {
    json!({
        "effect":"Read project media and briefs, or import uploaded media through the canonical Creator store",
        "inputSchema":{"type":"object","required":["projectPath","command"],"properties":{
            "projectPath":{"type":"string"},
            "command":{"oneOf":[
                {"type":"object","required":["operation"],"properties":{"operation":{"enum":["assets","briefs","handoffs"]}},"additionalProperties":false},
                {"type":"object","required":["operation","id"],"properties":{"operation":{"const":"brief"},"id":{"type":"string"}},"additionalProperties":false},
                {"type":"object","required":["operation","id","version"],"properties":{"operation":{"const":"submit"},"id":{"type":"string"},"version":{"type":"integer","minimum":1}},"additionalProperties":false},
                {"type":"object","required":["operation","id","version","sha256"],"properties":{"operation":{"const":"approve"},"id":{"type":"string"},"version":{"type":"integer","minimum":1},"sha256":{"type":"string","pattern":"^[a-f0-9]{64}$"}},"additionalProperties":false},
                {"type":"object","required":["operation","id","version","selected","copy","requestId"],"properties":{"operation":{"const":"handoff"},"id":{"type":"string"},"version":{"type":"integer","minimum":1},"selected":{"type":"array","items":{"type":"string"},"minItems":1},"copy":{"type":"array","items":{"type":"string"},"maxItems":20},"requestId":{"type":"string","minLength":1,"maxLength":128}},"additionalProperties":false},
                {"type":"object","required":["operation","path"],"properties":{"operation":{"const":"import"},"path":{"type":"string"},"version":{"type":"object","required":["operationId","operation","baseAssetId","baseSha256"],"properties":{"operationId":{"type":"string","minLength":1,"maxLength":128},"operation":{"type":"string","minLength":1,"maxLength":128},"baseAssetId":{"type":"string"},"baseSha256":{"type":"string","pattern":"^[a-f0-9]{64}$"},"jobId":{"type":["string","null"]}},"additionalProperties":false}},"additionalProperties":false}
            ]}
        },"additionalProperties":false},
        "readback":"Read assets, briefs or handoffs for the same project",
        "retry":"Derived assets use the canonical version operation ID. Repeated unchanged imports reuse the content identity."
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brief_approval_pins_the_reviewed_hash_and_replays_without_a_second_effect() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let app_data = root.path().join("data");
        std::fs::create_dir(&project).unwrap();
        let registry = StoreRegistry::default();
        let store = registry
            .project(&app_data.join("creative"), &project.to_string_lossy())
            .unwrap();
        let input = serde_json::from_value(
            json!({"title":"Release","deliverable":{"aspectRatio":"16:9","durationMs":1000}}),
        )
        .unwrap();
        let saved = brief::write_version(&store, &brief::Actor::User, None, input).unwrap();
        let submit = json!({"projectPath":project,"command":{"operation":"submit","id":saved.brief_id,"version":saved.version}});
        assert_eq!(
            request(&app_data, submit.clone()).unwrap(),
            request(&app_data, submit).unwrap()
        );
        let approve = json!({"projectPath":project,"command":{"operation":"approve","id":saved.brief_id,"version":saved.version,"sha256":saved.sha256}});
        let mut wrong = approve.clone();
        wrong["command"]["sha256"] = json!("0".repeat(64));
        assert!(request(&app_data, wrong).is_err());
        let first = request(&app_data, approve.clone()).unwrap();
        assert_eq!(first["state"], "approved");
        assert_eq!(first, request(&app_data, approve).unwrap());
        assert!(discovery()["inputSchema"]["properties"]["command"]["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .any(|schema| schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("sha256"))));
    }

    #[test]
    fn an_approved_handoff_replays_one_package_and_rejects_changed_copy() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let app_data = root.path().join("data");
        std::fs::create_dir(&project).unwrap();
        let file = root.path().join("reference.txt");
        std::fs::write(&file, "Reference notes").unwrap();
        let imported = request(
            &app_data,
            json!({"projectPath":project,"command":{"operation":"import","path":file}}),
        )
        .unwrap();
        let asset = imported["asset"]["id"].as_str().unwrap();
        let registry = StoreRegistry::default();
        let store = registry
            .project(&app_data.join("creative"), &project.to_string_lossy())
            .unwrap();
        let input = serde_json::from_value(json!({"title":"Launch","sources":[asset],"deliverable":{"aspectRatio":"16:9","durationMs":1000}})).unwrap();
        let saved = brief::write_version(&store, &brief::Actor::User, None, input).unwrap();
        brief::submit_for_review(&store, &brief::Actor::User, &saved.brief_id, saved.version)
            .unwrap();
        brief::approve(
            &store,
            &brief::Actor::User,
            &saved.brief_id,
            saved.version,
            &saved.sha256,
        )
        .unwrap();
        let input = json!({"projectPath":project,"command":{"operation":"handoff","id":saved.brief_id,"version":saved.version,"selected":[asset],"copy":["Create the launch"],"requestId":"handoff-one"}});
        let package = request(&app_data, input.clone()).unwrap();
        assert_eq!(package, request(&app_data, input.clone()).unwrap());
        assert_eq!(handoff::list(&store).len(), 1);
        let mut changed = input;
        changed["command"]["copy"] = json!(["Different copy"]);
        assert!(request(&app_data, changed).is_err());
        assert_eq!(handoff::list(&store).len(), 1);
    }

    #[test]
    fn imports_share_the_desktop_store_and_versions_keep_originals() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let app_data = root.path().join("data");
        std::fs::create_dir(&project).unwrap();
        let file = root.path().join("notes.txt");
        std::fs::write(&file, "original").unwrap();
        let first = request(
            &app_data,
            json!({"projectPath":project,"command":{"operation":"import","path":file}}),
        )
        .unwrap();
        let asset = &first["asset"];
        let version = json!({"operationId":"edit-one","operation":"edit-content","baseAssetId":asset["id"],"baseSha256":asset["sha256"]});
        std::fs::write(&file, "edited").unwrap();
        let input = json!({"projectPath":project,"command":{"operation":"import","path":file,"version":version}});
        let saved = request(&app_data, input.clone()).unwrap();
        assert_eq!(
            request(&app_data, input).unwrap()["asset"]["id"],
            saved["asset"]["id"]
        );
        let assets = request(
            &app_data,
            json!({"projectPath":project,"command":{"operation":"assets"}}),
        )
        .unwrap();
        assert_eq!(assets.as_array().unwrap().len(), 2);
        assert_eq!(saved["asset"]["parentAssetIds"], json!([asset["id"]]));
        let registry = StoreRegistry::default();
        let desktop = registry
            .project(&app_data.join("creative"), &project.to_string_lossy())
            .unwrap();
        assert_eq!(desktop.list(None).unwrap().len(), 2);
        assert!(request(
            &app_data,
            json!({"projectPath":project,"command":{"operation":"assets"},"token":"forged"})
        )
        .is_err());
    }
}
