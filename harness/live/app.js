// Page of the live call console. It only ever talks to the local relay: the microphone goes
// up as PCM16 mono 24 kHz, and what comes back is agent audio plus the normalized event stream
// documented in events.mts and in the README.
(() => {
  "use strict";

  const RATE = 24000;
  const CHUNK_SAMPLES = 2400; // 100 ms per message: small enough for the VAD, large enough not to flood the socket
  const METER_BARS = 14;
  const RAW_LIMIT = 400;

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const STATUS_LABEL = {
    idle: "Sin llamada",
    connecting: "Conectando con el agente",
    ready: "En línea, puedes hablar",
    listening: "Te está oyendo",
    thinking: "Pensando",
    speaking: "Hablando",
    ended: "Llamada terminada",
    error: "La llamada se cortó",
  };
  const ERROR_LABEL = {
    elevenlabs: "ElevenLabs devolvió un error.",
    tool: "Una llamada a tool no se ejecutó.",
    portal: "No se pudo leer el portal de prueba.",
    relay: "Falló el relay local.",
  };

  // ---------- formatting ----------
  const fmtMs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1).replace(".", ",")} s`);
  const fmtBytes = (n) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1).replace(".", ",")} kB (${n} bytes)`);
  const fmtClock = (ms) => {
    const s = Math.max(0, ms) / 1000;
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`;
  };

  function jsonNode(value) {
    const pre = el("pre", "json");
    const put = (text, cls) => pre.append(cls ? el("span", cls, text) : text);
    const walk = (v, depth) => {
      const pad = "  ".repeat(depth);
      if (v === null || typeof v === "boolean") put(String(v), "j-lit");
      else if (typeof v === "string") put(JSON.stringify(v), "j-str");
      else if (typeof v === "number") put(String(v), "j-num");
      else {
        const isArray = Array.isArray(v);
        const keys = isArray ? v.map((_, i) => i) : Object.keys(v);
        if (!keys.length) return put(isArray ? "[]" : "{}");
        put(isArray ? "[\n" : "{\n");
        keys.forEach((k, i) => {
          put(`${pad}  `);
          if (!isArray) {
            put(JSON.stringify(k), "j-key");
            put(": ");
          }
          walk(v[k], depth + 1);
          put(i < keys.length - 1 ? ",\n" : "\n");
        });
        put(pad + (isArray ? "]" : "}"));
      }
    };
    walk(value, 0);
    return pre;
  }

  const tryJson = (text) => {
    try {
      const v = JSON.parse(text);
      return v !== null && typeof v === "object" ? v : undefined;
    } catch {
      return undefined;
    }
  };

  // Keeps a column pinned to its newest entry, unless the user scrolled up to read something.
  function follow(box, mutate) {
    const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    mutate();
    if (pinned) box.scrollTop = box.scrollHeight;
  }

  // ---------- state ----------
  let ws = null;
  let relayUp = false;
  let phase = "idle"; // idle | starting | live
  let serverStatus = "idle";
  let callT0 = 0;
  let mic = null; // { ctx, stream, node }
  let playHead = 0;
  let carry = null;
  const playing = new Set();

  // Echo gate. Without headphones the mic picks up the agent's own voice; the server VAD took
  // that as the user talking over it, so the reply was cut ~200 ms in and the echo even became a
  // phantom user turn. While the agent is audible the mic sends silence, unless the sound is
  // clearly louder than the echo for two chunks in a row: a real interruption is louder and
  // longer than what leaks from the speakers. Silence (not nothing) is sent so the relay's
  // audio clock, and with it the latency measure, stays continuous.
  const ECHO_TAIL_S = 0.35; // a room keeps ringing a little after the last sample plays
  const BARGE_IN_MIN = 0.05; // RMS; normal speech close to a laptop mic is well above this
  const BARGE_IN_CHUNKS = 2;
  let echoTailUntil = 0;
  let echoLevel = 0.01;
  let loudChunks = 0;
  let heldChunk = null;
  let bargeInOpen = false;
  const agentAudible = () => playing.size > 0 || (mic && mic.ctx.currentTime < echoTailUntil);

  // Barge-in confirmation: see the "user.speech_started" handler.
  const BARGE_CONFIRM_MS = 500;
  let bargeTimer = null;
  let lastAudioResponse = null;
  const cutResponses = new Set();

  // Returns the chunks to send for one mic chunk: [] never, the real audio, or silence.
  // Noise gate for when the agent is quiet. A laptop mic in a room sends fan hum and background
  // voices; the server VAD took that as the caller still talking and one turn lasted 68 s before
  // the agent could answer. Below the learned room level the mic sends silence, so the VAD sees
  // a clean end of speech. A short hangover keeps word endings, and the chunk before the gate
  // opens is sent too, so the first syllable is not lost.
  // Tuned after a laptop test where the first version (floor x2.5, cap 0.05) learned the hum the
  // browser's auto gain raises and then kept the caller out. The floor now follows the quietest
  // chunks (fast down, very slow up) and is capped, so speech always clears it.
  const NOISE_MIN = 0.006;
  const NOISE_MAX_FLOOR = 0.015;
  const NOISE_HANGOVER_CHUNKS = 5; // 500 ms
  let noiseFloor = 0.004;
  let hangover = 0;
  let preRoll = null;
  function noiseGate(pcm, lvl) {
    const open = lvl > Math.max(NOISE_MIN, noiseFloor * 2);
    if (open) {
      const out = hangover === 0 && preRoll ? [preRoll, pcm] : [pcm];
      hangover = NOISE_HANGOVER_CHUNKS;
      preRoll = null;
      return out;
    }
    if (hangover > 0) {
      hangover--;
      return [pcm];
    }
    // Learned only from quiet chunks, so speech never raises the floor.
    noiseFloor = lvl < noiseFloor ? noiseFloor * 0.7 + lvl * 0.3 : noiseFloor * 0.995 + lvl * 0.005;
    noiseFloor = Math.min(NOISE_MAX_FLOOR, Math.max(0.002, noiseFloor));
    preRoll = pcm;
    return [new ArrayBuffer(pcm.byteLength)];
  }

  function gateMic(pcm, lvl) {
    if (!agentAudible()) {
      loudChunks = 0;
      heldChunk = null;
      bargeInOpen = false;
      return noiseGate(pcm, lvl);
    }
    if (bargeInOpen) return [pcm];
    const threshold = Math.max(BARGE_IN_MIN, echoLevel * 3);
    if (lvl > threshold) {
      loudChunks++;
      if (loudChunks >= BARGE_IN_CHUNKS) {
        // The first loud chunk was held back as silence; send it now so the STT gets the word start.
        bargeInOpen = true;
        const out = heldChunk ? [heldChunk, pcm] : [pcm];
        heldChunk = null;
        return out;
      }
      heldChunk = pcm;
      return [new ArrayBuffer(pcm.byteLength)];
    }
    loudChunks = 0;
    heldChunk = null;
    echoLevel = echoLevel * 0.9 + lvl * 0.1;
    return [new ArrayBuffer(pcm.byteLength)];
  }

  // ---------- banner ----------
  let bannerKey = null;
  function showError(key, text, detail) {
    bannerKey = key;
    $("banner-text").textContent = text;
    $("banner-detail").textContent = detail || "";
    $("banner").hidden = false;
  }
  function clearError(key) {
    if (key && key !== bannerKey) return;
    bannerKey = null;
    $("banner").hidden = true;
  }
  $("banner-close").onclick = () => clearError();

  // ---------- status, meter, controls ----------
  for (let i = 0; i < METER_BARS; i++) $("meter").append(el("i"));
  let level = 0;
  function setLevel(v) {
    // Fast attack, slow release, so short words still register on a 10 Hz update.
    level = Math.max(v, level * 0.6);
    const lit = Math.round(Math.min(1, Math.sqrt(level) * 2.2) * METER_BARS);
    [...$("meter").children].forEach((bar, i) => bar.classList.toggle("on", i < lit));
  }

  function render() {
    // The relay marks a reply as done when its audio has been sent, but short replies arrive in
    // one burst and keep playing for seconds. The speakers are the truth for "speaking".
    const shown = playing.size && (serverStatus === "ready" || serverStatus === "thinking") ? "speaking" : serverStatus;
    $("dot").dataset.status = shown;
    $("status-label").textContent = STATUS_LABEL[shown] || shown;
    const call = $("call");
    call.dataset.phase = phase;
    call.textContent = phase === "idle" ? "Iniciar llamada" : phase === "starting" ? "Cancelar" : "Terminar llamada";
    call.disabled = !relayUp && phase === "idle";
    $("reset").disabled = !relayUp;
  }

  // ---------- microphone ----------
  // Runs on the audio thread. It averages input frames down to 24 kHz (a plain box filter, which
  // is enough for speech) in case the browser refused a 24 kHz context, and packs PCM16 chunks.
  const WORKLET = `
    class PcmCapture extends AudioWorkletProcessor {
      constructor() {
        super();
        this.step = sampleRate / ${RATE};
        this.pos = 0; this.acc = 0; this.count = 0;
        this.buf = new Int16Array(${CHUNK_SAMPLES}); this.n = 0; this.sq = 0;
      }
      push(s) {
        s = Math.max(-1, Math.min(1, s));
        this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        this.sq += s * s;
        if (this.n < this.buf.length) return;
        this.port.postMessage({ pcm: this.buf.buffer, level: Math.sqrt(this.sq / this.n) }, [this.buf.buffer]);
        this.buf = new Int16Array(${CHUNK_SAMPLES}); this.n = 0; this.sq = 0;
      }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (!ch) return true;
        for (let i = 0; i < ch.length; i++) {
          this.acc += ch[i]; this.count++; this.pos++;
          if (this.pos < this.step) continue;
          const s = this.acc / this.count;
          this.acc = 0; this.count = 0;
          while (this.pos >= this.step) { this.pos -= this.step; this.push(s); }
        }
        return true;
      }
    }
    registerProcessor("pcm-capture", PcmCapture);
  `;

  function toBase64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  async function buildCapture(stream, options) {
    const ctx = new AudioContext(options);
    try {
      await ctx.resume();
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      const node = new AudioWorkletNode(ctx, "pcm-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
      node.port.onmessage = ({ data }) => {
        setLevel(data.level);
        if (phase !== "idle" && ws && ws.readyState === WebSocket.OPEN) {
          for (const chunk of gateMic(data.pcm, data.level)) {
            ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: toBase64(new Uint8Array(chunk)) }));
          }
        }
      };
      ctx.createMediaStreamSource(stream).connect(node);
      // The worklet writes nothing to its output; the connection only keeps the graph pulling it.
      node.connect(ctx.destination);
      return { ctx, stream, node };
    } catch (err) {
      ctx.close();
      throw err;
    }
  }

  async function openMic() {
    if (!navigator.mediaDevices || !window.AudioWorkletNode) throw Object.assign(new Error("unsupported"), { name: "Unsupported" });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    try {
      // One 24 kHz context for capture and playback: no resampling on either path in Chrome.
      mic = await buildCapture(stream, { sampleRate: RATE, latencyHint: "interactive" });
    } catch (first) {
      try {
        // Some browsers cannot attach a microphone to a context at another rate; the worklet
        // resamples from the device rate instead.
        mic = await buildCapture(stream, { latencyHint: "interactive" });
      } catch (err) {
        stream.getTracks().forEach((t) => t.stop());
        throw err;
      }
    }
  }

  function closeMic() {
    stopPlayback();
    if (!mic) return;
    mic.node.port.onmessage = null;
    mic.stream.getTracks().forEach((t) => t.stop());
    mic.ctx.close();
    mic = null;
    level = 0;
    setLevel(0);
  }

  function micMessage(err) {
    if (err.name === "NotAllowedError" || err.name === "SecurityError") return ["El navegador no tiene permiso para usar el micrófono. Permítelo desde el candado de la barra de direcciones y vuelve a iniciar la llamada."];
    if (err.name === "NotFoundError" || err.name === "OverconstrainedError") return ["No se encontró ningún micrófono. Conecta uno y vuelve a iniciar la llamada."];
    if (err.name === "NotReadableError") return ["Otro programa está usando el micrófono. Ciérralo y vuelve a iniciar la llamada."];
    if (err.name === "Unsupported") return ["Este navegador no puede capturar el micrófono aquí. Abre esta página con Chrome en http://localhost."];
    return ["No se pudo abrir el micrófono.", err.message];
  }

  // ---------- playback ----------
  function playChunk(b64) {
    if (!mic) return;
    const bin = atob(b64);
    let bytes = new Uint8Array(bin.length + (carry ? 1 : 0));
    let o = 0;
    if (carry !== null) bytes[o++] = carry;
    for (let i = 0; i < bin.length; i++) bytes[o++] = bin.charCodeAt(i);
    // A delta may split a 16-bit sample in two; the odd byte waits for the next one.
    carry = bytes.length % 2 ? bytes[bytes.length - 1] : null;
    const n = bytes.length >> 1;
    if (!n) return;
    const view = new DataView(bytes.buffer);
    const buffer = mic.ctx.createBuffer(1, n, RATE);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    const src = mic.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(mic.ctx.destination);
    const now = mic.ctx.currentTime;
    // Each chunk starts exactly where the previous one ends. After silence or an underrun a
    // small lead is rebuilt, so network jitter does not turn into clicks.
    if (playHead < now + 0.02) playHead = now + 0.08;
    src.start(playHead);
    playHead += buffer.duration;
    echoTailUntil = playHead + ECHO_TAIL_S;
    playing.add(src);
    src.onended = () => {
      playing.delete(src);
      if (!playing.size) render();
    };
    if (playing.size === 1) render();
  }

  function stopPlayback() {
    for (const src of playing) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        /* not started yet */
      }
    }
    playing.clear();
    playHead = 0;
    carry = null;
    echoTailUntil = 0;
  }

  // ---------- conversation ----------
  const conv = $("conv");
  const userTurns = new Map();
  const agentTurns = new Map();
  const latencyByResponse = new Map();
  let lastAgentTurn = null;

  function addTurn(role, label) {
    $("conv-empty").hidden = true;
    const turn = el("div", `turn ${role}`);
    const bubble = el("div", "bubble");
    const meta = el("div", "meta");
    turn.append(el("div", "who", label), bubble, meta);
    follow(conv, () => conv.append(turn));
    return { turn, bubble, meta, tags: new Set() };
  }

  function addTag(t, key, text, cls, title) {
    if (t.tags.has(key)) return;
    t.tags.add(key);
    const tag = el("span", `tag${cls ? ` ${cls}` : ""}`, text);
    if (title) tag.title = title;
    t.meta.append(tag);
  }

  function userTurn(itemId) {
    const key = itemId || "pending";
    let t = userTurns.get(key);
    if (!t) {
      t = addTurn("user", "Tú, según el STT");
      t.bubble.classList.add("pending");
      t.bubble.textContent = "Escuchando…";
      userTurns.set(key, t);
    }
    return t;
  }

  function agentTurn(itemId, responseId) {
    let t = agentTurns.get(itemId);
    if (!t) {
      t = addTurn("agent", "Agente");
      t.responseId = responseId;
      agentTurns.set(itemId, t);
      lastAgentTurn = t;
      applyLatency(t);
    }
    return t;
  }

  function applyLatency(t) {
    const ms = latencyByResponse.get(t.responseId);
    if (ms !== undefined) addTag(t, "latency", `primer audio a los ${fmtMs(ms)}`, "", "Desde que dejaste de hablar hasta el primer audio del agente, incluida la espera del detector de fin de turno");
  }

  const markInterrupted = (t) => addTag(t, "cut", "interrumpido", "busy", "Hablaste encima y se cortó el audio");

  // ---------- tool calls ----------
  const tools = $("tools");
  const calls = new Map();

  function addCall(ev) {
    $("tools-empty").hidden = true;
    const node = el("article", "call");
    const card = el("div", "card");
    const head = el("div", "call-head");
    const state = el("span", "tag busy", "ejecutando");
    head.append(el("span", "call-name", ev.name), state, el("span", "call-time", fmtClock(ev.t - callT0)));
    card.append(head, el("div", "label", "Argumentos"), jsonNode(ev.args));
    node.append(card);
    follow(tools, () => tools.append(node));
    calls.set(ev.id, { node, card, head, state });
    $("tool-count").textContent = String(calls.size);

    // The same call, in place, in the conversation: it shows between which sentences it ran.
    const ref = el("button", "toolref", ev.name);
    ref.type = "button";
    ref.title = "Ver esta llamada";
    ref.onclick = () => {
      node.scrollIntoView({ block: "nearest", behavior: "smooth" });
      node.classList.add("focus");
      setTimeout(() => node.classList.remove("focus"), 1600);
    };
    follow(conv, () => conv.append(ref));
    $("conv-empty").hidden = true;
  }

  function addResult(ev) {
    const c = calls.get(ev.id);
    if (!c) return;
    // A write the gate held back did not run: it is neither "ok" nor an error, and it has no
    // latency, so it gets its own pill instead of looking like a finished call.
    const held = ev.status === "needs_confirmation";
    c.state.className = `tag ${held ? "wait" : ev.ok ? "ok" : "fail"}`;
    c.state.textContent = held ? "Esperando confirmación" : ev.ok ? "ok" : "error";
    if (held) {
      c.state.title = "No se guardó nada: el agente tiene que leerte los datos y esperar tu sí";
      c.node.classList.add("held");
    } else {
      const took = el("span", "tag", fmtMs(ev.latencyMs));
      took.title = "Lo que tardó la tool en responder";
      c.state.after(took);
      if (ev.status === "confirmed") {
        const confirmed = el("span", "tag", "confirmado por ti");
        confirmed.title = "Se ejecutó porque el agente repitió la llamada después de tu respuesta";
        c.state.after(confirmed);
      }
    }

    const details = el("details", "out");
    details.open = true;
    const summary = el("summary", "", "Output que recibió el agente");
    summary.append(el("span", "bytes", fmtBytes(ev.bytes)));
    details.append(summary);
    const parsed = tryJson(ev.output);
    const exact = el("pre", "plain", ev.output);
    if (parsed === undefined) {
      details.append(exact);
    } else {
      // The agent got one line of JSON. It is formatted for reading, with the literal string a
      // click away, because spacing and escapes are part of what the model saw.
      const pretty = jsonNode(parsed);
      const bar = el("div", "out-tools");
      const toggle = el("button", "pill small", "Ver texto exacto");
      toggle.type = "button";
      exact.hidden = true;
      toggle.onclick = () => {
        exact.hidden = !exact.hidden;
        pretty.hidden = !exact.hidden;
        toggle.textContent = exact.hidden ? "Ver texto exacto" : "Ver con formato";
      };
      bar.append(toggle);
      details.append(bar, pretty, exact);
    }
    follow(tools, () => c.card.append(details));
  }

  // ---------- portal ----------
  const COLUMNS = {
    pedidos: [["id", "N°", "id"], ["cliente", "Cliente"], ["producto", "Producto"], ["cantidad", "Cantidad", "n"]],
    clientes: [["id", "ID", "id"], ["nombre", "Nombre"], ["rut", "RUT", "n"], ["telefono", "Teléfono", "n"]],
  };
  const seen = {};

  function renderTable(name, rows) {
    const table = $(name);
    const before = seen[name];
    const now = new Map(rows.map((r) => [String(r.id), JSON.stringify(r)]));
    seen[name] = now;
    table.replaceChildren();
    $(`${name}-count`).textContent = String(rows.length);

    const head = el("tr");
    for (const [, label] of COLUMNS[name]) head.append(el("th", "", label));
    table.append(head);
    if (!rows.length) {
      const tr = el("tr");
      const td = el("td", "none", name === "pedidos" ? "Sin pedidos todavía." : "Sin clientes.");
      td.colSpan = COLUMNS[name].length;
      tr.append(td);
      table.append(tr);
      return;
    }
    for (const row of rows) {
      const tr = el("tr");
      // Nothing is highlighted on the first snapshot: a change needs a "before".
      if (before && before.get(String(row.id)) !== now.get(String(row.id))) tr.className = "changed";
      for (const [key, , cls] of COLUMNS[name]) {
        const value = row[key];
        const td = el("td", cls || "", value === "" || value === undefined || value === null ? "sin dato" : String(value));
        if (td.textContent === "sin dato") td.classList.add("none");
        if (name === "pedidos" && key === "cliente") td.append(el("span", "sub", `id ${row.cliente_id}`));
        tr.append(td);
      }
      table.append(tr);
    }
  }

  // ---------- raw events ----------
  const rawLog = $("raw-log");
  function addRaw(ev) {
    const { type, seq, t, ...rest } = ev;
    const line = el("div", `raw-line${type === "error" ? " err" : ""}`);
    line.append(el("span", "t", fmtClock(t - callT0)), el("span", "ty", type), el("span", "p", JSON.stringify(rest)));
    line.onclick = () => line.classList.toggle("open");
    follow(rawLog, () => {
      rawLog.append(line);
      while (rawLog.childElementCount > RAW_LIMIT) rawLog.firstElementChild.remove();
    });
  }
  $("raw-toggle").onchange = (e) => {
    $("raw").hidden = !e.target.checked;
    rawLog.scrollTop = rawLog.scrollHeight;
  };
  $("raw-clear").onclick = () => rawLog.replaceChildren();

  function resetCallViews() {
    for (const box of [conv, tools]) for (const n of [...box.children]) if (!n.classList.contains("empty")) n.remove();
    $("conv-empty").hidden = false;
    $("tools-empty").hidden = false;
    $("tool-count").textContent = "";
    userTurns.clear();
    agentTurns.clear();
    calls.clear();
    latencyByResponse.clear();
    lastAgentTurn = null;
  }

  // ---------- events from the relay ----------
  function onEvent(ev) {
    if (ev.type === "audio") {
      // A reply the user really talked over stays silent even if more of it arrives later.
      if (cutResponses.has(ev.responseId)) return;
      lastAudioResponse = ev.responseId;
      return playChunk(ev.audio);
    }
    if (ev.type === "status" && ev.status === "connecting") callT0 = ev.t;
    addRaw(ev);

    switch (ev.type) {
      case "status":
        serverStatus = ev.status;
        if (ev.logFile) $("log-file").textContent = `Guardando en harness/${ev.logFile}`;
        if (ev.status === "ended" || ev.status === "error") {
          closeMic();
          phase = "idle";
        } else if (ev.status !== "connecting" && phase === "starting") {
          phase = "live";
        }
        render();
        break;

      case "user.speech_started":
        // The agent is cut only if the speech lasts BARGE_CONFIRM_MS. A breath, a cough or the
        // tail of the caller's last word also starts "speech", and cutting on it silenced short
        // replies like "Un momento" a few milliseconds in.
        clearTimeout(bargeTimer);
        if (playing.size) {
          const target = lastAudioResponse;
          const turn = lastAgentTurn;
          bargeTimer = setTimeout(() => {
            if (target) cutResponses.add(target);
            stopPlayback();
            if (turn) markInterrupted(turn);
          }, BARGE_CONFIRM_MS);
        }
        userTurn(ev.itemId);
        render();
        break;

      case "user.speech_stopped":
        // Speech too short to be an interruption: the agent keeps talking.
        clearTimeout(bargeTimer);
        userTurn(ev.itemId).bubble.textContent = "Transcribiendo…";
        break;

      case "user.transcript": {
        const t = userTurn(ev.itemId);
        t.bubble.classList.toggle("pending", !ev.text);
        t.bubble.textContent = ev.text || "No se entendió ninguna palabra.";
        if (ev.sinceSpeechEndMs !== null) addTag(t, "stt", `transcrito a los ${fmtMs(ev.sinceSpeechEndMs)}`, "", "Desde que dejaste de hablar hasta que la transcripción estuvo lista");
        break;
      }

      case "agent.transcript": {
        const t = agentTurn(ev.itemId, ev.responseId);
        follow(conv, () => {
          t.bubble.classList.toggle("pending", !ev.text);
          t.bubble.textContent = ev.text || (ev.final ? "Se cortó antes de decir nada." : "…");
        });
        if (ev.interrupted) markInterrupted(t);
        break;
      }

      case "latency":
        latencyByResponse.set(ev.responseId, ev.ms);
        for (const t of agentTurns.values()) if (t.responseId === ev.responseId) applyLatency(t);
        break;

      case "tool.call":
        addCall(ev);
        break;

      case "tool.result":
        addResult(ev);
        break;

      case "portal.state":
        renderTable("pedidos", ev.pedidos);
        renderTable("clientes", ev.clientes);
        clearError("portal");
        break;

      case "error":
        showError(ev.source, ev.fatal ? `La llamada se cortó. ${ERROR_LABEL[ev.source] || ""}` : ERROR_LABEL[ev.source] || "Error.", ev.message);
        break;
    }
  }

  // ---------- relay connection ----------
  function connect() {
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/call`);
    ws.onopen = () => {
      relayUp = true;
      clearError("relay-down");
      render();
    };
    ws.onmessage = (m) => onEvent(JSON.parse(m.data));
    ws.onclose = () => {
      const wasUp = relayUp;
      relayUp = false;
      if (phase !== "idle") {
        closeMic();
        phase = "idle";
        serverStatus = "error";
      }
      // Shown once per outage; the retry below keeps going quietly until the relay is back.
      if (wasUp || bannerKey === null) showError("relay-down", "No hay conexión con el relay local. Comprueba que «npm run live» sigue corriendo; la página se reconecta sola.");
      render();
      setTimeout(connect, 2000);
    };
  }

  const send = (msg) => ws && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

  $("call").onclick = async () => {
    if (phase !== "idle") {
      send({ type: "stop" });
      closeMic();
      phase = "idle";
      serverStatus = "ended";
      return render();
    }
    phase = "starting";
    serverStatus = "connecting";
    render();
    try {
      // The microphone comes first: a denied permission must not open a paid session.
      await openMic();
    } catch (err) {
      phase = "idle";
      serverStatus = "idle";
      render();
      return showError("mic", ...micMessage(err));
    }
    // "Cancelar" may have been pressed while the permission prompt was open.
    if (phase !== "starting") return closeMic();
    clearError();
    resetCallViews();
    send({ type: "start" });
  };

  $("reset").onclick = () => send({ type: "reset" });

  render();
  connect();
})();
