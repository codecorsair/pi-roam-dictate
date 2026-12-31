import assert from "node:assert/strict";
import { test } from "node:test";
import { capture, pcm16 } from "../capture.ts";
import { MAX_REALTIME_PREVIEW_CHARS } from "../preferences.ts";
import { realtimeSocket, realtimeSocketURL } from "../realtime-browser.ts";
import { resampler } from "../resampler.ts";
import { BROWSER_RATE, REALTIME_FRAME_BYTES, REALTIME_SOCKET } from "../shared.ts";

const origin = "https://roam.test";

test("uses only the same-origin, expected socket route for a ticket", () => {
  const valid = `${REALTIME_SOCKET}?ticket=opaque`;
  assert.equal(realtimeSocketURL(valid, origin).href, `wss://roam.test${valid}`);
  assert.equal(realtimeSocketURL(valid, "http://localhost:3141").href, `ws://localhost:3141${valid}`);
  for (const invalid of [`https://other.test${valid}`, `http://roam.test${valid}`, `/other?ticket=opaque`,
    `https://user@roam.test${valid}`, `${valid}#fragment`, null]) {
    assert.throws(() => realtimeSocketURL(invalid, origin), { message: "Couldn’t connect to realtime dictation. Try again." });
  }
});

type ClientSocket = Parameters<typeof realtimeSocket>[0];
function fakeSocket() {
  const frames: (ArrayBuffer | string)[] = [];
  const socket: ClientSocket = {
    onmessage: null, onclose: null, onerror: null,
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    close() { Object.assign(socket, { readyState: WebSocket.CLOSED }); },
    send(data) { frames.push(data as ArrayBuffer | string); },
  };
  const reply = (data: object) => socket.onmessage?.call(socket as WebSocket, new MessageEvent("message", { data: JSON.stringify(data) }));
  return { socket, frames, reply };
}

test("gates PCM on relay ready, frames and flushes it in order, sends one exact Stop and accepts one final", async () => {
  const { socket, frames, reply } = fakeSocket();
  const abort = new AbortController();
  const { ready, turn } = realtimeSocket(socket, abort.signal, assert.fail);
  turn.send(new ArrayBuffer(4));
  assert.equal(frames.length, 0);
  reply({ type: "ready" });
  await ready;
  const pcm = new Uint8Array(REALTIME_FRAME_BYTES * 2 + 18);
  pcm.forEach((_, i) => { pcm[i] = i % 251; });
  turn.send(pcm.buffer);
  const tail = new Uint8Array([1, 2, 3, 4]);
  turn.send(tail.buffer);
  const final = turn.finish();
  turn.send(new ArrayBuffer(4));
  await assert.rejects(turn.finish());
  assert.deepEqual(frames.map((f) => typeof f === "string" ? f : f.byteLength), [
    REALTIME_FRAME_BYTES, REALTIME_FRAME_BYTES, 18, 4, '{"type":"stop"}',
  ]);
  assert.deepEqual(Buffer.concat(frames.slice(0, 4).map((f) => Buffer.from(f as ArrayBuffer))), Buffer.concat([pcm, tail]));
  reply({ type: "final", transcript: "one final" });
  reply({ type: "final", transcript: "stale reply" });
  assert.equal(await final, "one final");
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test("accepts bounded preview snapshots only while recording, without settling the final", async () => {
  const { socket, frames, reply } = fakeSocket();
  const snapshots: string[] = [];
  const { ready, turn } = realtimeSocket(socket, new AbortController().signal, assert.fail, (text) => snapshots.push(text));
  reply({ type: "preview", transcript: "before ready" });
  assert.deepEqual(snapshots, []);
  reply({ type: "ready" });
  await ready;
  turn.send(new ArrayBuffer(4));
  const largest = "x".repeat(MAX_REALTIME_PREVIEW_CHARS);
  reply({ type: "preview", transcript: "initial words" });
  reply({ type: "preview", transcript: "revised words" });
  reply({ type: "preview", transcript: largest });
  reply({ type: "preview", transcript: `${largest}x` });
  reply({ type: "preview", transcript: 42 });
  reply({ type: "preview" });
  assert.deepEqual(snapshots, ["initial words", "revised words", largest]);

  const final = turn.finish();
  let settled = false;
  void final.then(() => { settled = true; }, () => { settled = true; });
  reply({ type: "preview", transcript: "in flight before Stop" });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.deepEqual(snapshots, ["initial words", "revised words", largest]);
  assert.deepEqual(frames, [new ArrayBuffer(4), '{"type":"stop"}']);
  reply({ type: "final", transcript: "authoritative words" });
  reply({ type: "preview", transcript: "after final" });
  assert.equal(await final, "authoritative words");
  assert.equal(snapshots.length, 3);
});

test("cancel during setup, recording, or final wait closes the socket and suppresses late frames and finals", async () => {
  for (const phase of ["setup", "recording", "working"]) {
    const { socket, frames, reply } = fakeSocket();
    const abort = new AbortController();
    const { ready, turn } = realtimeSocket(socket, abort.signal, assert.fail, assert.fail);
    let final: Promise<string> | undefined;
    if (phase !== "setup") {
      reply({ type: "ready" });
      await ready;
      turn.send(new ArrayBuffer(4));
      if (phase === "working") final = turn.finish();
    }
    const beforeCancel = frames.length;
    const oldMessage = socket.onmessage;
    abort.abort();
    // Exercise an already retained handler as well as delivery through the socket.
    const preview = { type: "preview", transcript: "stale preview" };
    oldMessage?.call(socket as WebSocket, new MessageEvent("message", { data: JSON.stringify(preview) }));
    reply(preview);
    reply({ type: "ready" });
    reply({ type: "final", transcript: "stale" });
    turn.send(new ArrayBuffer(4));
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.equal(frames.length, beforeCancel);
    if (phase === "setup") await assert.rejects(ready);
    if (final) await assert.rejects(final);
  }
});

test("early final, relay errors and outbound backpressure close rather than commit a damaged turn", async () => {
  for (const failure of ["early", "error", "congested", "empty"]) {
    const { socket, frames, reply } = fakeSocket();
    const lost: Error[] = [];
    const { ready, turn } = realtimeSocket(socket, new AbortController().signal, (error) => lost.push(error));
    reply({ type: "ready" });
    await ready;
    if (failure === "early") reply({ type: "final", transcript: "not yet" });
    if (failure === "error") reply({ type: "error", code: "mode_changed" });
    if (failure === "congested") {
      Object.assign(socket, { bufferedAmount: 128 * 1024 });
      turn.send(new ArrayBuffer(4));
    }
    await assert.rejects(turn.finish());
    assert.equal(lost.length, failure === "empty" ? 0 : 1);
    if (failure === "error") assert.match(lost[0]!.message, /mode changed/);
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.equal(frames.length, 0);
  }
});

test("prepares audio in the gesture, gates worklet connection, and drains captured tail before Stop", async (t) => {
  const events: string[] = [];
  let requested: unknown;
  const track = new EventTarget();
  const stream = { getTracks: () => [Object.assign(track, { stop() { events.push("mic-stop"); } })],
    getAudioTracks: () => [track] };
  class AudioContextFake {
    readonly sampleRate = 48_000;
    readonly state = "running";
    readonly audioWorklet = { async addModule() {} };
    async resume() { events.push("resume"); }
    createMediaStreamSource() {
      events.push("source");
      return { connect: (to: unknown) => to, disconnect() {} };
    }
    async close() {}
  }
  class WorkletFake {
    readonly port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (command: unknown) => {
        assert.equal(command, "stop");
        events.push("draining");
        queueMicrotask(() => {
          this.port.onmessage?.({ data: Float32Array.of(1, 1, -1, -1) });
          this.port.onmessage?.({ data: "end" });
        });
      },
      close() {},
    };
    connect() {}
    disconnect() {}
  }
  for (const [key, value] of Object.entries({ AudioContext: AudioContextFake, AudioWorkletNode: WorkletFake,
    window: { setTimeout }, navigator: { mediaDevices: { async getUserMedia(options: unknown) { events.push("permission"); requested = options; return stream; } } },
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  const controller = new AbortController();
  const microphone = capture(controller.signal, assert.fail, assert.fail, false);
  assert.deepEqual(requested, {
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false,
  });
  assert.deepEqual(events, ["permission", "resume"]);
  await microphone.ready;
  assert.deepEqual(events, ["permission", "resume"]);
  const { socket, frames, reply } = fakeSocket();
  const { ready, turn } = realtimeSocket(socket, controller.signal, assert.fail);
  reply({ type: "ready" });
  await ready;
  const convert = resampler(microphone.rate);
  microphone.start(60, (input) => turn.send(pcm16(convert(input))));
  const draining = microphone.drain();
  assert.ok(events.includes("source"));
  assert.ok(events.indexOf("mic-stop") < events.indexOf("draining"));
  await draining;
  const final = turn.finish();
  assert.deepEqual(frames, [pcm16(Float32Array.of(1, -1)), '{"type":"stop"}']);
  reply({ type: "final", transcript: "tail received" });
  assert.equal(await final, "tail received");
  controller.abort();
});

for (const rate of [44_100, 48_000]) {
  test(`24k resampling preserves phase and tail across uneven ${rate} Hz worklet frames`, () => {
    const inputs = Float32Array.from({ length: rate + 123 }, (_, i) => Math.sin(i * 0.1));
    const expected = resampler(rate)(inputs);
    assert.equal(expected.length, Math.floor(inputs.length * BROWSER_RATE / rate));
    const convert = resampler(rate);
    const pieceSizes = [1, 47, 128, 3529, 4, 18];
    const parts: Float32Array[] = [];
    for (let offset = 0, part = 0; offset < inputs.length; part++) {
      const end = offset + pieceSizes[part % pieceSizes.length]!;
      parts.push(convert(inputs.subarray(offset, end)));
      offset = end;
    }
    assert.deepEqual(Float32Array.from(parts.flatMap((part) => [...part])), expected);
    assert.equal(Buffer.from(pcm16(expected)).length, expected.length * 2);
    const dc = resampler(rate)(Float32Array.from({ length: 1001 }, () => 0.5));
    assert.ok(dc.every((sample) => sample === 0.5), "fractional output boundaries preserve gain");
  });
}

test("48k resampling averages adjacent samples and PCM is signed little-endian", () => {
  const convert = resampler(48_000);
  assert.equal(convert(Float32Array.of(0.5)).length, 0);
  const output = convert(Float32Array.of(-0.5, 1, 1, -1, -1));
  assert.deepEqual([...output], [0, 1, -1]);
  assert.equal(Buffer.from(pcm16(output)).toString("hex"), "0000ff7f0080");
});
