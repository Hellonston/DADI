import { invalid, object, text } from "../workers/validation.mjs";

const keys = (v, allowed) => object(v, allowed);
const list = (v, name) => {
  if (!Array.isArray(v) || !v.length || v.length > 100)
    throw invalid(`Invalid ${name}`);
  return v;
};
export function schema(s, depth = 0) {
  if (depth > 12) throw invalid("Schema is too deep");
  keys(s, [
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
  ]);
  if (
    ![
      "object",
      "array",
      "string",
      "number",
      "integer",
      "boolean",
      "null",
    ].includes(s.type)
  )
    throw invalid("Unsupported schema type");
  if (
    s.enum !== undefined &&
    (!Array.isArray(s.enum) || !s.enum.length || s.enum.length > 100)
  )
    throw invalid("Invalid schema enum");
  if (s.type === "object") {
    if (
      !s.properties ||
      typeof s.properties !== "object" ||
      Array.isArray(s.properties)
    )
      throw invalid("Object schema requires properties");
    for (const [k, v] of Object.entries(s.properties)) {
      text(k, "property");
      schema(v, depth + 1);
    }
    if (
      s.required !== undefined &&
      (!Array.isArray(s.required) ||
        s.required.some((k) => !Object.hasOwn(s.properties, k)))
    )
      throw invalid("Invalid required properties");
    if (
      s.additionalProperties !== undefined &&
      typeof s.additionalProperties !== "boolean"
    )
      throw invalid("Invalid additionalProperties");
  } else if (s.type === "array") schema(s.items, depth + 1);
  else if (
    s.properties !== undefined ||
    s.required !== undefined ||
    s.items !== undefined ||
    s.additionalProperties !== undefined
  )
    throw invalid("Invalid schema fields");
  return s;
}
export function validateValue(s, v) {
  const type = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  if (!(
    type === s.type ||
    (s.type === "integer" && type === "number" && Number.isSafeInteger(v))
  ))
    throw invalid("JSON does not match schema");
  if (type === "number" && !Number.isFinite(v))
    throw invalid("JSON does not match schema");
  if (s.enum && !s.enum.some((x) => JSON.stringify(x) === JSON.stringify(v)))
    throw invalid("JSON does not match schema");
  if (type === "object") {
    for (const k of s.required ?? [])
      if (!Object.hasOwn(v, k)) throw invalid("JSON does not match schema");
    for (const [k, x] of Object.entries(v)) {
      if (Object.hasOwn(s.properties, k)) validateValue(s.properties[k], x);
      else if (s.additionalProperties !== true)
        throw invalid("JSON does not match schema");
    }
  }
  if (type === "array") for (const x of v) validateValue(s.items, x);
}
function httpsUrl(value, name) {
  const u = new URL(text(value, name));
  if (u.protocol !== "https:" || u.username || u.password || u.hash)
    throw invalid(`Invalid ${name}`);
  return u;
}
function safeSvg(svg) {
  text(svg, "SVG", 50000);
  // Restrict to inert shapes and attributes; reject entities, external references and CSS.
  if (
    !/^\s*<svg\b[\s\S]*<\/svg>\s*$/.test(svg) ||
    /<!|<\?|&|\bon\w+\s*=|(?:href|style|url\s*\()/i.test(svg)
  )
    throw invalid("Unsafe SVG");
  const tags = [...svg.matchAll(/<\/?([A-Za-z][\w:-]*)\b[^>]*>/g)];
  if (
    !tags.length ||
    tags.some(
      (m) =>
        ![
          "svg",
          "g",
          "path",
          "circle",
          "rect",
          "line",
          "polyline",
          "polygon",
          "ellipse",
          "title",
        ].includes(m[1]),
    )
  )
    throw invalid("Unsafe SVG");
  if (svg.replace(/<[^>]+>/g, "").includes("<")) throw invalid("Unsafe SVG");
  return svg;
}
export function httpIntegration(d, { allowOrigin = () => false } = {}) {
  keys(d, [
    "id",
    "revision",
    "name",
    "category",
    "svg",
    "source",
    "origins",
    "auth",
    "operations",
    "capabilities",
    "headers",
  ]);
  for (const k of ["id", "revision", "name", "category"]) text(d[k], k, 200);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(d.id))
    throw invalid("Invalid integration id");
  safeSvg(d.svg);
  keys(d.source, ["docsUrl", "sourceUrl", "version"]);
  httpsUrl(d.source.docsUrl, "docs URL");
  httpsUrl(d.source.sourceUrl, "source URL");
  text(d.source.version, "source version");
  list(d.origins, "origins");
  for (const origin of d.origins) {
    const u = new URL(origin);
    if (
      u.origin !== origin ||
      u.username ||
      u.password ||
      (u.protocol !== "https:" &&
        !(u.protocol === "http:" && allowOrigin(origin)))
    )
      throw invalid("Invalid allowed origin");
  }
  if (d.headers !== undefined) {
    keys(d.headers, Object.keys(d.headers ?? {}));
    const headerNames = new Set();
    for (const [name, value] of Object.entries(d.headers)) {
      if (headerNames.has(name.toLowerCase()))
        throw invalid("Duplicate integration header");
      headerNames.add(name.toLowerCase());
      if (
        !/^(accept|x-[a-z0-9-]*version)$/i.test(name) ||
        typeof value !== "string" ||
        !value ||
        value.length > 200 ||
        /[^\x20-\x7e]/.test(value)
      )
        throw invalid("Invalid integration header");
    }
  }
  keys(d.auth, ["type", "vaultRef", "header"]);
  if (!["bearer", "apiKey"].includes(d.auth.type))
    throw invalid("Unsupported authentication");
  text(d.auth.vaultRef, "vault reference", 128);
  if (
    !/^[A-Za-z0-9._@-]+$/.test(d.auth.vaultRef) ||
    [".", ".."].includes(d.auth.vaultRef)
  )
    throw invalid("Invalid vault reference");
  if (
    d.auth.type === "apiKey" &&
    (!/^[A-Za-z0-9-]+$/.test(d.auth.header ?? "") ||
      /^(host|cookie|authorization|content-length|connection)$/i.test(
        d.auth.header,
      ))
  )
    throw invalid("Invalid API key header");
  if (
    d.auth.type === "apiKey" &&
    Object.keys(d.headers ?? {}).some(
      (k) => k.toLowerCase() === d.auth.header.toLowerCase(),
    )
  )
    throw invalid("Credential header conflicts with metadata");
  if (d.auth.type === "bearer" && d.auth.header !== undefined)
    throw invalid("Invalid bearer header");
  list(d.capabilities, "capabilities").forEach((x) =>
    text(x, "capability", 200),
  );
  keys(d.operations, Object.keys(d.operations ?? {}));
  if (
    !Object.keys(d.operations).length ||
    Object.keys(d.operations).length > 100
  )
    throw invalid("Invalid operations");
  for (const [name, op] of Object.entries(d.operations)) {
    text(name, "operation", 200);
    keys(op, ["method", "path", "inputSchema", "outputSchema", "capability"]);
    if (
      !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(op.method) ||
      typeof op.path !== "string" ||
      !/^\/(?!\/)[^?#\\]*$/.test(op.path) ||
      /[\x00-\x20]/.test(op.path) ||
      /%(?:2f|5c|00|0a|0d)/i.test(op.path)
    )
      throw invalid("Invalid operation");
    if (!d.capabilities.includes(op.capability))
      throw invalid("Unknown operation capability");
    schema(op.inputSchema);
    schema(op.outputSchema);
  }
  return JSON.parse(JSON.stringify(d));
}

export { httpIntegration as integration };
