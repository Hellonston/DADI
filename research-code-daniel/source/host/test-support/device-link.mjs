import { WebSocket } from "ws";
import { LinkSession } from "../../protocol/src/session.mjs";
import { createRequest } from "../../protocol/src/envelope.mjs";
import { encodeB64u } from "../../protocol/src/b64u.mjs";
import { aesGcmSeal } from "../../protocol/src/crypto.mjs";
import { ulid } from "../../protocol/src/ulid.mjs";

export class DeviceLink {
  constructor({ relayUrl, deviceId, deviceToken, hostId, hostPublicKey, keys, onEvent = () => {} }) {
    this.relayUrl = relayUrl;
    this.deviceId = deviceId;
    this.deviceToken = deviceToken;
    this.hostId = hostId;
    this.hostPublicKey = hostPublicKey;
    this.keys = keys;
    this.onEvent = onEvent;
    this.ws = null;
    this.session = null;
    this.pending = new Map();
    this.events = [];
    this.streams = [];
    this.readyPromise = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.closePromise = new Promise((resolve) => { this.resolveClose = resolve; });
  }

  async connect() {
    const url = new URL("/v1/connect/device", this.relayUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.deviceToken}` } });
    this.session = new LinkSession({
      role: "device",
      localId: this.deviceId,
      peerId: this.hostId,
      staticPrivateKey: this.keys.privateKey,
      peerStaticPublicKey: this.hostPublicKey,
      sendHandshake: (message) => this.sendOuter({ t: "hs", data: message }),
      sendFrame: (frame) => this.sendOuter({ t: "frame", data: encodeB64u(frame) }),
      onMessage: (message) => this.onMessage(message),
    });
    this.ws.on("message", (data) => { void this.onOuterMessage(JSON.parse(data.toString("utf8"))).catch(this.rejectReady); });
    this.ws.on("close", (code) => this.resolveClose(code));
    await new Promise((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
    await this.session.start();
    return this.readyPromise;
  }

  async call(method, params) {
    await this.readyPromise;
    return this.sendRequest(method, params);
  }

  async sendRequest(method, params) {
    const request = createRequest({ method, params });
    const pending = new Promise((resolve, reject) => this.pending.set(request.id, { resolve, reject }));
    await this.session.send(request);
    return pending;
  }

  async sendForbiddenRequest(method, params) {
    const request = { v: 1, id: ulid(), type: "request", method, params };
    const pending = new Promise((resolve, reject) => this.pending.set(request.id, { resolve, reject }));
    const frame = aesGcmSeal({
      key: this.session.keys.d2hKey,
      sessionId: this.session.keys.sessionId,
      counter: this.session.sendCounter,
      plaintext: JSON.stringify(request),
    });
    this.session.sendCounter += 1n;
    await this.sendOuter({ t: "frame", data: encodeB64u(frame) });
    return pending;
  }

  sendOuter(frame) {
    return new Promise((resolve, reject) => this.ws.send(JSON.stringify(frame), (error) => error ? reject(error) : resolve()));
  }

  async onOuterMessage(frame) {
    if (frame.t === "hs") {
      await this.session.handleHandshake(frame.data);
      if (!this.initialHello) {
        this.initialHello = true;
        void this.sendRequest("host.hello", {
          client: { app: "host-e2e", version: "1.0.0", platform: "test" },
          protocol: 1,
          capabilities: ["link.events.v1", "link.streams.v1"],
        }).then(this.resolveReady, this.rejectReady);
      }
    } else if (frame.t === "frame") {
      await this.session.receive(frame.data);
    } else if (frame.t === "ping") {
      await this.sendOuter({ t: "pong" });
    }
  }

  onMessage(message) {
    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message.result);
        else pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code, data: message.error.data }));
      }
    } else if (message.type === "event") {
      this.events.push(message);
      this.onEvent(message);
    } else if (message.type === "stream") {
      this.streams.push(message);
    }
  }

  async waitForClose() {
    return this.closePromise;
  }

  close() {
    if (this.ws && this.ws.readyState < WebSocket.CLOSING) this.ws.close(1000, "test complete");
  }
}

