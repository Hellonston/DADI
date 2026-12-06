use std::io::Read;
use std::path::{Path, PathBuf};

use crate::connectors::secrets::SecretStore;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    token: String,
    action: String,
    input: Value,
}

fn owner_discovery() -> Value {
    let id = json!({"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9_-]+$"});
    let account_id =
        json!({"type":"string","minLength":1,"maxLength":80,"pattern":"^[A-Za-z0-9_-]+$"});
    let slot = json!({"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9._@-]+$","not":{"enum":[".",".."]}});
    let path = json!({"type":"string"});
    let boolean = json!({"type":"boolean"});
    let object = |properties: Value, required: Vec<&str>| json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
    let empty = object(json!({}), vec![]);
    let mut provider_account = object(
        json!({"kind":{"const":"account"},"provider":{"enum":["claude","codex","omp"]},"accountId":account_id,"enabled":boolean}),
        vec!["kind", "provider", "accountId", "enabled"],
    );
    provider_account["allOf"] = json!([{
        "if":{"properties":{"provider":{"const":"omp"}}},
        "then":{"properties":{"accountId":{"const":"default"}}}
    }]);
    let assign = json!({"oneOf":[
        provider_account,
        object(json!({"kind":{"const":"workspace"},"workerId":id,"path":path,"enabled":boolean}),vec!["kind","workerId","path","enabled"]),
        object(json!({"kind":{"const":"project"},"projectId":id,"path":path,"enabled":boolean}),vec!["kind","projectId","path","enabled"]),
        object(json!({"kind":{"const":"secret"},"workerId":id,"integrationId":id,"accountId":slot,"secretRef":slot,"enabled":boolean}),vec!["kind","workerId","integrationId","accountId","secretRef","enabled"]),
        object(json!({"kind":{"const":"grants"},"workerId":id,"grants":{"type":"array","maxItems":256,"items":{"type":"string","minLength":1,"maxLength":512}}}),vec!["kind","workerId","grants"])
    ]});
    let secret = object(
        json!({"integrationId":id,"accountId":slot,"secretRef":slot,"secret":{"type":"string","minLength":1,"maxLength":65536,"x-maxUtf8Bytes":65536}}),
        vec!["integrationId", "accountId", "secretRef", "secret"],
    );
    json!({
        "creator":super::creator_owner::discovery(),
        "accounts.list":{"inputSchema":empty,"effect":"Read owned accounts and record initial bindings","readback":"Returns current account paths and markers","retry":"Safe to repeat"},
        "assign":{"inputSchema":assign,"effect":"Set one owner assignment","readback":"Returns current assignments","retry":"Repeating the same input has the same effect"},
        "assignments":{"inputSchema":empty,"effect":"Read current assignments without credentials","readback":"Returns assignments","retry":"Safe to repeat"},
        "background.install":{"inputSchema":empty,"effect":"Register and start the background host","readback":"Returns verified process identity and scheduler readiness","retry":"Repeating installation replaces the same job"},
        "storeSecret":{"inputSchema":secret,"effect":"Replace one secret slot","readback":"Verifies the stored value without returning it","retry":"Repeating the same value has the same effect"}
    })
}

fn dispatch(
    home: &Path,
    app_data: &Path,
    store: Option<&dyn SecretStore>,
    action: &str,
    input: Value,
) -> Result<Value, String> {
    match action {
        "creator" => super::creator_owner::request(app_data, input),
        "discovery" => {
            if input != json!({}) {
                return Err("Invalid input".into());
            }
            Ok(owner_discovery())
        }
        "accounts.list" => {
            if input != json!({}) {
                return Err("Invalid input".into());
            }
            super::accounts::list(home, app_data)
        }
        "assign" => {
            let assignment: super::Assignment =
                serde_json::from_value(input).map_err(|_| "Invalid assignment")?;
            super::assign(home, app_data, assignment)?;
            super::assignments(home)
        }
        "assignments" => {
            if input != json!({}) {
                return Err("Invalid input".into());
            }
            super::assignments(home)
        }
        "background.install" => {
            if input != json!({}) {
                return Err("Invalid input".into());
            }
            if let Some(result) = super::owner_control::install_through_app(app_data)? {
                return Ok(result);
            }
            crate::link_host::install_from_descriptor(home)
        }
        "storeSecret" => {
            let input: super::credentials::StoreSecret =
                serde_json::from_value(input).map_err(|_| "Invalid secret input")?;
            super::credentials::store(store.ok_or("Secret store unavailable")?, &input)?;
            Ok(json!({"stored":true}))
        }
        _ => Err("Unknown owner action".into()),
    }
}

pub fn run() -> i32 {
    let result = (|| -> Result<Value, String> {
        let home = std::env::var_os("HARNESS_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or("Host home unavailable")?;
        let app_data = std::env::var_os("HARNESS_APP_DATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or("App data unavailable")?;
        let mut input = String::new();
        std::io::stdin()
            .take(131_073)
            .read_to_string(&mut input)
            .map_err(|_| "Invalid request")?;
        if input.len() > 131_072 {
            return Err("Invalid request".into());
        }
        let request: Request = serde_json::from_str(&input).map_err(|_| "Invalid request")?;
        let token = std::fs::read_to_string(home.join("control-token"))
            .map_err(|_| "Host token unavailable")?;
        let expected = token.trim().as_bytes();
        let supplied = request.token.as_bytes();
        let mut difference = expected.len() ^ supplied.len();
        for (a, b) in expected.iter().zip(supplied) {
            difference |= usize::from(a ^ b);
        }
        if expected.len() != 43 || difference != 0 {
            return Err("Owner access denied".into());
        }
        let secret_dir = std::env::var_os("HARNESS_SECRET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| app_data.join("connector-secrets"));
        let store = if request.action == "storeSecret" {
            Some(
                crate::connectors::secrets::select_backend(
                    std::env::var("HARNESS_SECRET_BACKEND").ok().as_deref(),
                    &secret_dir,
                )
                .map_err(|_| "Secret store unavailable")?,
            )
        } else {
            None
        };
        dispatch(
            &home,
            &app_data,
            store.as_deref(),
            &request.action,
            request.input,
        )
    })();
    match result {
        Ok(value) => {
            println!("{}", json!({"result":value}));
            0
        }
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::secrets::MemorySecretStore;
    #[test]
    fn discovery_describes_exact_assignment_variants_and_rejects_unknown_fields() {
        let discovery = owner_discovery();
        let variants = discovery["assign"]["inputSchema"]["oneOf"]
            .as_array()
            .unwrap();
        assert_eq!(variants.len(), 5);
        assert_eq!(
            variants[0]["properties"]["provider"]["enum"],
            json!(["claude", "codex", "omp"])
        );
        assert_eq!(
            variants[0]["allOf"][0]["then"]["properties"]["accountId"]["const"],
            "default"
        );
        assert!(variants
            .iter()
            .all(|schema| schema["additionalProperties"] == false));
        assert_eq!(
            discovery["storeSecret"]["inputSchema"]["additionalProperties"],
            false
        );
        assert_eq!(
            discovery["background.install"]["inputSchema"]["additionalProperties"],
            false
        );
        assert!(serde_json::from_value::<super::super::Assignment>(
            json!({"kind":"workspace","workerId":"w","path":"/tmp","enabled":true})
        )
        .is_ok());
        assert!(serde_json::from_value::<super::super::Assignment>(
            json!({"kind":"workspace","workerId":"w","path":"/tmp","enabled":true,"extra":1})
        )
        .is_err());
        assert!(
            serde_json::from_value::<super::super::credentials::StoreSecret>(
                json!({"integrationId":"i","accountId":"a","secretRef":"r","secret":"x","extra":1})
            )
            .is_err()
        );
    }

    #[test]
    fn owner_actions_share_assignment_and_secret_behavior() {
        let root = tempfile::tempdir().unwrap();
        let store = MemorySecretStore::default();
        let workspace = root.path().join("work");
        std::fs::create_dir(&workspace).unwrap();
        let input = json!({"kind":"workspace","workerId":"w","path":workspace,"enabled":true});
        let first = dispatch(
            root.path(),
            root.path(),
            Some(&store),
            "assign",
            input.clone(),
        )
        .unwrap();
        let second = dispatch(root.path(), root.path(), Some(&store), "assign", input).unwrap();
        assert_eq!(first, second);
        assert!(first["workspaces"]["w"].is_string());
        let result = dispatch(root.path(),root.path(),Some(&store),"storeSecret",json!({"integrationId":"mail","accountId":"a","secretRef":"mail.key","secret":"fixture"})).unwrap();
        assert_eq!(result, json!({"stored":true}));
        assert!(!result.to_string().contains("fixture"));
        assert!(dispatch(
            root.path(),
            root.path(),
            Some(&store),
            "assign",
            json!({"kind":"account","provider":"codex","accountId":"missing","enabled":true})
        )
        .is_err());
    }
}
