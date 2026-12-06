import test from "node:test";
import assert from "node:assert/strict";
import { decodeB64u, encodeB64u } from "../src/b64u.mjs";
import { ReconnectBackoff, reconnectDelay, RECONNECT_DELAYS, STEADY_RECONNECT_DELAY } from "../src/backoff.mjs";
import { canonical } from "../src/canonical.mjs";
import {
  CAPABILITIES,
  createRequest,
  ENVELOPE_SCHEMA,
  EnvelopeValidationError,
  ERROR_CODES,
  EVENT_TOPICS,
  isMethodAllowed,
  METHODS,
  METHOD_NAMES,
  MOBILE_METHODS,
  MUTATING_METHODS,
  validateEnvelope,
  validateParams,
  validateResult,
} from "../src/envelope.mjs";
import { decodePairingOffer, deriveHostId, encodePairingOffer, PairingError, PAIRING_OFFER_SCHEMA } from "../src/pairing.mjs";
import { validateJsonSchema } from "../src/schema.mjs";
import { validateRecord } from "../src/records.mjs";
import { fixture, TEST_ULID } from "../test-support/fixtures.mjs";

const NOW = 1_800_000_000_000;
const validOffer = () => {
  const hostPublicKey = Buffer.alloc(32, 0x33);
  const hostId = deriveHostId(hostPublicKey);
  const expiresAt = NOW + 600_000;
  const tokenPayload = { typ: "pairing", hostId, nonce: "pairing-test-nonce", iat: NOW, exp: expiresAt };
  return {
    v: 1,
    relayUrl: "https://relay.example.test",
    hostId,
    hostName: "Harness Host",
    hostPublicKey: encodeB64u(hostPublicKey),
    pairingToken: `${encodeB64u(Buffer.from(canonical(tokenPayload), "utf8"))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
    expiresAt,
  };
};

test("pairing links encode canonical JSON and decode query or fragment codes", () => {
  const offer = validOffer();
  const link = encodePairingOffer(offer, { now: NOW });
  const code = new URL(link).searchParams.get("code");
  assert.equal(decodeB64u(code).toString("utf8"), canonical(offer));
  assert.deepEqual(decodePairingOffer(link, { now: NOW }), offer);
  assert.deepEqual(decodePairingOffer(`harness://pair#code=${code}`, { now: NOW }), offer);
  assert.deepEqual(decodePairingOffer(`harness://pair#${code}`, { now: NOW }), offer);
  assert.deepEqual(validateJsonSchema(offer, PAIRING_OFFER_SCHEMA), []);
});

test("pairing validation rejects malformed keys, noncanonical JSON and expiry", () => {
  const offer = validOffer();
  assert.throws(() => encodePairingOffer({ ...offer, expiresAt: NOW }, { now: NOW }), (error) => error.code === "pairing_expired");
  assert.throws(() => encodePairingOffer({ ...offer, hostPublicKey: "bad" }, { now: NOW }), (error) => error.code === "invalid_pairing");
  assert.throws(() => encodePairingOffer({ ...offer, pairingToken: "pair-token" }, { now: NOW }), (error) => error.code === "invalid_pairing");
  const wrongHostToken = {
    ...offer,
    pairingToken: `${encodeB64u(Buffer.from(canonical({ typ: "pairing", hostId: "A".repeat(16), nonce: "nonce", iat: NOW, exp: offer.expiresAt })))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
  };
  assert.throws(() => encodePairingOffer(wrongHostToken, { now: NOW }), (error) => error.code === "invalid_pairing");
  const wrongExpiryPayload = { typ: "pairing", hostId: offer.hostId, nonce: "nonce", iat: NOW, exp: offer.expiresAt - 1 };
  const wrongExpiryToken = {
    ...offer,
    pairingToken: `${encodeB64u(Buffer.from(canonical(wrongExpiryPayload)))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
  };
  assert.throws(() => encodePairingOffer(wrongExpiryToken, { now: NOW }), (error) => error.code === "invalid_pairing");
  const extraFieldPayload = { typ: "pairing", hostId: offer.hostId, nonce: "nonce", iat: NOW, exp: offer.expiresAt, extra: true };
  const extraFieldOffer = {
    ...offer,
    pairingToken: `${encodeB64u(Buffer.from(canonical(extraFieldPayload)))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
  };
  assert.throws(() => encodePairingOffer(extraFieldOffer, { now: NOW }), (error) => error.code === "invalid_pairing");
  const excessiveLifetimePayload = { typ: "pairing", hostId: offer.hostId, nonce: "nonce", iat: NOW - 1, exp: offer.expiresAt };
  const excessiveLifetimeOffer = {
    ...offer,
    pairingToken: `${encodeB64u(Buffer.from(canonical(excessiveLifetimePayload)))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
  };
  assert.throws(() => encodePairingOffer(excessiveLifetimeOffer, { now: NOW }), (error) => error.code === "invalid_pairing");
  const malformedEncodingOffer = {
    ...offer,
    pairingToken: `${encodeB64u(Buffer.from([0xff]))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
  };
  assert.throws(() => encodePairingOffer(malformedEncodingOffer, { now: NOW }), (error) => error.code === "invalid_pairing");
  const invalidKeyOffer = { ...offer, hostPublicKey: `${"A".repeat(42)}B` };
  assert.ok(validateJsonSchema(invalidKeyOffer, PAIRING_OFFER_SCHEMA).length > 0);
  assert.throws(() => encodePairingOffer(invalidKeyOffer, { now: NOW }), (error) => error.code === "invalid_pairing");
  assert.throws(() => encodePairingOffer({ ...offer, hostId: "abcdefghijklmnop" }, { now: NOW }), /hostId does not match/);
  const reordered = Buffer.from(JSON.stringify({ ...offer, v: 1 })).toString("base64url");
  assert.throws(() => decodePairingOffer(reordered, { now: NOW }), (error) => error instanceof PairingError && error.code === "invalid_pairing");
  const expiredTokenPayload = { typ: "pairing", hostId: offer.hostId, nonce: "expired-nonce", iat: NOW - 60_001, exp: NOW - 1 };
  const expiredOffer = {
    ...offer,
    pairingToken: `${encodeB64u(Buffer.from(canonical(expiredTokenPayload)))}.${encodeB64u(Buffer.alloc(32, 0x44))}`,
    expiresAt: NOW - 1,
  };
  const expired = encodeB64u(Buffer.from(canonical(expiredOffer), "utf8"));
  assert.throws(() => decodePairingOffer(expired, { now: NOW }), (error) => error.code === "pairing_expired");
});

test("the method table and schema contracts cover every method and classify mutations", () => {
  assert.equal(METHOD_NAMES.length, 50);
  assert.equal(MOBILE_METHODS.length, 49);
  assert.equal(MUTATING_METHODS.length, 23);
  assert.equal(isMethodAllowed("device.list"), false);
  assert.equal(isMethodAllowed("device.list", "host"), true);
  assert.equal(isMethodAllowed("device.self"), true);
  assert.equal(isMethodAllowed("device.rename"), true);
  assert.equal(isMethodAllowed("snapshot.get"), true);
  assert.equal(isMethodAllowed("toString"), false);
  assert.equal(CAPABILITIES.length, 24);
  assert.ok(CAPABILITIES.includes("session.options.permissions-only.v1"));
  assert.equal(ERROR_CODES.length, 16);
  assert.equal(EVENT_TOPICS.length, 16);

  for (const method of METHOD_NAMES) {
    const params = fixture(METHODS[method].params);
    const result = fixture(METHODS[method].result);
    assert.deepEqual(validateJsonSchema(params, METHODS[method].params), [], `${method} params schema`);
    assert.deepEqual(validateJsonSchema(result, METHODS[method].result), [], `${method} result schema`);
    assert.doesNotThrow(() => validateParams(method, params), `${method} params validation`);
    assert.doesNotThrow(() => validateResult(method, result), `${method} result validation`);

    const request = { v: 1, id: TEST_ULID, type: "request", method, params };
    if (METHODS[method].mutating) request.idem = TEST_ULID;
    assert.deepEqual(validateJsonSchema(request, ENVELOPE_SCHEMA), [], `${method} envelope schema`);
    if (METHODS[method].mobile) assert.equal(validateEnvelope(request), request);
    else assert.equal(validateEnvelope(request, { clientKind: "host" }), request);
  }
  assert.doesNotThrow(() => validateParams("project.create", { name: "Repo", source: { kind: "clone", url: "git@github.com:owner/repo.git" } }));
  assert.doesNotThrow(() => validateParams("session.send", {
    sessionId: "session-1",
    text: "make a cut",
    revision: 1,
    attachments: ["asset-1"],
    options: { model: "model-1", reasoning: "medium", access: "safe" },
  }));
  assert.throws(() => validateParams("timeline.captionEdit", { timelineId: "timeline-1", revision: 1, captionId: "caption-1" }), /invalid/);
  assert.doesNotThrow(() => validateParams("timeline.captionEdit", { timelineId: "timeline-1", revision: 1, captionId: "caption-1", text: "updated" }));
  assert.doesNotThrow(() => validateResult("snapshot.get", {
    epoch: "11111111-1111-4111-8111-111111111111",
    seq: 0,
    projects: [],
    sessions: [],
    workers: [],
    runs: [],
    approvals: [],
    missions: [],
    usage: { quota: "host-specific" },
  }));
  assert.deepEqual(validateRecord("project", { id: "project-1", name: "Studio", mode: "creative", updatedAt: NOW }), []);
  assert.ok(validateRecord("project", { id: "project-1" }).length > 0);
});

test("envelopes reject missing idempotency and block host-only methods for mobile", () => {
  const missingIdem = { v: 1, id: TEST_ULID, type: "request", method: "session.cancel", params: { sessionId: "session-1" } };
  assert.throws(() => validateEnvelope(missingIdem), (error) => error instanceof EnvelopeValidationError && error.code === "invalid_params");
  assert.throws(() => validateEnvelope({ v: 1, id: TEST_ULID, type: "request", method: "device.list", params: {} }), (error) => {
    assert.equal(error.code, "forbidden_method");
    return true;
  });
  assert.throws(() => validateEnvelope({ v: 1, id: TEST_ULID, type: "request", method: "unknown.method", params: {} }), (error) => error.code === "invalid_params");
  assert.throws(() => validateEnvelope({ v: 1, id: TEST_ULID, type: "request", method: "toString", params: {} }), (error) => error.code === "invalid_params");

  const request = createRequest({ method: "session.cancel", params: { sessionId: "session-1" } });
  assert.match(request.idem, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  assert.doesNotThrow(() => validateEnvelope(request));
});

test("response, event and stream envelopes validate while clients can ignore new topics", () => {
  const response = { v: 1, id: TEST_ULID, type: "response", ok: false, error: { code: "stale_revision", message: "refresh" } };
  assert.equal(validateEnvelope(response), response);
  for (const code of ["options_locked", "permissions_locked", "app_not_running", "session_unavailable"]) {
    assert.equal(validateEnvelope({ ...response, error: { code, message: "Harness could not complete this request." } }).error.code, code);
  }
  const event = {
    v: 1,
    type: "event",
    epoch: "11111111-1111-4111-8111-111111111111",
    seq: 1,
    topic: "project.changed",
    at: NOW,
    data: { id: "project-1", name: "Studio", mode: "creative", updatedAt: NOW, newField: true },
  };
  assert.equal(validateEnvelope(event), event);
  assert.equal(validateEnvelope({ ...event, topic: "future.topic" }).topic, "future.topic");
  assert.equal(validateEnvelope({ ...event, topic: "__proto__" }).topic, "__proto__");
  assert.equal(validateEnvelope({ v: 1, type: "stream", streamId: "stream-1", offset: 0, data: "x", eof: false, truncated: true }).type, "stream");
  assert.throws(() => validateEnvelope({ ...event, data: { id: "broken" } }), /invalid/);
});

test("backoff applies full jitter and the host-offline override", () => {
  assert.deepEqual(RECONNECT_DELAYS, [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000]);
  assert.equal(reconnectDelay({ attempt: 1, random: () => 0 }), 0);
  assert.equal(reconnectDelay({ attempt: 4, random: () => 0.5 }), 2_000);
  assert.equal(reconnectDelay({ attempt: 9, random: () => 0.2 }), STEADY_RECONNECT_DELAY);
  assert.equal(reconnectDelay({ attempt: 1, closeCode: 4404, random: () => 0 }), 5_000);
  assert.equal(reconnectDelay({ attempt: 1, closeCode: 4404, random: () => 0.99999 }), 15_000);
  assert.throws(() => reconnectDelay({ attempt: 0 }), /positive integer/);
  const backoff = new ReconnectBackoff({ random: () => 0.5 });
  assert.equal(backoff.next(), 250);
  assert.equal(backoff.next(), 500);
  backoff.reset();
  assert.equal(backoff.next(), 250);
});
