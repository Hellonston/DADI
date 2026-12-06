// Failure kinds decide the exit code and what the report tells you to fix:
//   infra    -> our plumbing (MCP server down, ElevenLabs unreachable): fix the environment, not the agent
//   contract -> the MCP server exposes something the cases do not expect (missing tool, bad schema)
//   agent    -> the model chose the wrong tool, wrong args or a wrong reply: fix descriptions/prompt
//   latency  -> correct answer but too slow to sound natural in a voice demo
//   audio    -> speech path broke: STT misheard the user, VAD missed the turn, or the agent's
//               voice is silent / does not say what its transcript says
//   write    -> the legacy system does not hold what the case expects after the run: a write is
//               missing, wrong or should not have happened, whatever the agent said out loud
export type FailureKind = "infra" | "contract" | "agent" | "latency" | "audio" | "write";
export type Failure = { kind: FailureKind; message: string };

export class HarnessError extends Error {
  kind: FailureKind;
  constructor(kind: FailureKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export function toFailure(err: unknown): Failure {
  if (err instanceof HarnessError) return { kind: err.kind, message: err.message };
  return { kind: "infra", message: err instanceof Error ? err.message : String(err) };
}

export async function withTimeout<T>(p: Promise<T>, ms: number, what: string, kind: FailureKind = "infra"): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HarnessError(kind, `${what}: timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Only network/infra steps are retried. Retrying an agent mistake would hide exactly the
// flakiness the harness exists to measure.
export async function retryInfra<T>(fn: () => Promise<T>, what: string, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (err instanceof HarnessError && err.kind !== "infra") throw err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  const msg = last instanceof Error ? last.message : String(last);
  throw new HarnessError("infra", `${what}: failed after ${attempts} attempts (${msg})`);
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export async function pool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}
