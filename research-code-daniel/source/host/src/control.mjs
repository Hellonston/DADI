import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pairingPresentation, pairedDevices } from "./host-management.mjs";

const PREVIEW_ROOT = fileURLToPath(new URL("../../proposal/", import.meta.url));
const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"], [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"], [".json", "application/json; charset=utf-8"], [".svg", "image/svg+xml"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".woff", "font/woff"], [".woff2", "font/woff2"], [".ttf", "font/ttf"], [".ico", "image/x-icon"],
]);

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readBody(request, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("request body is too large"), { code: "invalid_params" });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("body must be an object");
    return value;
  } catch {
    throw Object.assign(new Error("request body must be a JSON object"), { code: "invalid_params" });
  }
}

function httpStatus(error) {
  return ({ invalid_params: 400, forbidden_project: 403, not_found: 404, conflict: 409, unavailable: 503 })[error?.code] ?? 500;
}

function checkLocalRequest(request, port) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowedHosts.has(String(request.headers.host ?? "").toLowerCase())) {
    throw Object.assign(new Error("request Host is not allowed"), { code: "invalid_params", status: 421 });
  }
  const origin = request.headers.origin;
  if (origin !== undefined) {
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    if (!allowedOrigins.has(origin)) throw Object.assign(new Error("cross-origin requests are not allowed"), { code: "invalid_params", status: 403 });
  }
}

async function servePreview(requestPath, response, previewRoot) {
  let pathname;
  try {
    pathname = decodeURIComponent(requestPath);
  } catch {
    response.writeHead(400).end();
    return;
  }
  const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(previewRoot, relativePath);
  const lexical = relative(previewRoot, candidate);
  if (!lexical || lexical === ".." || lexical.startsWith(`..${sep}`)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const root = await realpath(previewRoot);
    const actual = await realpath(candidate);
    const actualRelative = relative(root, actual);
    if (actualRelative === ".." || actualRelative.startsWith(`..${sep}`) || !(await stat(actual)).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": CONTENT_TYPES.get(extname(actual).toLowerCase()) ?? "application/octet-stream",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    });
    createReadStream(actual).pipe(response);
  } catch (error) {
    response.writeHead(error.code === "ENOENT" ? 404 : 500).end();
  }
}

export function createControlServer(context, { port = 4545, staticRoot = PREVIEW_ROOT } = {}) {
  const server = createServer(async (request, response) => {
    try {
      const actualPort = server.address()?.port ?? port;
      checkLocalRequest(request, actualPort);
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${actualPort}`);
      if (await context.clientApi?.handle(request, url, response)) return;
      if (await context.integrationApi?.handle(request, url, response)) return;
      if (await context.ownerApi?.handle(request, url, response)) return;
      if (await context.workerBroker?.handle(request, url, response)) return;
      if (await context.workerApi?.handle(request, url, response)) return;
      if (await context.schedulerApi?.handle(request, url, response)) return;
      if (["/api/status", "/api/host/status"].includes(url.pathname) && request.method === "GET") {
        sendJson(response, 200, context.status());
        return;
      }
      if (url.pathname === "/api/pairings" && request.method === "POST") {
        const input = await readBody(request);
        if (Object.keys(input).some(key => key !== "access") || (input.access !== undefined && !["member", "owner"].includes(input.access))) throw Object.assign(new Error("Invalid pairing access"), { code: "invalid_params" });
        sendJson(response, 201, await pairingPresentation(context, input));
        return;
      }
      if (url.pathname === "/api/devices" && request.method === "GET") {
        sendJson(response, 200, pairedDevices(context));
        return;
      }
      if (url.pathname === "/api/projects" && request.method === "GET") {
        sendJson(response, 200, {
          projects: context.state.projects.map((project) => ({
            ...project,
            source: context.projects.sourceFor(project.id),
          })),
        });
        return;
      }
      if (url.pathname === "/api/projects" && request.method === "POST") {
        const body = await readBody(request);
        const project = await context.createProject(body);
        sendJson(response, 201, {
          project: { ...project, source: context.projects.sourceFor(project.id) },
        });
        return;
      }
      const deviceMatch = /^\/api\/devices\/([^/]+)$/.exec(url.pathname);
      if (deviceMatch && request.method === "DELETE") {
        const id = decodeURIComponent(deviceMatch[1]);
        const device = await context.revokeDevice(id);
        sendJson(response, 200, { device });
        return;
      }
      const scopeMatch = /^\/api\/devices\/([^/]+)\/scope$/.exec(url.pathname);
      if (scopeMatch && (request.method === "PUT" || request.method === "PATCH")) {
        const id = decodeURIComponent(scopeMatch[1]);
        const body = await readBody(request);
        const projects = body.projects;
        if (projects !== "all" && (!Array.isArray(projects) || projects.some((projectId) => !context.state.projects.some((project) => project.id === projectId)))) {
          throw Object.assign(new Error("scope must name known project ids or 'all'"), { code: "invalid_params" });
        }
        const device = await context.setDeviceScope(id, projects);
        sendJson(response, 200, { device });
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        sendJson(response, 404, { error: { code: "not_found", message: "route was not found" } });
        return;
      }
      await servePreview(url.pathname, response, staticRoot);
    } catch (error) {
      sendJson(response, error.status ?? httpStatus(error), { error: { code: error.code ?? "internal", message: error.message } });
    }
  });

  return {
    server,
    async listen() {
      return new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolveListen(server.address());
        });
      });
    },
    async close() {
      if (!server.listening) return;
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}
