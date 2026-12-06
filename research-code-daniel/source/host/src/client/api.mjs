import { authenticated, ensureControlToken } from "../scheduler/api.mjs";
import { hostCommand } from "../../../protocol/src/host-commands.mjs";
import { invalid, object } from "../workers/validation.mjs";

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > 2_000_000) throw invalid("Request body too large"); chunks.push(chunk); }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw invalid("Invalid JSON"); }
}

function remoteRoute(request, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  const group = { workers: "worker", capabilities: "capabilities", "worker-browser": "browser", owner: "owner", integrations: "integrations" }[parts[1]];
  if (group && parts.length === 3) return { domain: group, action: parts[2], wrapped: true };
  if (parts[1] === "host" && ["status", "pair", "devices", "revoke"].includes(parts[2]) && parts.length === 3) return { domain: "host", action: parts[2], wrapped: false };
  if (parts[1] === "schedules") {
    if (parts.length === 2) return { domain: "scheduler", action: request.method === "GET" ? "list" : "upsert", wrapped: false };
    return { domain: "scheduler", action: request.method === "DELETE" ? "remove" : parts[3], id: parts[2], wrapped: false };
  }
  if (parts[1] === "occurrences" && parts.length === 2) return { domain: "scheduler", action: "occurrences", wrapped: false };
  return null;
}

export async function createClientApi(hosts, home, presentation) {
  const token = await ensureControlToken(home);
  return {
    async handle(request, url, response) {
      const management = /^\/api\/client\/([a-z.]+)$/.exec(url.pathname);
      const route = remoteRoute(request, url);
      if (!management && !route) return false;
      const selected = hosts.selectedHostId;
      const expected = request.headers["x-harness-host-id"];
      if (!management && (expected === "local" || (!selected && !expected))) return false;
      const send = (status, value) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
      if (!authenticated(request, token)) { send(401, { error: { code: "unauthorized", message: "Host token required" } }); return true; }
      try {
        if (!management && expected && expected !== (selected ?? "local")) throw invalid("The selected host changed. Refresh before continuing.", "conflict");
        const input = await body(request);
        let value;
        if (management) {
          if (request.method !== "POST") throw invalid("POST required");
          switch (management[1]) {
            case "presentation.discovery":
              object(input, []); value = Object.fromEntries(["get", "update"].map(action => {
                const descriptor = hostCommand("presentation", action);
                const schema = structuredClone(descriptor.input);
                schema.properties.hostId = { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] };
                schema.required.push("hostId");
                return [action, { ...descriptor, input: schema }];
              })); break;
            case "presentation.get":
            case "presentation.update": {
              const update = management[1].endsWith("update");
              object(input, update ? ["hostId", "name", "kind", "expectedRevision", "requestId"] : ["hostId"]);
              if (!Object.hasOwn(input, "hostId") || input.hostId !== hosts.selectedHostId) throw invalid("The selected host changed. Refresh before continuing.", "conflict");
              const { hostId, ...fields } = input;
              value = hostId === null ? (update ? { presentation: presentation.update(fields) } : { supported: true, presentation: presentation.get() }) : await hosts.presentation(hostId, update ? "update" : "get", fields);
              break;
            }
            case "status": object(input, []); value = hosts.list(); break;
            case "add": object(input, ["code"]); value = await hosts.add(input.code); break;
            case "select": object(input, ["hostId"]); value = await hosts.select(input.hostId); break;
            case "forget": object(input, ["hostId", "localOnly"]); value = await hosts.forget(input.hostId, { localOnly: input.localOnly }); break;
            case "projects": object(input, ["hostId"]); value = await hosts.projects(input.hostId); break;
            case "command": object(input, ["hostId", "domain", "action", "input"]); value = await hosts.execute(input.hostId, input.domain, input.action, input.input); break;
            case "uploads.list": object(input, ["hostId"]); value = { uploads: hosts.uploads.list(input.hostId) }; break;
            case "uploads.stage":
              object(input, ["hostId", "requestId", "projectId", "source", "mime"]);
              value = await hosts.stageUpload(input); break;
            case "uploads.cancel": object(input, ["id"]); await hosts.uploads.cancel(input.id); value = { cancelled: true }; break;
            case "uploads.retry": object(input, ["id"]); hosts.uploads.retry(input.id); value = { queued: true }; break;
            default: throw invalid("Unknown client action", "not_found");
          }
        } else {
          if (input.userId !== undefined && input.userId !== "local") throw invalid("User identity is assigned by Harness", "forbidden");
          delete input.userId;
          let fields = input;
          if (route.domain === "scheduler") fields = route.action === "upsert" ? { schedule: input } : route.id ? { id: route.id } : {};
          if (route.domain === "scheduler" && fields.schedule) delete fields.schedule.userId;
          value = await hosts.execute(selected, route.domain, route.action, fields);
          if (route.domain === "owner" && route.action === "assignments") value = { ...value, remoteHostId: selected };
          if (route.wrapped) value = { result: value };
        }
        send(200, value);
      } catch (error) {
        send(({ invalid_params: 400, forbidden: 403, forbidden_method: 403, not_found: 404, conflict: 409, unavailable: 503, revoked: 403 })[error.code] ?? 500, { error: { code: error.code ?? "internal", message: error.message } });
      }
      return true;
    },
  };
}
