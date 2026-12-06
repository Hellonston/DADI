import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { HarnessError, retryInfra } from "./util.mts";

// Eleven Realtime defaults to 16-bit mono PCM at 24 kHz in both directions.
export const SAMPLE_RATE = 24_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const API = process.env.ELEVEN_API_BASE ?? "https://api.elevenlabs.io";

export const seconds = (pcm: Buffer) => pcm.length / BYTES_PER_SECOND;
export const silence = (secs: number) => Buffer.alloc(Math.round(secs * BYTES_PER_SECOND));

// Root-mean-square amplitude, 0..1. Real speech sits around 0.03-0.2; under ~0.005 is silence.
export function rms(pcm: Buffer): number {
  const n = Math.floor(pcm.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

export function pcmToWav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(BYTES_PER_SECOND, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// The realtime model emits expressive tags like "[happy]" in transcripts; they are not spoken.
export const stripTags = (s: string) => s.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();

// Spanish number words. The agent's transcript spells prices out ("cincuenta y cuatro mil") while
// STT writes digits ("54 990"), so both forms are dropped and only the remaining words compared.
const NUMBER_WORD =
  /^(uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\w+|veinte|veinti\w+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|\w+cientos|\w+cientas|mil|millon|millones)$/;

const words = (s: string) =>
  stripTags(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .split(/[^a-z]+/)
    .filter((w) => w.length > 2 && !NUMBER_WORD.test(w));

// Fraction of the expected words that were actually heard (order-insensitive).
export function wordRecall(expected: string, heard: string): number {
  const exp = words(expected);
  if (!exp.length) return 1;
  const got = new Set(words(heard));
  return exp.filter((w) => got.has(w)).length / exp.length;
}

export async function tts(apiKey: string, text: string, voiceId: string, cacheDir: string): Promise<Buffer> {
  // Cached on disk: the same sentence always produces the same input audio, which keeps runs
  // comparable and avoids paying for TTS on every repeat.
  const key = createHash("sha256").update(`${voiceId}\n${text}`).digest("hex").slice(0, 16);
  const file = path.join(cacheDir, `${key}.pcm`);
  try {
    return await readFile(file);
  } catch {
    /* not cached yet */
  }
  const pcm = await retryInfra(async () => {
    const res = await fetch(`${API}/v1/text-to-speech/${voiceId}?output_format=pcm_24000`, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify({ text, model_id: "eleven_flash_v2_5", language_code: "es" }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) throw new HarnessError("contract", `TTS rejected (${res.status}): the API key needs "Text to speech" access`);
    if (!res.ok) throw new HarnessError("infra", `TTS HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return Buffer.from(await res.arrayBuffer());
  }, "TTS");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(file, pcm);
  return pcm;
}

export async function stt(apiKey: string, pcm: Buffer): Promise<string> {
  return retryInfra(async () => {
    const form = new FormData();
    form.append("model_id", "scribe_v1");
    form.append("language_code", "es");
    form.append("file", new Blob([new Uint8Array(pcmToWav(pcm))], { type: "audio/wav" }), "reply.wav");
    const res = await fetch(`${API}/v1/speech-to-text`, { method: "POST", headers: { "xi-api-key": apiKey }, body: form, signal: AbortSignal.timeout(30_000) });
    if (res.status === 401 || res.status === 403) throw new HarnessError("contract", `STT rejected (${res.status}): the API key needs "Speech to text" access`);
    if (!res.ok) throw new HarnessError("infra", `STT HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return ((await res.json()) as { text: string }).text;
  }, "STT");
}
