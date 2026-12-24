import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { DictateFailure } from "../bridge.ts";
import { META_MODEL, transcribeMeta } from "../meta.ts";

const token = "fake-meta-test-token";
const key = new TextEncoder().encode(token);
const clip = Uint8Array.of(0xff, 0xff, 0x34, 0x12);
const signal = new AbortController().signal;
const endpoint = "wss://api.meta.ai/v1/asr/realtime";
const frameBytes = 3840;

class Socket extends EventTarget {
  url = endpoint;
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  closes = 0;
  sendError = false;

  send(payload: string | Uint8Array) {
    if (this.sendError) throw new Error(token);
    this.sent.push(typeof payload === "string" ? payload : new Uint8Array(payload));
  }
  close() { this.closes++; }
  open() { this.dispatchEvent(new Event("open")); }
  raw(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
  message(data: object) { this.raw(JSON.stringify(data)); }
  ack() { this.message({ sessionId: "fixture-session-1" }); }
  peerClose(code: number) { this.dispatchEvent(Object.assign(new Event("close"), { code, reason: token })); }
  peerError() { this.dispatchEvent(Object.assign(new Event("error"), { message: token, error: new Error(token) })); }
}

function failure(code: DictateFailure["code"]) {
  return (error: unknown) => {
    assert.ok(error instanceof DictateFailure);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("uses the documented Meta handshake, ordered and paced binary PCM, endStream, and only a later final", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = new Socket();
  const audio = Uint8Array.from({ length: frameBytes * 2 + clip.length }, (_, i) => i % 251);
  const result = transcribeMeta(key, audio, signal, (...args) => {
    assert.deepEqual(args, [endpoint]); // No credentials in the URL or upgrade arguments.
    return socket;
  });
  assert.deepEqual(socket.sent, []);
  socket.open();
  assert.equal(typeof socket.sent[0], "string");
  assert.deepEqual(JSON.parse(socket.sent[0] as string), {
    authorization: { accessToken: `Bearer ${token}` },
    audioEncoding: "PCM_24KHZ",
    model: "muse-voice-transcribe-1.0",
    mode: "PUSH_TO_TALK",
    partialMode: "CUMULATIVE",
    emitAudioProgress: false,
  });
  assert.equal(META_MODEL, "muse-voice-transcribe-1.0");
  t.mock.timers.tick(80);
  assert.equal(socket.sent.length, 1); // Wait for the exact acknowledgement before audio.
  socket.ack();
  assert.deepEqual(socket.sent[1], audio.subarray(0, frameBytes));
  socket.message({ type: "transcript", final: true, text: "early final, ignore" });
  socket.message({ type: "endpointing" });
  t.mock.timers.tick(79);
  assert.equal(socket.sent.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(socket.sent[2], audio.subarray(frameBytes, frameBytes * 2));
  t.mock.timers.tick(80);
  assert.deepEqual(socket.sent[3], audio.subarray(frameBytes * 2));
  assert.equal(socket.sent.length, 4);
  t.mock.timers.tick(1);
  assert.deepEqual(JSON.parse(socket.sent[4] as string), { type: "endStream" });
  socket.message({ type: "transcript", final: false, text: "another hypothesis" });
  assert.equal(socket.closes, 0);
  socket.message({ type: "transcript", final: true, transcript: { text: "Déjà vu 🎙" } });
  assert.equal(await result, "Déjà vu 🎙");
  assert.equal(socket.closes, 1);
  socket.peerError();
  t.mock.timers.tick(45_000);
  assert.equal(socket.closes, 1);
  assert.equal(socket.sent.length, 5);
});

test("drains local backpressure without bursting frames or skipping bytes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = new Socket();
  const audio = new Uint8Array(frameBytes * 2);
  const result = transcribeMeta(key, audio, signal, () => socket);
  socket.open();
  socket.bufferedAmount = frameBytes;
  socket.ack();
  t.mock.timers.tick(240);
  assert.equal(socket.sent.length, 1);
  socket.bufferedAmount = 0;
  t.mock.timers.tick(80);
  assert.equal(socket.sent.length, 2);
  t.mock.timers.tick(79);
  assert.equal(socket.sent.length, 2);
  t.mock.timers.tick(1);
  assert.equal(socket.sent.length, 3);
  socket.bufferedAmount = frameBytes;
  t.mock.timers.tick(80);
  assert.equal(socket.sent.length, 3);
  socket.bufferedAmount = 0;
  t.mock.timers.tick(80);
  assert.deepEqual(JSON.parse(socket.sent[3] as string), { type: "endStream" });
  socket.message({ type: "transcript", final: true, text: "" });
  assert.equal(await result, "");
});

test("invalid inputs and pre-abort never connect", async () => {
  let connected = 0;
  const connect = () => { connected++; return new Socket(); };
  for (const size of [0, 2, 5, 24_000 * 2 * 60 + 2]) {
    await assert.rejects(transcribeMeta(key, new Uint8Array(size), signal, connect), failure("failed"));
  }
  for (const invalid of [new Uint8Array(), new Uint8Array(4097).fill(65), Uint8Array.of(32), Uint8Array.of(255)]) {
    await assert.rejects(transcribeMeta(invalid, clip, signal, connect), failure("unavailable"));
  }
  await assert.rejects(transcribeMeta(key, clip, AbortSignal.abort(token), connect), failure("timeout"));
  assert.equal(connected, 0);
});

test("never sends credentials to a socket reporting any other URL", async () => {
  const socket = new Socket();
  socket.url = "wss://other.example/v1/asr/realtime";
  const result = transcribeMeta(key, clip, signal, () => socket);
  socket.open();
  await assert.rejects(result, failure("unavailable"));
  assert.deepEqual(socket.sent, []);
  assert.equal(socket.closes, 1);
});

test("rejects wrong or over-limit acknowledgements without sending audio", async () => {
  for (const data of [{ sessionId: "" }, { sessionId: 1 }, { sessionId: "é".repeat(65) }, { sessionId: "id", extra: true }]) {
    const socket = new Socket();
    const result = transcribeMeta(key, clip, signal, () => socket);
    socket.open();
    socket.message(data);
    await assert.rejects(result, failure("failed"));
    assert.equal(socket.sent.length, 1);
    assert.equal(socket.closes, 1);
  }
});

test("caps events, rejects invalid JSON and non-text messages, and bounds final transcript text", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const raw of [new Uint8Array([255]), token, "[]", " ".repeat(64 * 1024 + 1),
    JSON.stringify({ type: "endpoint", payload: "界".repeat(22_000) }),
    ...[
      { type: "transcript", text: "missing flag" },
      { type: "transcript", final: "true", text: "not a boolean" },
      { type: "transcript", final: true, text: false },
      { type: "transcript", final: true, text: "a".repeat(16 * 1024 + 1) },
      { type: "transcript", final: true, text: "界".repeat(12 * 1024) },
    ].map((data) => JSON.stringify(data)),
  ]) {
    const socket = new Socket();
    const result = transcribeMeta(key, clip, signal, () => socket);
    socket.open();
    socket.ack();
    t.mock.timers.tick(1);
    socket.raw(raw);
    await assert.rejects(result, failure("failed"));
    assert.equal(socket.closes, 1);
  }
  const socket = new Socket();
  const result = transcribeMeta(key, clip, signal, () => socket);
  socket.open();
  socket.ack();
  for (let i = 0; i < 4096; i++) socket.raw('{"type":"endpoint"}');
  await assert.rejects(result, failure("failed"));
  assert.equal(socket.closes, 1);
});

test("redacts provider errors, close reasons, and exceptions thrown by the transport", async () => {
  const connect = () => { throw new Error(token); };
  await assert.rejects(transcribeMeta(key, clip, signal, connect), failure("unavailable"));
  const cases: [DictateFailure["code"], (socket: Socket) => void][] = [
    ["busy", (socket) => socket.message({ type: "error", error: { code: "RATE_LIMIT", message: token } })],
    ["failed", (socket) => socket.message({ type: "error", code: "auth", message: token })],
    ["failed", (socket) => socket.peerClose(1000)],
    ["failed", (socket) => socket.peerClose(1008)],
    ["unavailable", (socket) => socket.peerClose(1011)],
    ["busy", (socket) => socket.peerClose(1013)],
    ["unavailable", (socket) => socket.peerError()],
    ["unavailable", (socket) => { socket.sendError = true; socket.ack(); }],
  ];
  for (const [code, trigger] of cases) {
    const socket = new Socket();
    const result = transcribeMeta(key, clip, signal, () => socket);
    socket.open();
    trigger(socket);
    await assert.rejects(result, failure(code));
    assert.equal(socket.closes, 1);
  }
});

test("bounds upgrade, acknowledgement, audio backpressure and final-result waits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const phase of ["open", "ack", "audio", "final"] as const) {
    const socket = new Socket();
    const result = transcribeMeta(key, clip, signal, () => socket);
    let timeout = 10_000;
    if (phase !== "open") socket.open();
    if (phase === "audio") {
      socket.bufferedAmount = frameBytes;
      socket.ack();
      timeout = 10_001;
    }
    if (phase === "final") {
      socket.ack();
      t.mock.timers.tick(1);
      socket.message({ type: "transcript", final: false, text: "not final" });
      timeout = 45_000;
    }
    t.mock.timers.tick(timeout - 1);
    assert.equal(socket.closes, 0, phase);
    t.mock.timers.tick(1);
    await assert.rejects(result, failure("timeout"));
    assert.equal(socket.closes, 1, phase);
  }
});

test("abort closes the socket, stops queued frames and ignores late events", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = new Socket();
  const controller = new AbortController();
  const result = transcribeMeta(key, new Uint8Array(frameBytes * 2), controller.signal, () => socket);
  socket.open();
  socket.ack();
  assert.equal(socket.sent.length, 2);
  controller.abort(new Error(token));
  t.mock.timers.tick(120_000);
  socket.open();
  socket.message({ type: "transcript", final: true, text: "late" });
  await assert.rejects(result, failure("timeout"));
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.closes, 1);
  for (const event of ["open", "message", "error", "close"]) assert.equal(getEventListeners(socket, event).length, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
