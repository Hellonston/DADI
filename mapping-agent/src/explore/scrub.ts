// Removes the password used to log in (and marks the username) from the HAR and the action logs, before they leave the machine.
// Universal: replaces the value in all its forms (plain text, escaped JSON, urlencoded); nothing site-specific.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function forms(v: string) {
  const out = new Set([v, encodeURIComponent(v), encodeURIComponent(v).replace(/%20/g, "+"), JSON.stringify(v).slice(1, -1)]);
  return [...out].filter((x) => x && x.length >= 3);
}

export function scrubHar(file: string, secret = process.env.DADI_PASS, user = process.env.DADI_USER) {
  if (!existsSync(file) || !secret) return 0;
  let txt = readFileSync(file, "utf8"), n = 0;
  const rep = (val: string, mark: string) => {
    for (const f of forms(val)) {
      const parts = txt.split(f);
      n += parts.length - 1;
      txt = parts.join(mark);
    }
  };
  rep(secret, "<secret>");
  if (user && user.length >= 3) rep(user, "<user>");
  writeFileSync(file, txt);
  return n;
}

/** Everything a run leaves on disk that may carry what was typed: the HAR and the action logs. */
export function scrubRun(dir: string, secret = process.env.DADI_PASS, user = process.env.DADI_USER) {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => /\.har$|^actions.*\.jsonl$/.test(f)).reduce((n, f) => n + scrubHar(join(dir, f), secret, user), 0);
}
