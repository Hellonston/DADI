// Checks an integration definition with the team's validator (mapping/validator/integrations/definition.mjs).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./envfile.js";

export const VALIDATOR = process.env.DADI_VALIDATOR || join(ROOT, "..", "mapping", "validator", "integrations", "definition.mjs");

export async function validateDefinition(definition: any): Promise<{ valid: boolean | null; message: string }> {
  if (!definition) return { valid: false, message: "no integration definition was built" };
  if (!existsSync(VALIDATOR)) return { valid: null, message: `validator not found at ${VALIDATOR}` };
  const { integration } = await import(pathToFileURL(VALIDATOR).href);
  try {
    integration(definition);
    return { valid: true, message: `VALID per the team's definition.mjs: ${definition.id} ${Object.keys(definition.operations).length} operations` };
  } catch (e: any) {
    return { valid: false, message: `REJECTED: ${e.message}` };
  }
}
