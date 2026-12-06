import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";
import { invalid } from "../workers/validation.mjs";
import { validateValue } from "./validation.mjs";

function publicAddress(address) {
  const ip = address.toLowerCase();
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  // Only global unicast; mapped addresses and special-purpose ranges are denied.
  return (
    isIP(ip) === 6 &&
    /^[23]/.test(ip) &&
    !ip.startsWith("2001:db8:") &&
    !ip.startsWith("2001:0:")
  );
}
export async function requestIntegration({
  url,
  method = "POST",
  body = null,
  headers,
  origin,
  allowOrigin = () => false,
  authorize,
  signal,
  deadlineMs = 10000,
  responseComplete,
}) {
  url = new URL(url);
  if (url.origin !== origin) throw invalid("Origin is not allowed", "forbidden");
  if (body && Buffer.byteLength(body) > 262144) throw invalid("Request is too large");
  const testAllowed = allowOrigin(origin) === true;
  let req,
    response,
    timer,
    onAbort,
    cancelled = false;
  const stopped = new Promise((_, reject) => {
    const stop = (message) => {
      cancelled = true;
      req?.destroy();
      response?.destroy();
      reject(invalid(message));
    };
    timer = setTimeout(() => stop("Integration deadline exceeded"), deadlineMs);
    onAbort = () => stop("Integration request aborted");
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const run = async () => {
      let addresses;
      try {
        addresses = await lookup(url.hostname, { all: true, verbatim: true });
      } catch {
        throw invalid("Unable to resolve integration host");
      }
      if (cancelled) throw invalid("Integration request aborted");
      if (
        !addresses.length ||
        (!testAllowed && addresses.some((a) => !publicAddress(a.address)))
      )
        throw invalid("Integration host is not public", "forbidden");
      if (authorize() !== true)
        throw invalid("Capability is not authorized", "forbidden");
      return await new Promise((resolve, reject) => {
        req = (url.protocol === "https:" ? https : http).request(
          url,
          {
            method,
            headers,
            lookup: (_host, options, cb) =>
              options.all
                ? cb(null, addresses)
                : cb(null, addresses[0].address, addresses[0].family),
          },
          (res) => {
            response = res;
            if (res.statusCode < 200 || res.statusCode >= 300) {
              res.destroy();
              reject(Object.assign(invalid(`Integration returned HTTP ${res.statusCode}`), { status: res.statusCode }));
              return;
            }
            let size = 0;
            const chunks = [];
            res.on("data", (chunk) => {
              size += chunk.length;
              if (size > 1048576) {
                res.destroy();
                reject(invalid("Integration response is too large"));
              } else {
                chunks.push(chunk);
                const body = Buffer.concat(chunks).toString("utf8");
                if (responseComplete?.(body, res.headers)) {
                  resolve({ status: res.statusCode, headers: res.headers, body });
                  res.destroy();
                }
              }
            });
            res.on("error", () =>
              reject(invalid("Integration response failed")),
            );
            res.on("end", () => {
              try {
                resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
              } catch {
                reject(invalid("Invalid integration response"));
              }
            });
          },
        );
        req.on("error", () => reject(invalid("Integration request failed")));
        if (body !== null) req.write(body);
        req.end();
      });
    };
    return await Promise.race([run(), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function executeHttp(options) {
  const { definition, operation, input, origin, secret } = options;
  const op = definition.operations[operation];
  if (!op) throw invalid("Unknown operation");
  if (!definition.origins.includes(origin)) throw invalid("Origin is not allowed", "forbidden");
  validateValue(op.inputSchema, input);
  const body = op.method === "GET" ? null : JSON.stringify(input);
  const headers = { accept: "application/json", "user-agent": "Harness-Integration/1", ...definition.headers };
  if (body !== null) { headers["content-type"] = "application/json"; headers["content-length"] = Buffer.byteLength(body); }
  headers[definition.auth.type === "bearer" ? "authorization" : definition.auth.header] = definition.auth.type === "bearer" ? `Bearer ${secret}` : secret;
  const response = await requestIntegration({ ...options, url: new URL(op.path, origin), method: op.method, headers, body });
  try {
    const value = JSON.parse(response.body);
    validateValue(op.outputSchema, value);
    return value;
  } catch { throw invalid("Invalid integration response"); }
}
