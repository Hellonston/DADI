// Validation against the committed JSON Schemas (schemas/*.v1.schema.json), the same files the builder uses.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { ROOT } from "../core/envfile.js";
import { SCHEMAS } from "./schema-defs.js";

export const SCHEMA_DIR = join(ROOT, "schemas");
export type SchemaName = keyof typeof SCHEMAS & string;

/** Writes schemas/*.schema.json from schema-defs.ts (npm run schemas). */
export function writeSchemas(dir = SCHEMA_DIR) {
  for (const [name, s] of Object.entries(SCHEMAS)) writeFileSync(join(dir, `${name}.schema.json`), JSON.stringify(s, null, 2) + "\n");
  return Object.keys(SCHEMAS);
}

let ajv: any = null;
function compiled(name: string) {
  if (!ajv) {
    const A: any = (Ajv2020 as any).default || Ajv2020;
    ajv = new A({ allErrors: true, strict: false });
    for (const n of Object.keys(SCHEMAS)) {
      const p = join(SCHEMA_DIR, `${n}.schema.json`);
      ajv.addSchema(JSON.parse(readFileSync(existsSync(p) ? p : p, "utf8")), n);
    }
  }
  return ajv.getSchema(name);
}

export function validate(name: SchemaName, value: unknown): { valid: boolean; errors: string[] } {
  const v = compiled(name);
  const valid = !!v(value);
  return { valid, errors: valid ? [] : (v.errors || []).map((e: any) => `${e.instancePath || "/"} ${e.message}`) };
}
