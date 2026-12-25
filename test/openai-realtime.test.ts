import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { test } from "node:test";
import { DictateFailure } from "../bridge.ts";
import { openOpenAIRealtime, type OpenAIRealtimeSocketFactory } from "../openai-realtime.ts";
import { MAX_REALTIME_PREVIEW_CHARS } from "../preferences.ts";

const secret = "fake-openai-realtime-key";
const key = new TextEncoder().encode(secret);
const pcm = Uint8Array.of(0xff, 0xff, 0x34, 0x12);
const settings = { language: "", prompt: "" };
const completedType = "conversation.item.input_audio_transcription.completed";
const failedType = "conversation.item.input_audio_transcription.failed";
const committedType = "input_audio_buffer.committed";
const deltaType = "conversation.item.input_audio_transcription.delta";
const commit = { type: "input_audio_buffer.commit" };

class Socket extends EventEmitter {
  sent: Record<string, unknown>[] = [];
  bufferedAmount = 0;
  terminations = 0;
  failSend = false;

  send(data: string) {
    if (this.failSend) throw new Error(secret);
    this.sent.push(JSON.parse(data));
  }
  terminate() { this.terminations++; }
  peer(event: object) { this.emit("message", Buffer.from(JSON.stringify(event)), false); }
  created() { this.peer({ type: "session.created", session: { id: "sess_fixture" } }); }
  updated() { this.peer({ type: "session.updated", session: { id: "sess_fixture" } }); }
  ack(item_id = "item_fixture") { this.peer({ type: committedType, item_id }); }
  delta(delta: string, item_id = "item_fixture") { this.peer({ type: deltaType, item_id, delta }); }
  transcript(transcript: string, item_id = "item_fixture", content_index = 0) {
    this.peer({ type: completedType, item_id, content_index, transcript });
  }
}

function start(
  socket = new Socket(), signal = new AbortController().signal, options = settings,
  dial: OpenAIRealtimeSocketFactory = () => socket,
  onPreview?: (transcript: string) => void,
) {
  return { socket, signal, opening: openOpenAIRealtime(key, signal, options, dial, onPreview) };
}

async function startReady(socket?: Socket, signal?: AbortSignal, onPreview?: (transcript: string) => void) {
  const fixture = start(socket, signal, undefined, undefined, onPreview);
  fixture.socket.created();
  fixture.socket.updated();
  return { ...fixture, turn: await fixture.opening };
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

async function assertPending(promise: Promise<unknown>) {
  const pending = Symbol();
  assert.equal(await Promise.race([promise, Promise.resolve(pending)]), pending);
}

function assertClosed(socket: Socket, signal: AbortSignal) {
  assert.equal(socket.terminations, 1);
  assert.equal(socket.listenerCount("message"), 0);
  assert.equal(socket.listenerCount("close"), 0);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  // ws can emit a late transport error while its connection is being terminated.
  assert.doesNotThrow(() => socket.emit("error", new Error(secret)));
}

test("uses GA transcription-only setup, forwards ordered PCM and one commit, and exposes only the matching final", async () => {
  const socket = new Socket();
  let call: Parameters<OpenAIRealtimeSocketFactory> | undefined;
  const { opening, signal } = start(socket, undefined, { language: "en", prompt: "npm and Roam" }, (...args) => {
    call = args;
    return socket;
  });
  assert.deepEqual(call, ["wss://api.openai.com/v1/realtime?intent=transcription", {
    headers: { Authorization: `Bearer ${secret}` }, followRedirects: false, handshakeTimeout: 10_000, maxPayload: 65_536,
  }]);
  socket.updated(); // An unsolicited update cannot let audio through.
  assert.deepEqual(socket.sent, []);
  await assertPending(opening);
  socket.created();
  assert.deepEqual(socket.sent, [{
    type: "session.update", session: {
      type: "transcription", audio: { input: {
        format: { type: "audio/pcm", rate: 24_000 },
        transcription: { model: "gpt-live-transcribe", languages: ["en"], prompt: "npm and Roam" },
        turn_detection: null,
      } },
    },
  }]);
  await assertPending(opening);
  socket.updated();
  const turn = await opening;
  const frame = Uint8Array.from({ length: 3_840 + 10 }, (_, n) => n % 251);
  turn.append(frame);
  turn.append(pcm);
  socket.transcript("before commit");
  const final = turn.finish();
  assert.equal(turn.finish(), final);
  assert.throws(() => turn.append(pcm), failure("failed"));
  assert.deepEqual(socket.sent.slice(1), [
    ...[frame.subarray(0, 3_840), frame.subarray(3_840), pcm].map((part) => ({
      type: "input_audio_buffer.append", audio: Buffer.from(part).toString("base64"),
    })),
    commit,
  ]);
  socket.ack();
  socket.peer({ type: deltaType, item_id: "item_fixture", content_index: 0, delta: "Do not append this" });
  socket.transcript("wrong item", "another_item");
  socket.transcript("wrong content part", "item_fixture", 1);
  await assertPending(final);
  socket.transcript("Run npm test.");
  assert.equal(await final, "Run npm test.");
  turn.close();
  assertClosed(socket, signal);
  await assertPending(turn.failed);
});

test("coalesces ordered deltas only from the first valid preview item, after setup and PCM", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previews: string[] = [];
  const { socket, opening, signal } = start(undefined, undefined, undefined, undefined, (text) => previews.push(text));
  socket.delta("before session", "too_soon");
  socket.created();
  socket.delta("before update", "too_soon");
  socket.updated();
  const turn = await opening;
  socket.delta("before PCM", "too_soon");
  t.mock.timers.tick(100);
  assert.deepEqual(previews, []);

  turn.append(pcm);
  for (const invalid of [
    { type: completedType, delta: "not a delta event" },
    { item_id: undefined }, { item_id: null }, { item_id: "" }, { item_id: "é".repeat(100) },
    { content_index: 1 }, { content_index: "0" }, { content_index: null },
    { delta: undefined }, { delta: 123 }, { delta: "" },
  ]) {
    socket.peer({ type: deltaType, item_id: "wrong_item", delta: "ignore", ...invalid });
  }
  socket.peer({ type: deltaType, item_id: "item_fixture", content_index: 0, delta: "one" });
  t.mock.timers.tick(99);
  socket.delta(" two");
  socket.delta(" wrong", "other_item");
  assert.deepEqual(previews, []);
  t.mock.timers.tick(1);
  assert.deepEqual(previews, ["one two"]);
  socket.delta(" three");
  t.mock.timers.tick(100);
  assert.deepEqual(previews, ["one two", "one two three"]);

  socket.delta(" pending at finish");
  const final = turn.finish();
  socket.delta(" after finish");
  t.mock.timers.tick(100);
  assert.deepEqual(previews, ["one two", "one two three"]);
  socket.transcript("not committed");
  socket.transcript("Authoritative result", "different_final_item");
  socket.ack("different_final_item");
  assert.equal(await final, "Authoritative result");
  assertClosed(socket, signal);
});

test("bounds preview retention and does not let a failing preview sink break the final", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previews: string[] = [];
  const { turn, socket, signal } = await startReady(undefined, undefined, (text) => {
    previews.push(text);
    throw new Error("preview sink failed");
  });
  turn.append(pcm);
  const prefix = "x".repeat(MAX_REALTIME_PREVIEW_CHARS - 3);
  socket.delta(prefix);
  socket.delta("😀a" + "x".repeat(MAX_REALTIME_PREVIEW_CHARS));
  t.mock.timers.tick(100);
  socket.delta("beyond cap");
  t.mock.timers.tick(100);
  assert.deepEqual(previews, [prefix + "😀a"]);
  const final = turn.finish();
  const complete = "y".repeat(MAX_REALTIME_PREVIEW_CHARS + 1);
  socket.ack();
  socket.transcript(complete);
  assert.equal(await final, complete);
  assertClosed(socket, signal);
});

test("does not send half of a surrogate pair across delta and cap boundaries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previews: string[] = [];
  const { socket, turn, signal } = await startReady(undefined, undefined, (text) => previews.push(text));
  turn.append(pcm);
  socket.delta("a\uD83D");
  t.mock.timers.tick(100);
  assert.deepEqual(previews, ["a"]);
  const padding = "x".repeat(MAX_REALTIME_PREVIEW_CHARS - 4);
  socket.delta("\uDE00" + padding + "😀");
  t.mock.timers.tick(100);
  assert.deepEqual(previews, ["a", "a😀" + padding]);
  turn.close();
  assertClosed(socket, signal);
});

test("drops scheduled previews on close and abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const abort of [false, true]) {
    const previews: string[] = [];
    const controller = new AbortController();
    const { turn, socket, signal } = await startReady(undefined, controller.signal, (text) => previews.push(text));
    turn.append(pcm);
    socket.delta("queued preview");
    if (abort) controller.abort();
    else turn.close();
    t.mock.timers.tick(100);
    assert.deepEqual(previews, []);
    assertClosed(socket, signal);
  }
});

test("correlates completions that arrive before the commit acknowledgement", async () => {
  const { turn, socket, signal } = await startReady();
  const update = socket.sent[0];
  assert.deepEqual(update, { type: "session.update", session: { type: "transcription", audio: { input: {
    format: { type: "audio/pcm", rate: 24_000 }, transcription: { model: "gpt-live-transcribe" }, turn_detection: null,
  } } } });
  turn.append(pcm);
  const final = turn.finish();
  socket.transcript("other", "other");
  socket.peer({ type: completedType, item_id: "item_fixture", transcript: "correct" });
  socket.transcript("another", "another");
  await assertPending(final);
  socket.ack();
  assert.equal(await final, "correct");
  assertClosed(socket, signal);
});

test("tolerates a duplicate commit acknowledgement but fails on a conflicting item ID", async () => {
  const { turn, socket, signal } = await startReady();
  turn.append(pcm);
  const final = turn.finish();
  socket.ack();
  socket.ack();
  await assertPending(turn.failed);
  socket.ack("another_item");
  socket.transcript("too late");
  await assert.rejects(final, failure("failed"));
  assert.ok(failure("failed")(await turn.failed));
  assertClosed(socket, signal);
});

test("cleans up and reports a reordered correlated transcription failure without provider data", async () => {
  const { turn, socket, signal } = await startReady();
  turn.append(pcm);
  const final = turn.finish();
  socket.peer({ type: failedType, item_id: "item_fixture", error: { code: "rate_limit_exceeded", message: secret } });
  await assertPending(turn.failed);
  socket.ack();
  assert.ok(failure("busy")(await turn.failed));
  await assert.rejects(final, failure("busy"));
  assertClosed(socket, signal);
});

test("cleans up on a connection failure before or after setup", async () => {
  const opening = start();
  opening.socket.emit("close", 1006, Buffer.from(secret));
  await assert.rejects(opening.opening, failure("unavailable"));
  assertClosed(opening.socket, opening.signal);

  const active = await startReady();
  active.socket.emit("error", new Error(secret));
  assert.ok(failure("unavailable")(await active.turn.failed));
  await assert.rejects(active.turn.finish(), failure("unavailable"));
  assertClosed(active.socket, active.signal);

  const finishing = await startReady();
  finishing.turn.append(pcm);
  const final = finishing.turn.finish();
  finishing.socket.emit("close", 1000, Buffer.from(secret)); // Not a success without a final.
  assert.ok(failure("failed")(await finishing.turn.failed));
  await assert.rejects(final, failure("failed"));
  assertClosed(finishing.socket, finishing.signal);
});

test("maps setup provider errors and throwing factories or sends to safe errors", async () => {
  const auth = start();
  auth.socket.peer({ type: "error", error: { code: "invalid_api_key", message: secret } });
  await assert.rejects(auth.opening, failure("unavailable"));
  assertClosed(auth.socket, auth.signal);

  const thrown = start(undefined, undefined, undefined, () => { throw new Error(secret); });
  await assert.rejects(thrown.opening, failure("unavailable"));

  const sending = start();
  sending.socket.failSend = true;
  sending.socket.created();
  await assert.rejects(sending.opening, failure("unavailable"));
  assertClosed(sending.socket, sending.signal);
});

test("sanitizes bad keys and settings without dialing", async () => {
  const signal = new AbortController().signal;
  let dials = 0;
  const dial = () => { dials++; return new Socket(); };
  for (const badKey of [new Uint8Array(), Uint8Array.of(10), new Uint8Array(4097).fill(65)]) {
    await assert.rejects(openOpenAIRealtime(badKey, signal, settings, dial), failure("unavailable"));
  }
  for (const options of [{ language: "en-US", prompt: "" }, { language: "", prompt: "x".repeat(501) }, { language: "", prompt: "x\0" }]) {
    await assert.rejects(openOpenAIRealtime(key, signal, options, dial), failure("failed"));
  }
  await assert.rejects(openOpenAIRealtime(key, AbortSignal.abort(secret), settings, dial), failure("timeout"));
  assert.equal(dials, 0);
});

test("explicit close and abort are silent, and abort cleans up incomplete setup", async () => {
  const duringSetup = new AbortController();
  const opening = start(undefined, duringSetup.signal);
  opening.socket.created();
  duringSetup.abort(new Error(secret));
  await assert.rejects(opening.opening, failure("timeout"));
  assertClosed(opening.socket, opening.signal);

  const active = await startReady();
  active.turn.append(pcm);
  active.turn.close();
  active.turn.close();
  await assert.rejects(active.turn.finish(), failure("failed"));
  assert.ok(!active.socket.sent.some((value) => value.type === commit.type));
  await assertPending(active.turn.failed);
  assertClosed(active.socket, active.signal);

  const duringFinal = new AbortController();
  const finishing = await startReady(undefined, duringFinal.signal);
  finishing.turn.append(pcm);
  const final = finishing.turn.finish();
  duringFinal.abort(new Error(secret));
  finishing.socket.ack();
  finishing.socket.transcript("too late");
  await assert.rejects(final, failure("timeout"));
  await assertPending(finishing.turn.failed);
  assertClosed(finishing.socket, finishing.signal);
});

test("bounds open, acknowledgement, audio idle, overall recording and final deadlines", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const open = start();
  t.mock.timers.tick(10_000);
  await assert.rejects(open.opening, failure("timeout"));
  assertClosed(open.socket, open.signal);

  const update = start();
  update.socket.created();
  t.mock.timers.tick(10_000);
  await assert.rejects(update.opening, failure("timeout"));
  assertClosed(update.socket, update.signal);

  const idle = await startReady();
  t.mock.timers.tick(9_000);
  idle.turn.append(pcm);
  t.mock.timers.tick(9_000);
  await assertPending(idle.turn.failed);
  t.mock.timers.tick(1_000);
  assert.ok(failure("timeout")(await idle.turn.failed));
  assertClosed(idle.socket, idle.signal);

  const long = await startReady();
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(9_000);
    long.turn.append(pcm);
  }
  t.mock.timers.tick(3_000);
  assert.ok(failure("timeout")(await long.turn.failed));
  assertClosed(long.socket, long.signal);

  const stopped = await startReady();
  stopped.turn.append(pcm);
  const final = stopped.turn.finish();
  stopped.socket.ack();
  stopped.socket.peer({ type: deltaType, item_id: "item_fixture", content_index: 0, delta: "not final" });
  t.mock.timers.tick(45_000);
  await assert.rejects(final, failure("timeout"));
  assert.ok(failure("timeout")(await stopped.turn.failed));
  assertClosed(stopped.socket, stopped.signal);
});

test("does not commit empty, invalid, or over-limit PCM", async () => {
  const empty = await startReady();
  await assert.rejects(empty.turn.finish(), failure("failed"));
  assert.equal(empty.socket.sent.length, 1);
  assertClosed(empty.socket, empty.signal);

  for (const bytes of [0, 1, 24 * 1024 + 2]) {
    const invalid = await startReady();
    assert.throws(() => invalid.turn.append(new Uint8Array(bytes)), failure("failed"));
    assert.ok(failure("failed")(await invalid.turn.failed));
    assert.equal(invalid.socket.sent.length, 1);
    assertClosed(invalid.socket, invalid.signal);
  }

  const overflow = await startReady();
  const chunk = new Uint8Array(24_000);
  for (let i = 0; i < 120; i++) overflow.turn.append(chunk);
  assert.throws(() => overflow.turn.append(pcm), failure("failed"));
  await assert.rejects(overflow.turn.finish(), failure("failed"));
  assert.ok(!overflow.socket.sent.some((value) => value.type === commit.type));
  assertClosed(overflow.socket, overflow.signal);
});

test("fails the whole turn before queueing above the encoded send buffer cap", async () => {
  const active = await startReady();
  active.socket.bufferedAmount = 128 * 1024 - pcm.length;
  assert.throws(() => active.turn.append(pcm), failure("busy"));
  assert.ok(failure("busy")(await active.turn.failed));
  assert.equal(active.socket.sent.length, 1);
  assertClosed(active.socket, active.signal);

  const finishing = await startReady();
  finishing.turn.append(pcm);
  finishing.socket.bufferedAmount = 128 * 1024;
  await assert.rejects(finishing.turn.finish(), failure("busy"));
  assert.ok(!finishing.socket.sent.some((value) => value.type === commit.type));
  assertClosed(finishing.socket, finishing.signal);
});

test("bounds provider event bytes, count, pre-ack retention, and transcript bytes", async () => {
  const events = [
    (socket: Socket) => socket.emit("message", Buffer.alloc(65_537), false),
    (socket: Socket) => socket.emit("message", Buffer.from('{"type":"event"}'), true),
    (socket: Socket) => socket.emit("message", Buffer.from([0xff]), false),
    (socket: Socket) => { for (let i = 0; i < 4096; i++) socket.peer({ type: deltaType }); },
  ];
  for (const flood of events) {
    const { turn, socket, signal } = await startReady();
    flood(socket);
    assert.ok(failure("failed")(await turn.failed));
    assertClosed(socket, signal);
  }

  const many = await startReady();
  many.turn.append(pcm);
  const final = many.turn.finish();
  for (let i = 0; i < 9; i++) many.socket.transcript("bounded", `item_${i}`);
  await assert.rejects(final, failure("failed"));
  assertClosed(many.socket, many.signal);

  const oversized = await startReady();
  oversized.turn.append(pcm);
  const text = oversized.turn.finish();
  oversized.socket.ack();
  oversized.socket.transcript("€".repeat(12_000));
  await assert.rejects(text, failure("failed"));
  assertClosed(oversized.socket, oversized.signal);
});
