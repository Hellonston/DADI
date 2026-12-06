import { createRequire } from "node:module";
import { chromium } from "playwright";

export type ExploreOptions = {
  url: string;
  outDir: string;
  maxPages?: number;
  maxSteps?: number;
  maxSeconds?: number;
  loginUrl?: string | null;
  allowWrites?: boolean;
  headed?: boolean;
  task?: string;
  actions?: string;
  log?: (m: string) => void;
};
export type FormRecord = {
  page: string; page_title: string; method: string; action: string; id: string; submits: string[];
  fields: { name: string; type: string; label: string }[]; hidden_fields: string[]; executed: boolean;
};
export type ExploreResult = { outDir: string; pages: number; visited: string[]; forms: number; unsubmitted: number; loggedIn: boolean; scrubbed: number };

const shared = createRequire(import.meta.url)("../../../mapping/explore.js") as {
  explore(options: ExploreOptions, engine: { chromium: typeof chromium }): Promise<ExploreResult>;
  langOf(url: string): string;
  isLanguageLink(url: string, text: string, hreflang: string, pageLang: string, startUrl: string): boolean;
};
export const { langOf, isLanguageLink } = shared;
export const explore = (options: ExploreOptions) => shared.explore(options, { chromium });

// Classifies recorded form descriptions; execution uses the shared explorer's live control checks.
export function safeForm(form: { method: string; action: string; id: string; submits: string[]; fields: { name: string; hidden?: boolean }[] }) {
  const label = `${form.id} ${form.submits.join(" ")}`;
  const read = /search|buscar|busca|query|filtr|consult|find|lookup|calcul|simula|estimat/i;
  const field = /^(q|query|search|buscar|keywords?|palabras?([_-]?clave)?|term|termino|término)$/i;
  const write = /\b(guardar|grabar|save|enviar|send|submit|solicitar|request|crear|create|registrar|register|agregar|add|comprar|buy|pagar|pay|cotizar|reservar|book|suscribir|subscribe|inscribir|postular|apply|confirmar|confirm|aceptar|accept|actualizar|update|modificar|editar|edit|cambiar|change|nuevo|nueva|new|subir|upload|adjuntar|attach)\b/i;
  return form.method === "GET" || ((read.test(`${label} ${form.action}`) ||
    form.fields.some(f => !f.hidden && field.test(f.name))) && !write.test(label));
}
