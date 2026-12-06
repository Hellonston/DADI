// Minimal argv parser: --key value, --key=value, --flag, positionals.
export function parseArgs(argv: string[], flags: string[] = []) {
  const opts: Record<string, string | boolean> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = (eq > 0 ? a.slice(2, eq) : a.slice(2)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (eq > 0) opts[k] = a.slice(eq + 1);
      else if (flags.includes(k) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) opts[k] = true;
      else opts[k] = argv[++i];
    } else pos.push(a);
  }
  return { opts, pos };
}
export const str = (v: unknown) => (typeof v === "string" ? v : undefined);
