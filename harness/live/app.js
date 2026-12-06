// Page of the live call console. It only ever talks to the local relay: the microphone goes
// up as PCM16 mono 24 kHz, and what comes back is agent audio plus the normalized event stream
// documented in events.mts and in the README.
(() => {
  "use strict";

  const RATE = 24000;
  const CHUNK_SAMPLES = 2400; // 100 ms per message: small enough for the VAD, large enough not to flood the socket
  // Full-level heights (px) of the mic meter bars: the waveform silhouette of the mockup. In
  // silence the same shape stays, a third as tall, so it still reads as a meter and not as dots.
  const METER_REST = 0.4;
  const METER_SHAPE = [8, 14, 20, 12, 18, 9, 15, 6, 11, 5];
  const RAW_LIMIT = 400;

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  // The line under the agent's name, as a phone shows it: the state, then the call timer.
  // "ready" and "listening" read the same to a caller: either way it is their turn to talk.
  const STATUS_LABEL = {
    idle: "Listo para llamar",
    connecting: "Conectando…",
    ready: "Escuchando",
    listening: "Escuchando",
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
  const fmtTimer = (ms) => {
    const s = Math.floor(Math.max(0, ms) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };

  const tryJson = (text) => {
    try {
      const v = JSON.parse(text);
      return v !== null && typeof v === "object" ? v : undefined;
    } catch {
      return undefined;
    }
  };

  // Keeps a scroll box pinned to its newest entry, unless the user scrolled up to read something.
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
  // 300 ms of pre-roll: with only 100 ms the first syllable was often lost before the gate
  // opened, and the STT heard "roma" for "es broma".
  const PRE_ROLL_CHUNKS = 3;
  let preRoll = [];
  function noiseGate(pcm, lvl) {
    const open = lvl > Math.max(NOISE_MIN, noiseFloor * 2);
    if (open) {
      const out = hangover === 0 ? [...preRoll, pcm] : [pcm];
      hangover = NOISE_HANGOVER_CHUNKS;
      preRoll = [];
      return out;
    }
    if (hangover > 0) {
      hangover--;
      return [pcm];
    }
    // Learned only from quiet chunks, so speech never raises the floor.
    noiseFloor = lvl < noiseFloor ? noiseFloor * 0.7 + lvl * 0.3 : noiseFloor * 0.995 + lvl * 0.005;
    noiseFloor = Math.min(NOISE_MAX_FLOOR, Math.max(0.002, noiseFloor));
    preRoll.push(pcm);
    if (preRoll.length > PRE_ROLL_CHUNKS) preRoll.shift();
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

  // ---------- orb ----------
  // The Siri-like orb of the approved mockup: three blurred colour lobes and a white core, plain
  // DOM so the look stays in the stylesheet. This loop only moves it. It follows the microphone
  // while the user holds the floor and the agent's own audio while it plays, so it doubles as
  // the level indicator for both sides of the call.
  const orb = (() => {
    const root = $("orb");
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    // Each lobe keeps the home offset of the mockup (x, y in px) and only sways around it, so
    // the three colours never collapse into one flat tone. s/p: sway speed and phase; r: how
    // much of the common spin the lobe takes, and in which direction.
    const LOBES = [
      { x: -6, y: -4, k: 1.02, s: 0.37, p: 2.3, r: 1 },
      { x: 7, y: 2, k: 1, s: 0.43, p: 4.1, r: -0.7 },
      { x: 0, y: 7, k: 1, s: 0.5, p: 0.4, r: 0.55 },
    ];
    const lobes = [...root.querySelectorAll("i")];

    let raf = 0, last = 0, clock = 0, flow = 0, spin = 0;
    let lvl = 0, target = 0, levelAt = 0, gain = 1, wThink = 0, wSpeak = 0, state = "idle";
    const tapBuf = new Float32Array(512);

    function draw() {
      const still = reduce.matches;
      const v = lvl * gain;
      // Idle it only breathes. A voice swells it and (through --orb-level) brightens the core
      // and the halo. While the agent speaks a slow pulse carries it through the gaps between
      // words, so it never looks idle mid-sentence.
      const breath = still ? 0 : Math.sin(clock * 1.1) * 0.02 * (1 - lvl);
      const pulse = wSpeak * (still ? 0.5 : 0.5 + 0.5 * Math.sin(clock * 5.4)) * 0.03;
      root.style.setProperty("--orb-scale", (1 + breath + v * 0.2 + pulse).toFixed(4));
      root.style.setProperty("--orb-level", v.toFixed(3));
      const sway = still ? 0 : 3 + v * 5;
      lobes.forEach((n, i) => {
        const b = LOBES[i];
        const x = b.x + Math.sin(flow * b.s + b.p) * sway, y = b.y + Math.cos(flow * b.s * 1.7 + b.p) * sway;
        n.style.transform = `rotate(${(spin * b.r).toFixed(2)}deg) translate(${x.toFixed(2)}px,${y.toFixed(2)}px) scale(${(b.k + v * 0.1).toFixed(3)})`;
      });
    }

    // The agent's level is read from what is actually playing, not from the events: short
    // replies arrive in one burst and keep sounding for seconds after the relay says "ready".
    function sampleAgent(now) {
      if (!mic || !playing.size) return;
      mic.tap.getFloatTimeDomainData(tapBuf);
      let sq = 0;
      for (let i = 0; i < tapBuf.length; i++) sq += tapBuf[i] * tapBuf[i];
      target = Math.min(1, Math.sqrt(Math.sqrt(sq / tapBuf.length)) * 1.8);
      gain = 1;
      levelAt = now;
    }

    function step(dt, now) {
      const k = (rate) => 1 - Math.exp(-dt * rate);
      sampleAgent(now);
      // The mic reports ten times a second and stops without a closing zero when the call
      // ends; decay instead of freezing mid-pulse.
      if (now - levelAt > 240) target = 0;
      lvl += (target - lvl) * k(target > lvl ? 24 : 7);
      if (lvl < 0.002 && target === 0) lvl = 0;
      wThink += ((state === "thinking" ? 1 : 0) - wThink) * k(5);
      wSpeak += ((state === "speaking" ? 1 : 0) - wSpeak) * k(6);
      clock += dt;
      flow += dt * (0.55 + lvl * 1.6);
      // Thinking is the only state that swirls the colours, so it is recognisable without the label.
      spin += dt * (4 + wThink * 140 + lvl * gain * 30);
    }
    function frame(now) {
      raf = 0;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
      last = now;
      step(dt, now);
      draw();
      schedule();
    }
    function schedule() {
      if (!raf && !reduce.matches) raf = requestAnimationFrame(frame);
    }
    // Reduced motion: no loop at all. The orb jumps to each new value and is redrawn only when
    // an event changes it, so state and level stay readable without continuous movement.
    function poke() {
      if (!reduce.matches) return schedule();
      lvl = target;
      wThink = state === "thinking" ? 1 : 0;
      wSpeak = state === "speaking" ? 1 : 0;
      draw();
    }
    reduce.addEventListener("change", () => {
      last = 0;
      poke();
    });
    poke();

    return {
      // `g` scales how far a level moves the orb: the orb is the agent, so the user's voice
      // only stirs it while the agent's own moves it fully.
      level(v, g) {
        target = Math.max(0, Math.min(1, v));
        if (target > 0) gain = g;
        levelAt = performance.now();
        poke();
      },
      state(s) {
        if (s === state) return;
        state = s;
        poke();
      },
    };
  })();

  // ---------- status, meter, controls ----------
  for (let i = 0; i < METER_SHAPE.length; i++) $("meter").append(el("i"));
  let level = 0;
  function setLevel(v) {
    // Fast attack, slow release, so short words still register on a 10 Hz update.
    level = Math.max(v, level * 0.6);
    const shown = Math.min(1, Math.sqrt(level) * 2.2);
    // The jitter keeps neighbouring bars from moving as one block, which reads as a voice
    // rather than as a volume slider.
    [...$("meter").children].forEach((bar, i) => {
      const k = METER_REST + (1 - METER_REST) * shown * (0.7 + 0.3 * Math.random());
      bar.style.height = `${Math.max(3, METER_SHAPE[i] * k).toFixed(1)}px`;
    });
    // While the agent is audible the orb follows its voice instead; the bars stay on the mic.
    if (!playing.size) orb.level(shown, 0.5);
  }

  // Call timer, counted from the moment the session is up (not from the click: connecting is
  // not talk time) and frozen at hang-up so the final duration stays on screen.
  let callStartedAt = 0;
  let callEndedAt = 0;
  let ticker = null;
  function renderTimer() {
    $("timer").textContent = callStartedAt ? ` · ${fmtTimer((callEndedAt || performance.now()) - callStartedAt)}` : "";
  }

  const voice = $("voice");
  function render() {
    // The relay marks a reply as done when its audio has been sent, but short replies arrive in
    // one burst and keep playing for seconds. The speakers are the truth for "speaking".
    const shown = playing.size && (serverStatus === "ready" || serverStatus === "thinking") ? "speaking" : serverStatus;
    voice.dataset.status = shown;
    voice.dataset.call = phase === "idle" ? "off" : "on";
    if (phase === "live" && !ticker) {
      callStartedAt = performance.now();
      callEndedAt = 0;
      ticker = setInterval(renderTimer, 250);
    } else if (phase !== "live" && ticker) {
      clearInterval(ticker);
      ticker = null;
      callEndedAt = performance.now();
    }
    // A new call, or a cleared screen, has no duration to show yet.
    if (shown === "connecting" || shown === "idle") callStartedAt = 0;
    // Written only when it changes: the line is a live region and would be read out again.
    const label = STATUS_LABEL[shown] || STATUS_LABEL.idle;
    if ($("state").textContent !== label) $("state").textContent = label;
    renderTimer();
    orb.state(shown);
    $("call").setAttribute("aria-label", phase === "idle" ? "Iniciar llamada" : phase === "starting" ? "Cancelar" : "Terminar llamada");
    $("call").disabled = !relayUp && phase === "idle";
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
      // Listens to what is being played so the orb can move with the agent's voice. It is a side
      // branch: playback still goes straight to the destination.
      const tap = ctx.createAnalyser();
      tap.fftSize = 512;
      return { ctx, stream, node, tap };
    } catch (err) {
      ctx.close();
      throw err;
    }
  }

  async function openMic() {
    if (!navigator.mediaDevices || !window.AudioWorkletNode) throw Object.assign(new Error("unsupported"), { name: "Unsupported" });
    const stream = await navigator.mediaDevices.getUserMedia({
      // voiceIsolation asks the OS (macOS Voice Isolation) to keep only the voice in front of the
      // mic: on a laptop in a room, other people's voices were transcribed as the caller.
      // Browsers that do not support it ignore the constraint.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceIsolation: true, channelCount: 1 },
    });
    try {
      const s = stream.getAudioTracks()[0]?.getSettings?.() ?? {};
      const supported = !!navigator.mediaDevices.getSupportedConstraints?.().voiceIsolation;
      console.info(`[dadi] voiceIsolation: supported=${supported}, active=${s.voiceIsolation ?? "unknown"}`);
    } catch {
      /* diagnostics only */
    }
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
    src.connect(mic.tap);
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
  const log = $("log");
  const userTurns = new Map();
  const agentTurns = new Map();
  const latencyByResponse = new Map();
  let lastAgentTurn = null;

  // Follow the newest line only if the tester has not scrolled up to read something.
  const keepBottom = (mutate) => follow(log, mutate);

  // Only bubbles live in the conversation: what the agent did in the system has its own panel.
  // Each bubble sits in a "turn" wrapper so its footnote travels with it and the spacing can
  // tell a change of speaker from a second bubble by the same one.
  function addMsg(role) {
    $("greeting").hidden = true;
    const turn = el("div", `turn is-${role}`);
    const row = el("p", "m");
    // Sides and colour tell the speakers apart only visually; this prefix does it for screen readers.
    row.append(el("span", "sr", role === "agent" ? "Agente: " : "Tú: "));
    const text = el("span", "txt");
    row.append(text);
    turn.append(row);
    keepBottom(() => log.append(turn));
    return { role, turn, row, text, notes: null, noteKeys: new Set() };
  }

  // A footnote under a bubble (latency, "interrumpido"), created on first use.
  function addNote(t, key, text, cls, title) {
    if (t.noteKeys.has(key)) return;
    t.noteKeys.add(key);
    keepBottom(() => {
      if (!t.notes) {
        t.notes = el("div", "note");
        t.turn.append(t.notes);
      }
      const span = el("span", cls || "", text);
      if (title) span.title = title;
      t.notes.append(span);
    });
  }

  function setText(t, text, pending) {
    keepBottom(() => {
      t.row.classList.toggle("is-pending", !!pending);
      t.text.textContent = text;
    });
  }

  function userTurn(itemId) {
    const key = itemId || "pending";
    let t = userTurns.get(key);
    if (!t) {
      t = addMsg("user");
      setText(t, "Escuchando…", true);
      userTurns.set(key, t);
    }
    return t;
  }

  function agentTurn(itemId, responseId) {
    let t = agentTurns.get(itemId);
    if (!t) {
      t = addMsg("agent");
      t.row.classList.add("is-live");
      t.responseId = responseId;
      agentTurns.set(itemId, t);
      lastAgentTurn = t;
      applyLatency(t);
    }
    return t;
  }

  function applyLatency(t) {
    const ms = latencyByResponse.get(t.responseId);
    if (ms !== undefined) addNote(t, "latency", `Respondió en ${fmtMs(ms)}`, "", "Desde que dejaste de hablar hasta el primer audio del agente, incluida la espera del detector de fin de turno");
  }

  function markInterrupted(t) {
    t.row.classList.add("is-cut");
    addNote(t, "cut", "interrumpido", "is-cut", "Hablaste encima y se cortó el audio");
  }

  // ---------- actions timeline ----------
  // One step per tool call, in the right panel. Each node says where the call stands: running,
  // done, held for the user's confirmation, saved, failed.
  const SVG = {
    // pathLength="1" lets the stylesheet draw the check in without knowing its real length.
    check: '<svg class="i-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path pathLength="1" d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    cross: '<svg class="i-cross" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>',
    chev: '<svg class="s-cv" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>',
  };
  const EFFECT_LABEL = { read: "lectura", write: "escritura" };
  const STATE_LABEL = { run: "en curso", done: "listo", wait: "esperando tu confirmación", saved: "guardado", fail: "falló", skip: "sin resultado" };
  const tlScroll = $("tl-scroll");
  const acts = new Map();

  // The tools come from the connector's catalog, so nothing here may depend on a tool name. The
  // wording is derived from what every tool declares: its effect and its arguments.
  const QUERY_ARGS = ["q", "query", "buscar", "busqueda", "search", "texto"];
  const queryOf = (args) => {
    const q = QUERY_ARGS.map((k) => args[k]).find((v) => typeof v === "string" && v.trim());
    return q ? q.trim() : "";
  };
  // A catalog title written for people ("Crear pedido") is the step title as it is. One that a
  // generator derived from a route ('form "Buscar" GET /buscar.php') is not plain language, so
  // the step is named from its effect instead; the catalog title stays in the technical detail.
  const TECH_TITLE = /[\/_"<>{}]|\b(GET|POST|PUT|PATCH|DELETE)\b/;
  function stepTitle(ev) {
    if (ev.title && !TECH_TITLE.test(ev.title)) return ev.title;
    if (ev.effect === "write") return "Guardar en el sistema";
    const q = queryOf(ev.args);
    if (q) return `Buscar «${q}»`;
    return ev.effect === "read" ? "Consultar el sistema" : ev.title || ev.name;
  }
  function startLine(ev) {
    if (ev.effect === "write") return "Guardando en el sistema…";
    if (queryOf(ev.args)) return "Buscando en el sistema…";
    return ev.effect === "read" ? "Consultando el sistema…" : "Trabajando en el sistema…";
  }

  // A count is given only when the output has an obvious list of results; guessing one out of
  // an arbitrary page dump would put a wrong number in front of the tester.
  const RESULT_KEYS = ["results", "resultados", "items", "rows", "data", "nombres_vs_usuario"];
  const NAME_KEYS = ["nombre", "name", "title", "titulo"];
  function doneLine(a, parsed) {
    if (a.effect === "write") return "Listo";
    const list = Array.isArray(parsed) ? parsed : parsed && RESULT_KEYS.map((k) => parsed[k]).find(Array.isArray);
    if (!list) return "Listo";
    if (!list.length) return "No encontró resultados";
    const names = list.map((r) => (r && typeof r === "object" ? NAME_KEYS.map((k) => r[k]).find((v) => typeof v === "string" && v) : undefined)).filter(Boolean);
    const shown = names.length === list.length ? `: ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` y ${names.length - 2} más` : ""}` : "";
    return `Encontró ${list.length} ${list.length === 1 ? "resultado" : "resultados"}${shown}`;
  }

  // The state is on the node as colour and shape; the hidden label says it to a screen reader.
  function setStep(a, state, line) {
    a.state = state;
    a.box.dataset.s = state;
    a.sr.textContent = ` (${STATE_LABEL[state]})`;
    if (line !== undefined) a.live.textContent = line;
  }

  const detailBlock = (label, aside) => {
    const block = el("div");
    const k = el("div", "d-k", label);
    if (aside) k.append(el("b", "", aside));
    block.append(k);
    return block;
  };

  let actSeq = 0;
  function addAct(ev) {
    const box = el("li", "s");
    const h = el("button", "s-h");
    h.type = "button";
    h.setAttribute("aria-expanded", "false");
    h.innerHTML = `<span class="dot">${SVG.check}${SVG.cross}<i></i></span><span class="st"><b></b><span class="s-live"></span><em></em></span>${SVG.chev}`;
    const title = stepTitle(ev);
    const sr = el("span", "sr");
    h.querySelector("b").append(title, sr);
    h.title = "Ver el detalle técnico de esta llamada";

    // The testing view of the same call: the tool as the catalog names it, and what was sent.
    const d = el("div", "sd");
    d.id = `step-detail-${++actSeq}`;
    d.hidden = true;
    h.setAttribute("aria-controls", d.id);
    const id = detailBlock("Tool");
    const row = el("div", "d-row");
    row.append(el("span", `pill${ev.effect === "write" ? " is-w" : ""}`, EFFECT_LABEL[ev.effect] || "sin anotación"), el("code", "", ev.name));
    id.append(row);
    if (ev.title) id.append(el("div", "d-row", ev.title));
    const args = detailBlock("Argumentos enviados a la tool");
    args.append(el("pre", "pre", JSON.stringify(ev.args, null, 2)));
    d.append(id, args);
    h.onclick = () => {
      const open = h.getAttribute("aria-expanded") !== "true";
      h.setAttribute("aria-expanded", String(open));
      d.hidden = !open;
    };

    box.append(h, d);
    const a = { name: ev.name, effect: ev.effect, title, box, sr, live: h.querySelector(".s-live"), ms: h.querySelector("em"), d };
    setStep(a, "run", startLine(ev));
    $("tl-empty").hidden = true;
    follow(tlScroll, () => $("steps").append(box));
    acts.set(ev.id, a);
  }

  // The connector reports the HTTP requests it replayed against the portal. When that list is
  // there it is shown as route + status; any other output shape skips it.
  function stepsBlock(parsed) {
    const steps = parsed && Array.isArray(parsed.steps) ? parsed.steps.filter((s) => s && typeof s.step === "string") : [];
    if (!steps.length) return null;
    const block = detailBlock("En el sistema de la tienda");
    for (const s of steps) {
      const [method, ...rest] = s.step.split(" ");
      let route = rest.join(" ");
      try {
        const u = new URL(s.url);
        route = u.pathname + u.search;
      } catch {
        /* no usable url: the step text already names the route */
      }
      const r = el("div", "d-row");
      const failed = typeof s.status === "number" && s.status >= 400;
      r.append(el("span", `pill${method === "GET" ? "" : " is-w"}`, method), el("code", "", route), el("span", `pill${failed ? " is-bad" : ""}`, s.status === undefined ? "" : String(s.status)));
      block.append(r);
    }
    return block;
  }

  // Steps still held for this tool stop waiting: the orange pulse must mean "the call is
  // stopped on your answer" and nothing else.
  function settleHeld(name, state, line) {
    for (const a of acts.values()) if (a.state === "wait" && a.name === name) setStep(a, state, line);
  }

  // When the call is over nothing is running and nobody is being waited for any more.
  function settleSteps() {
    for (const a of acts.values()) {
      if (a.state === "wait") setStep(a, "skip", "No se confirmó, así que no se guardó nada");
      else if (a.state === "run") setStep(a, "skip", "La llamada terminó antes de recibir la respuesta");
    }
  }

  let awaitingProof = null;
  function addResult(ev) {
    const a = acts.get(ev.id);
    if (!a) return;
    // A write the gate held back did not run: it is neither "ok" nor an error, and it has no
    // latency, so it gets its own orange node instead of looking like a finished call.
    const held = ev.status === "needs_confirmation";
    const parsed = tryJson(ev.output);
    const took = fmtMs(ev.latencyMs);

    const out = detailBlock(held ? "Respuesta del control de confirmación; la tool no se ejecutó" : "Respuesta que recibió el agente", `${fmtBytes(ev.bytes)}${held ? "" : ` · ${took}`}`);
    const exact = el("pre", "pre", ev.output);
    if (parsed === undefined) {
      out.append(exact);
    } else {
      // The agent got one line of JSON. It is formatted for reading, with the literal string a
      // click away, because spacing and escapes are part of what the model saw.
      const pretty = el("pre", "pre", JSON.stringify(parsed, null, 2));
      const toggle = el("button", "link", "Ver texto exacto");
      toggle.type = "button";
      exact.hidden = true;
      toggle.onclick = () => {
        exact.hidden = !exact.hidden;
        pretty.hidden = !exact.hidden;
        toggle.textContent = exact.hidden ? "Ver texto exacto" : "Ver con formato";
      };
      out.append(pretty, exact, toggle);
    }
    const steps = held ? null : stepsBlock(parsed);
    const wrote = ev.status === "confirmed" || a.effect === "write";

    follow(tlScroll, () => {
      if (held) {
        // A second request for the same tool replaces the first: the user corrected something.
        settleHeld(a.name, "skip", "Se reemplazó por una nueva solicitud; no se guardó");
        setStep(a, "wait", "Esperando tu confirmación, no se guardó nada todavía");
        a.live.title = "No se guardó nada: el agente tiene que leerte los datos y esperar tu sí";
      } else {
        // The write ran, so the step that was held for it did its job, whatever the outcome.
        if (wrote) settleHeld(a.name, "done", "Esperó tu confirmación antes de guardar");
        a.ms.textContent = took;
        if (!ev.ok) setStep(a, "fail", "No pudo completarlo");
        else if (wrote) setStep(a, "saved", ev.status === "confirmed" ? "Confirmado por ti" : "Listo");
        else setStep(a, "done", doneLine(a, parsed));
      }
      if (steps) a.d.append(steps);
      a.d.append(out);
    });

    // The portal snapshot that follows this result is what proves (or disproves) the write.
    if (!held && ev.ok && wrote) awaitingProof = a;
  }

  // ---------- proof of a write, from the portal's own records ----------
  const blank = (v) => v === "" || v === undefined || v === null;
  const shownValue = (v) => (blank(v) ? "sin dato" : String(v));
  const rowLabel = (table, row) => `${table === "pedidos" ? "Pedido" : "Cliente"} ${row.id}`;

  // Each change is one row of the proof card: what it is on the left, what it says on the right.
  function portalChanges(before, now) {
    const changes = [];
    for (const table of Object.keys(now)) {
      for (const [id, row] of now[table]) {
        const old = before[table].get(id);
        if (!old) {
          const value = table === "pedidos" ? `${shownValue(row.cantidad)} ${shownValue(row.producto)}, ${shownValue(row.cliente)}` : `${shownValue(row.nombre)}, nuevo`;
          changes.push({ label: rowLabel(table, row), value, sub: `${table} · fila nueva` });
        } else if (JSON.stringify(old) !== JSON.stringify(row)) {
          const diffs = Object.keys(row).filter((k) => JSON.stringify(old[k]) !== JSON.stringify(row[k])).map((k) => `${k}: ${shownValue(old[k])} → ${shownValue(row[k])}`);
          changes.push({ label: rowLabel(table, row), value: diffs.join(", "), sub: `${table} · fila modificada` });
        }
      }
      for (const [id, row] of before[table]) if (!now[table].has(id)) changes.push({ label: rowLabel(table, row), value: "eliminado", sub: `${table} · fila eliminada` });
    }
    return changes;
  }

  // One card per verdict, at the bottom of the panel: every verified change of this call lands
  // in the green one, every write the portal does not show in the red one.
  const proofCards = {};
  function proofCard(ok) {
    const key = ok ? "ok" : "bad";
    if (!proofCards[key]) {
      const card = el("div", `proof${ok ? "" : " is-bad"}`);
      const h = el("b");
      h.innerHTML = ok ? SVG.check : SVG.cross;
      h.append(ok ? "Está en el sistema" : "No está en el sistema");
      const foot = el("small", "", ok ? "Lo revisamos directo en el portal, sin pasar por el agente." : "El agente recibió un «listo», pero el portal sigue igual. Lo revisamos directo en el portal, sin pasar por el agente.");
      card.append(h, foot);
      $("proofs").append(card);
      proofCards[key] = { card, foot };
    }
    return proofCards[key];
  }

  function addProof(a, changes) {
    const rows = changes.length ? changes : [{ label: a.title, value: "sin cambios", sub: "ninguna fila nueva ni modificada" }];
    const { foot } = proofCard(changes.length > 0);
    for (const c of rows) {
      const r = el("div", "row");
      r.title = c.sub;
      r.append(el("span", "", c.label), el("span", "", c.value));
      foot.before(r);
    }
    // A write that reports success and leaves the portal untouched is exactly the failure this
    // console exists to catch, so its step turns red too instead of keeping a green check.
    if (!changes.length) setStep(a, "fail", "Avisó que guardó, pero el portal no cambió");
  }

  // ---------- portal ----------
  const COLUMNS = {
    pedidos: [["id", "N°", "id"], ["cliente", "Cliente"], ["producto", "Producto"], ["cantidad", "Cantidad", "n"]],
    clientes: [["id", "ID", "id"], ["nombre", "Nombre"], ["rut", "RUT", "n"], ["telefono", "Teléfono", "n"]],
  };
  const seen = {};
  let portal = null;

  function onPortalState(ev) {
    const now = { pedidos: new Map(ev.pedidos.map((r) => [String(r.id), r])), clientes: new Map(ev.clientes.map((r) => [String(r.id), r])) };
    if (awaitingProof && portal) addProof(awaitingProof, portalChanges(portal, now));
    awaitingProof = null;
    portal = now;
    renderTable("pedidos", ev.pedidos);
    renderTable("clientes", ev.clientes);
  }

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
      if (before && before.get(String(row.id)) !== now.get(String(row.id))) {
        tr.className = "changed";
        // Showing the drawer restarts CSS animations; without this an old change would flash
        // again as if it had just happened.
        setTimeout(() => tr.classList.remove("changed"), 3500);
      }
      for (const [key, , cls] of COLUMNS[name]) {
        const td = el("td", cls || "", shownValue(row[key]));
        if (blank(row[key])) td.classList.add("none");
        if (name === "pedidos" && key === "cliente") td.append(el("span", "sub", `id ${row.cliente_id}`));
        tr.append(td);
      }
      table.append(tr);
    }
  }

  // ---------- technical drawer ----------
  const rawLog = $("raw-log");
  let rawTotal = 0;
  function addRaw(ev) {
    const { type, seq, t, ...rest } = ev;
    const line = el("div", `raw-line${type === "error" ? " err" : ""}`);
    line.append(el("span", "t", fmtClock(t - callT0)), el("span", "ty", type), el("span", "p", JSON.stringify(rest)));
    line.onclick = () => line.classList.toggle("open");
    follow(rawLog, () => {
      rawLog.append(line);
      while (rawLog.childElementCount > RAW_LIMIT) rawLog.firstElementChild.remove();
    });
    $("raw-count").textContent = String(++rawTotal);
  }
  $("raw-clear").onclick = () => {
    rawLog.replaceChildren();
    rawTotal = 0;
    $("raw-count").textContent = "";
  };

  // Closed by default so the page is only the call; the events are recorded either way, so
  // opening it mid-call shows everything since the page loaded.
  function setDrawer(open) {
    $("drawer").hidden = !open;
    document.body.classList.toggle("drawer-open", open);
    $("details").setAttribute("aria-expanded", String(open));
    if (open) rawLog.scrollTop = rawLog.scrollHeight;
  }
  $("details").onclick = () => setDrawer($("drawer").hidden);
  $("drawer-close").onclick = () => setDrawer(false);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("drawer").hidden) setDrawer(false);
  });

  function resetCallViews(showGreeting) {
    for (const n of [...log.children]) if (n.id !== "greeting") n.remove();
    $("greeting").hidden = !showGreeting;
    // A call opens with its time, as a message thread does. The stylesheet relies on it being
    // the first line of the call to keep the bubbles at the bottom.
    if (!showGreeting) log.append(el("div", "time", `Hoy ${new Date().toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit", hour12: false })}`));
    $("steps").replaceChildren();
    $("tl-empty").hidden = false;
    $("proofs").replaceChildren();
    for (const key of Object.keys(proofCards)) delete proofCards[key];
    userTurns.clear();
    agentTurns.clear();
    acts.clear();
    latencyByResponse.clear();
    lastAgentTurn = null;
    awaitingProof = null;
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
        if (ev.logFile) $("log-file").textContent = `harness/${ev.logFile}`;
        if (ev.status === "ended" || ev.status === "error") {
          closeMic();
          phase = "idle";
          // A reply cut off by the hang-up never gets its final event; drop its caret all the same.
          for (const t of agentTurns.values()) t.row.classList.remove("is-live");
          settleSteps();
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
        setText(userTurn(ev.itemId), "Transcribiendo…", true);
        break;

      case "user.transcript": {
        const t = userTurn(ev.itemId);
        setText(t, ev.text || "No se entendió ninguna palabra.", !ev.text);
        if (ev.sinceSpeechEndMs !== null) t.row.title = `Lo que oyó el STT, listo ${fmtMs(ev.sinceSpeechEndMs)} después de que dejaste de hablar`;
        break;
      }

      case "agent.transcript": {
        const t = agentTurn(ev.itemId, ev.responseId);
        const cutEmpty = ev.final && !ev.text;
        setText(t, cutEmpty ? "Se cortó antes de decir nada." : ev.text, cutEmpty);
        if (ev.final) t.row.classList.remove("is-live");
        if (ev.interrupted) markInterrupted(t);
        break;
      }

      case "latency":
        latencyByResponse.set(ev.responseId, ev.ms);
        for (const t of agentTurns.values()) if (t.responseId === ev.responseId) applyLatency(t);
        break;

      case "tool.call":
        addAct(ev);
        break;

      case "tool.result":
        addResult(ev);
        break;

      case "portal.state":
        onPortalState(ev);
        clearError("portal");
        break;

      case "error":
        // Without a snapshot there is nothing to prove the pending write with; a later one
        // would credit it with changes it may not have made.
        if (ev.source === "portal") awaitingProof = null;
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
        settleSteps();
      }
      // Shown once per outage; the retry below keeps going quietly until the relay is back.
      if (wasUp || bannerKey === null) showError("relay-down", "No hay conexión con el relay local. Comprueba que «npm run live» sigue corriendo; la página se reconecta sola.");
      render();
      setTimeout(connect, 2000);
    };
  }

  const send = (msg) => ws && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

  async function toggleCall() {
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
    resetCallViews(false);
    send({ type: "start" });
  }
  $("call").onclick = toggleCall;

  $("reset").onclick = () => {
    send({ type: "reset" });
    // Between calls "Reiniciar portal" also clears the last conversation and its timeline.
    // During a call only the portal goes back: the transcript is what is being tested.
    if (phase === "idle") {
      resetCallViews(true);
      serverStatus = "idle";
      render();
    }
  };

  setLevel(0);
  render();
  connect();
})();
