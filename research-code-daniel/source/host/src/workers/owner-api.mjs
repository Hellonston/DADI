import { ensureControlToken, authenticated } from "../scheduler/api.mjs";

export async function createOwnerApi(owner, home, prefix = "/api/owner/") {
  const token = await ensureControlToken(home);
  return {
    async handle(request, url, response) {
      if (!url.pathname.startsWith(prefix)) return false;
      const send = (status, value) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
      if (!authenticated(request, token)) { send(401, { error: { code: "unauthorized", message: "Host token required" } }); return true; }
      try {
        const action = url.pathname.slice(prefix.length);
        if (request.method !== "POST") { send(405, { error: { code: "invalid_params", message: "POST required" } }); return true; }
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 131072) throw Object.assign(new Error("Owner input too large"), { code: "invalid_params" });
          chunks.push(chunk);
        }
        let input;
        try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { throw Object.assign(new Error("Invalid JSON"), { code: "invalid_params" }); }
        send(200, { result: await owner.request(action, input) });
      } catch (error) {
        send(({ invalid_params: 400, forbidden: 403, not_found: 404 })[error.code] ?? 500, { error: { code: error.code ?? "internal", message: error.message } });
      }
      return true;
    },
  };
}
