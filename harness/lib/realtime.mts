import WebSocket from "ws";
import { HarnessError, retryInfra, withTimeout } from "./util.mts";
import { silence, stripTags } from "./audio.mts";
import type { McpTool, ToolResult } from "./mcp.mts";

// Eleven Realtime speaks the OpenAI Realtime wire protocol. Verified against the live API on
// 2026-12-06: Bearer auth from Node works, input_text and PCM audio turns work, semantic VAD
// commits synthetic speech, and function calls arrive as `function_call` items in `response.done`.
const API = process.env.ELEVEN_API_BASE ?? "https://api.elevenlabs.io";
const WS_URL = process.env.ELEVEN_REALTIME_WS ?? "wss://api.elevenlabs.io/v1/convai/realtime";
const CHUNK_BYTES = 9_600; // 200 ms of 24 kHz PCM16, close to what a browser mic sends

export type AgentConfig = {
  model: string;
  instructions: string;
  temperature?: number;
  toolChoice?: "auto" | "required" | "none";
  tools?: string[];
};

export type SessionMode = { audio: boolean; turnDetection?: "vad" | "manual" };

export type ToolCall = {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  latencyMs: number;
  output: string;
};

export type TurnResult = {
  reply: string;
  toolCalls: ToolCall[];
  turnMs: number;
  // Audio mode only:
  heard?: string; // what the realtime STT understood from the user audio
  firstAudioMs?: number; // user stops talking -> first agent audio byte (what the audience waits)
  replyAudio?: Buffer;
};
export type ToolExecutor = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

// Server events are untyped JSON from the wire; the harness only reads a handful of fields.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RtEvent = { type: string; [k: string]: any };

export function toFunctionTools(tools: McpTool[], only?: string[]) {
  return tools
    .filter((t) => !only || only.includes(t.name))
    .map((t) => ({ type: "function", name: t.name, description: t.description ?? "", parameters: t.inputSchema }));
}

async function mintClientSecret(apiKey: string, session: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${API}/v1/convai/realtime/client_secrets`, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({ session, expires_after: { anchor: "created_at", seconds: 600 } }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await res.text();
  if (res.status === 401 || res.status === 403) {
    // Permission problems never fix themselves; failing fast avoids burning retries.
    throw new HarnessError("contract", `ElevenLabs rejected the API key (${res.status}): ${body.slice(0, 300)}`);
  }
  if (res.status === 422) throw new HarnessError("contract", `Realtime session config rejected: ${body.slice(0, 400)}`);
  if (!res.ok) throw new HarnessError("infra", `mint client secret: HTTP ${res.status} ${body.slice(0, 300)}`);
  return JSON.parse(body).value as string;
}

export class RealtimeSession {
  private ws: WebSocket;
  private mode: SessionMode;
  private inbox: RtEvent[] = [];
  private cursor = 0;
  private wake: (() => void) | null = null;
  private closedReason: string | null = null;
  // Side channels filled straight from the socket, so their timing does not depend on which
  // event the turn loop happens to be waiting for.
  private committedAt = new Map<string, number>();
  private inputTranscripts = new Map<string, string>();
  private audioByResponse = new Map<string, Buffer[]>();
  private firstAudioAt = new Map<string, number>();

  private constructor(ws: WebSocket, mode: SessionMode) {
    this.ws = ws;
    this.mode = mode;
    ws.on("message", (raw) => {
      const e = JSON.parse(raw.toString()) as RtEvent;
      if (e.type === "response.output_audio.delta") {
        if (!this.firstAudioAt.has(e.response_id)) this.firstAudioAt.set(e.response_id, performance.now());
        const chunks = this.audioByResponse.get(e.response_id) ?? [];
        chunks.push(Buffer.from(e.delta, "base64"));
        this.audioByResponse.set(e.response_id, chunks);
        return;
      }
      // Other deltas are streaming fragments; assertions use the final `.done` payloads.
      if (e.type.endsWith(".delta")) return;
      if (e.type === "input_audio_buffer.committed") this.committedAt.set(e.item_id, performance.now());
      if (e.type === "conversation.item.input_audio_transcription.completed") this.inputTranscripts.set(e.item_id, e.transcript ?? "");
      this.inbox.push(e);
      this.wake?.();
    });
    ws.on("close", (code, why) => {
      this.closedReason = `socket closed (${code}${why.length ? ` ${why.toString()}` : ""})`;
      this.wake?.();
    });
    ws.on("error", (err) => {
      this.closedReason = `socket error: ${err.message}`;
      this.wake?.();
    });
  }

  static async open(apiKey: string, agent: AgentConfig, tools: McpTool[], mode: SessionMode = { audio: false }): Promise<RealtimeSession> {
    const session: Record<string, unknown> = {
      type: "realtime",
      model: agent.model,
      instructions: agent.instructions,
      // Text mode keeps tool-choice runs fast and cheap; audio mode exercises STT, VAD and TTS.
      output_modalities: [mode.audio ? "audio" : "text"],
      tools: toFunctionTools(tools, agent.tools),
      tool_choice: agent.toolChoice ?? "auto",
      ...(agent.temperature !== undefined ? { temperature: agent.temperature } : {}),
    };
    if (mode.audio) {
      session.audio = {
        input: {
          format: { type: "audio/pcm", rate: 24_000 },
          transcription: { language: "es" },
          // VAD is what the live demo uses, so it is the default; manual commit exists to tell
          // "VAD missed the end of speech" apart from every other audio failure.
          turn_detection: mode.turnDetection === "manual" ? null : { type: "semantic_vad", create_response: true },
          // "bursty" hung a response in testing on 2026-12-06; "realtime" did not.
          pacing: "realtime",
        },
      };
    }
    return retryInfra(async () => {
      const secret = await mintClientSecret(apiKey, session);
      const ws = new WebSocket(WS_URL, { headers: { Authorization: `Bearer ${secret}` } });
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
          ws.once("unexpected-response", (_req, res) => reject(new Error(`WebSocket upgrade HTTP ${res.statusCode}`)));
        }),
        10_000,
        "Realtime WebSocket open",
      );
      const s = new RealtimeSession(ws, mode);
      await s.waitFor((e) => e.type === "session.created", 15_000, "session.created");
      return s;
    }, "open Realtime session");
  }

  private async waitFor(pred: (e: RtEvent) => boolean, ms: number, what: string): Promise<RtEvent> {
    const deadline = Date.now() + ms;
    for (;;) {
      while (this.cursor < this.inbox.length) {
        const e = this.inbox[this.cursor++];
        if (e.type === "error") throw new HarnessError("infra", `Realtime error event: ${JSON.stringify(e.error ?? e).slice(0, 300)}`);
        if (pred(e)) return e;
      }
      if (this.closedReason) throw new HarnessError("infra", `waiting for ${what}: ${this.closedReason}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new HarnessError("infra", `waiting for ${what}: timed out after ${ms} ms`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  private async until<T>(read: () => T | undefined, ms: number): Promise<T | undefined> {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = read();
      if (v !== undefined || Date.now() >= deadline || this.closedReason) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private send(event: Record<string, unknown>) {
    if (this.ws.readyState !== WebSocket.OPEN) throw new HarnessError("infra", `cannot send ${event.type}: ${this.closedReason ?? "socket not open"}`);
    this.ws.send(JSON.stringify(event));
  }

  async userTurn(text: string, exec: ToolExecutor, opts: { responseTimeoutMs?: number; maxToolRounds?: number } = {}): Promise<TurnResult> {
    const t0 = performance.now();
    this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    this.send({ type: "response.create" });
    const r = await this.runResponses(exec, opts);
    return { reply: r.reply, toolCalls: r.toolCalls, turnMs: performance.now() - t0 };
  }

  async userAudioTurn(pcm: Buffer, exec: ToolExecutor, opts: { responseTimeoutMs?: number; maxToolRounds?: number } = {}): Promise<TurnResult> {
    const t0 = performance.now();
    const before = new Set(this.committedAt.keys());
    const newCommit = () => [...this.committedAt.keys()].find((k) => !before.has(k));
    const vad = this.mode.turnDetection !== "manual";
    const chunkMs = (CHUNK_BYTES / 48_000) * 1000;

    // Streamed at real-time pace, like a microphone. Sending it all at once lets the server see
    // the trailing silence instantly, which hides the VAD end-of-turn wait the audience will hear.
    const appendPaced = async (buf: Buffer, stop?: () => boolean) => {
      const start = performance.now();
      for (let i = 0, n = 0; i < buf.length; i += CHUNK_BYTES, n++) {
        if (stop?.()) return;
        this.send({ type: "input_audio_buffer.append", audio: buf.subarray(i, i + CHUNK_BYTES).toString("base64") });
        const wait = start + (n + 1) * chunkMs - performance.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
    };
    await appendPaced(pcm);
    const speechEndAt = performance.now();
    if (vad) {
      // Keep the "mic" open with silence until VAD ends the turn, as a quiet room would.
      await appendPaced(silence(4), () => newCommit() !== undefined);
    } else {
      this.send({ type: "input_audio_buffer.commit" });
      this.send({ type: "response.create" });
    }

    const itemId = await this.until(newCommit, 5_000);
    if (!itemId) throw new HarnessError("audio", "the server never committed the user audio (VAD did not detect the end of speech)");

    const r = await this.runResponses(exec, opts);
    const heard = (await this.until(() => this.inputTranscripts.get(itemId), 5_000)) ?? "";
    const firstAudio = this.firstAudioAt.get(r.responseIds[0]);
    const replyAudio = Buffer.concat(r.responseIds.flatMap((id) => this.audioByResponse.get(id) ?? []));
    return {
      reply: r.reply,
      toolCalls: r.toolCalls,
      turnMs: performance.now() - t0,
      heard,
      firstAudioMs: firstAudio !== undefined ? firstAudio - speechEndAt : undefined,
      replyAudio,
    };
  }

  // The model may chain several tool calls before its final reply; each round is one response.
  private async runResponses(exec: ToolExecutor, opts: { responseTimeoutMs?: number; maxToolRounds?: number }) {
    const toolCalls: ToolCall[] = [];
    const replyParts: string[] = [];
    const responseIds: string[] = [];
    // Audio responses are paced in real time, so a long spoken answer legitimately takes ~20 s.
    const timeout = opts.responseTimeoutMs ?? (this.mode.audio ? 60_000 : 30_000);

    for (let round = 0; ; round++) {
      const done = await this.waitFor((e) => e.type === "response.done", timeout, "response.done");
      const r = done.response;
      responseIds.push(r.id);
      if (r.status !== "completed") {
        throw new HarnessError("infra", `response ended with status "${r.status}": ${JSON.stringify(r.status_details).slice(0, 300)}`);
      }
      const calls = (r.output ?? []).filter((o: RtEvent) => o.type === "function_call");
      for (const o of r.output ?? []) {
        if (o.type !== "message") continue;
        for (const c of o.content ?? []) {
          const t = c.text ?? c.transcript;
          if (t) replyParts.push(stripTags(t));
        }
      }
      if (!calls.length) break;
      if (round >= (opts.maxToolRounds ?? 4)) {
        // The refused calls are named because they are never executed: without this nobody could
        // tell a harmless extra lookup from a write the agent was about to make.
        const next = calls.map((c: RtEvent) => c.name).join(", ");
        throw new HarnessError("agent", `agent kept calling tools after ${round + 1} rounds (possible loop); it was about to call ${next}`);
      }

      for (const c of calls) {
        let args: Record<string, unknown>;
        try {
          args = c.arguments ? JSON.parse(c.arguments) : {};
        } catch {
          throw new HarnessError("agent", `agent sent non-JSON arguments to ${c.name}: ${String(c.arguments).slice(0, 200)}`);
        }
        const res = await exec(c.name, args);
        toolCalls.push({ name: c.name, args, ok: res.ok, latencyMs: res.latencyMs, output: res.text });
        this.send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: c.call_id, output: res.ok ? res.text : JSON.stringify({ error: res.error }) },
        });
      }
      this.send({ type: "response.create" });
    }
    return { reply: replyParts.join(" ").trim(), toolCalls, responseIds };
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}
