use serde_json::{json, Value};
use tauri::AppHandle;

struct Route {
    method: &'static str,
    path: String,
    body: Value,
    wrapped: bool,
}

fn route(action: &str, value: Value) -> Result<Route, String> {
    let mut input = value
        .as_object()
        .cloned()
        .ok_or("Input must be an object")?;
    if input.contains_key("userId") {
        return Err("User identity is assigned by Harness".into());
    }
    let (method, path, body, wrapped) = if let Some(action) = action.strip_prefix("client.") {
        if ![
            "status",
            "add",
            "select",
            "forget",
            "projects",
            "uploads.list",
            "uploads.stage",
            "uploads.cancel",
            "uploads.retry",
            "presentation.get",
            "presentation.update",
        ]
        .contains(&action)
        {
            return Err("Unknown host connection action".into());
        }
        (
            "POST",
            format!("/api/client/{action}"),
            Value::Object(input),
            false,
        )
    } else if let Some(action) = action.strip_prefix("integrations.") {
        if !["list", "connect", "check", "disconnect"].contains(&action) {
            return Err("Unknown integration action".into());
        }
        (
            "POST",
            format!("/api/integrations/{action}"),
            Value::Object(input),
            true,
        )
    } else if let Some(action) = action.strip_prefix("owner.") {
        if !["assign", "assignments", "storeSecret"].contains(&action) {
            return Err("Unknown owner action".into());
        }
        (
            "POST",
            format!("/api/owner/{action}"),
            Value::Object(input),
            true,
        )
    } else if let Some(action) = action.strip_prefix("host.") {
        if !["status", "devices", "pair", "revoke"].contains(&action) {
            return Err("Unknown host action".into());
        }
        (
            if action == "status" || action == "devices" {
                "GET"
            } else {
                "POST"
            },
            format!("/api/host/{action}"),
            Value::Object(input),
            false,
        )
    } else if let Some(action) = action.strip_prefix("scheduler.") {
        let id = || -> Result<&str, String> {
            let id = input
                .get("id")
                .and_then(Value::as_str)
                .ok_or("Schedule id required")?;
            super::identifier(id)?;
            Ok(id)
        };
        match action {
            "list" if input.is_empty() => ("GET", "/api/schedules".into(), Value::Null, false),
            "upsert" if input.len() == 1 => {
                let mut schedule = input
                    .get("schedule")
                    .and_then(Value::as_object)
                    .cloned()
                    .ok_or("Schedule required")?;
                if !schedule.contains_key("workerId") {
                    return Err("Choose an agent".into());
                }
                schedule.insert("userId".into(), json!(super::LOCAL_USER));
                (
                    "POST",
                    "/api/schedules".into(),
                    Value::Object(schedule),
                    false,
                )
            }
            "pause" | "resume" | "run" if input.len() == 1 => (
                "POST",
                format!("/api/schedules/{}/{}", id()?, action),
                json!({}),
                false,
            ),
            "remove" if input.len() == 1 => (
                "DELETE",
                format!("/api/schedules/{}", id()?),
                Value::Null,
                false,
            ),
            "occurrences" if input.is_empty() => {
                ("GET", "/api/occurrences".into(), Value::Null, false)
            }
            _ => return Err("Unknown scheduler action or fields".into()),
        }
    } else {
        let (prefix, operation) = if let Some(operation) = action.strip_prefix("capabilities.") {
            if ![
                "createSkill",
                "importSkill",
                "importProjectSkill",
                "skillCreationTask",
                "assignSkill",
                "createIntegration",
                "list",
                "listIntegrations",
                "discovery",
            ]
            .contains(&operation)
            {
                return Err("Unknown capability action".into());
            }
            ("capabilities", operation)
        } else if let Some(operation) = action.strip_prefix("browser.") {
            if !["open", "frame", "command", "close"].contains(&operation) {
                return Err("Unknown browser action".into());
            }
            ("worker-browser", operation)
        } else {
            if ![
                "discovery",
                "create",
                "configure",
                "list",
                "view",
                "submit",
                "retry",
                "pause",
                "cancel",
            ]
            .contains(&action)
            {
                return Err("Unknown worker action".into());
            }
            ("workers", action)
        };
        input.insert("userId".into(), json!(super::LOCAL_USER));
        (
            if operation == "discovery" {
                "GET"
            } else {
                "POST"
            },
            format!("/api/{prefix}/{operation}"),
            Value::Object(input),
            operation != "discovery",
        )
    };
    Ok(Route {
        method,
        path,
        body,
        wrapped,
    })
}

pub fn proxy(app: AppHandle, action: String, input: Value) -> Result<Value, String> {
    let route = route(&action, input)?;
    let port = crate::link_host::worker_host_port(&app)?;
    let token = wait_token(&super::home(&app)?.join("control-token"))?;
    let expected_host = if action.starts_with("client.") {
        None
    } else {
        Some(selected_host(&app)?.unwrap_or_else(|| "local".into()))
    };
    send_route(port, &token, route, expected_host.as_deref())
}

pub(super) fn proxy_for_host(
    app: AppHandle,
    action: String,
    input: Value,
    expected_host: &str,
) -> Result<Value, String> {
    super::identifier(expected_host)?;
    let route = route(&action, input)?;
    let port = crate::link_host::worker_host_port(&app)?;
    let token = wait_token(&super::home(&app)?.join("control-token"))?;
    send_route(port, &token, route, Some(expected_host))
}

fn wait_token(path: &std::path::Path) -> Result<String, String> {
    for attempt in 0..30 {
        if let Ok(token) = std::fs::read_to_string(path) {
            if token.trim().len() == 43 {
                return Ok(token);
            }
        }
        if attempt < 29 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    Err("Worker host authentication is unavailable".into())
}

fn send_route(
    port: u16,
    token: &str,
    route: Route,
    expected_host: Option<&str>,
) -> Result<Value, String> {
    let url = format!("http://127.0.0.1:{port}{}", route.path);
    let mut request = ureq::request(route.method, &url)
        .set("authorization", &format!("Bearer {}", token.trim()))
        .timeout(std::time::Duration::from_secs(30));
    if let Some(host) = expected_host {
        request = request.set("x-harness-host-id", host);
    }
    let result = if route.method == "POST" {
        request
            .set("content-type", "application/json")
            .send_string(&route.body.to_string())
    } else {
        request.call()
    };
    let response = match result {
        Ok(response) => response,
        Err(ureq::Error::Status(_, response)) => response,
        Err(_) => return Err("Worker host is unavailable".into()),
    };
    let status = response.status();
    let mut bytes = Vec::new();
    use std::io::Read;
    response
        .into_reader()
        .take(8_388_609)
        .read_to_end(&mut bytes)
        .map_err(|_| "Invalid host response")?;
    if bytes.len() > 8_388_608 {
        return Err("Host response is too large".into());
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid host response")?;
    if !(200..300).contains(&status) {
        return Err(body["error"]["message"]
            .as_str()
            .unwrap_or("Worker request failed")
            .into());
    }
    Ok(if route.wrapped {
        body["result"].clone()
    } else {
        body
    })
}

pub(super) fn selected_host(app: &AppHandle) -> Result<Option<String>, String> {
    let path = super::home(app)?.join("client-selection.json");
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Host selection is unavailable".into()),
    };
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Host selection is invalid")?;
    if value["version"] != 1 {
        return Err("Host selection version is unsupported".into());
    }
    match &value["selectedHostId"] {
        Value::Null => Ok(None),
        Value::String(id) if !id.is_empty() && id.len() <= 128 => Ok(Some(id.clone())),
        _ => Err("Host selection is invalid".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transport_authenticates_and_does_not_replay_mutations() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let size = stream.read(&mut request).unwrap();
            let headers = String::from_utf8_lossy(&request[..size]);
            assert!(headers.contains("authorization: Bearer fixture-token"));
            assert!(headers.starts_with("POST /api/workers/create "));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{}")
                .unwrap();
            drop(stream);
            listener.set_nonblocking(true).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
            assert!(listener.accept().is_err());
        });
        assert!(send_route(
            port,
            "fixture-token",
            route("create", json!({})).unwrap(),
            None
        )
        .is_err());
        server.join().unwrap();
    }

    #[test]
    fn scoped_host_request_keeps_captured_identity() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut bytes = [0; 4096];
            let count = stream.read(&mut bytes).unwrap();
            let request = String::from_utf8_lossy(&bytes[..count]);
            assert!(request.contains("x-harness-host-id: host_a"));
            stream.write_all(b"HTTP/1.1 409 Conflict\r\nContent-Length: 40\r\n\r\n{\"error\":{\"message\":\"selection changed\"}}").unwrap();
        });
        assert!(send_route(
            port,
            "token",
            route("host.pair", json!({})).unwrap(),
            Some("host_a")
        )
        .is_err());
        server.join().unwrap();
    }

    #[test]
    fn authentication_failure_does_not_replay_mutation() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            assert!(stream.read(&mut request).unwrap() > 0);
            let body = r#"{"error":{"message":"Access denied"}}"#;
            write!(
                stream,
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
            listener.set_nonblocking(true).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
            assert!(listener.accept().is_err());
        });
        assert!(send_route(port, "bad", route("create", json!({})).unwrap(), None).is_err());
        server.join().unwrap();
    }

    #[test]
    fn waits_for_delayed_token_and_rejects_missing_token() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("token");
        let writer = path.clone();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(120));
            std::fs::write(writer, "a".repeat(43)).unwrap();
        });
        assert_eq!(super::wait_token(&path).unwrap(), "a".repeat(43));
        thread.join().unwrap();
    }

    #[test]
    fn owner_routes_use_fixed_paths_and_local_identity() {
        let presentation = route("client.presentation.update", json!({"hostId":null,"name":"Studio","kind":"cloud","expectedRevision":1,"requestId":"one"})).unwrap();
        assert_eq!(presentation.path, "/api/client/presentation.update");
        assert_eq!(presentation.body["hostId"], Value::Null);
        assert!(!presentation.wrapped);
        let browser = route("browser.open", json!({"workerId":"worker"})).unwrap();
        assert_eq!(browser.path, "/api/worker-browser/open");
        assert_eq!(browser.body["userId"], "local");
        assert!(route("browser.open", json!({"userId":"other"})).is_err());
        assert!(route("scheduler.remove", json!({"id":"../other"})).is_err());
        assert!(route("scheduler.list", json!({"extra":1})).is_err());
        let schedule = route(
            "scheduler.upsert",
            json!({"schedule":{"workerId":"worker","userId":"other"}}),
        )
        .unwrap();
        assert_eq!(schedule.body["userId"], "local");
        assert!(!route("scheduler.list", json!({})).unwrap().wrapped);
    }
}
