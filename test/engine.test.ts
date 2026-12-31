import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { builtinEngine, contextTerms, type Recording, type ThreadLike } from "../engine.ts";

type Sent = { type: string; id: number; pcm?: Int16Array; context?: string };

/** Stands in for tinyasr/thread.js: answers as it would, without a model. */
class Thread extends EventEmitter {
  sent: Sent[] = [];
  terminated = 0;
  constructor(answer: boolean) {
    super();
    if (answer) queueMicrotask(() => this.emit("message", { type: "ready" }));
  }
  postMessage(message: Sent) {
    this.sent.push(message);
    const reply = (value: object) => queueMicrotask(() => this.emit("message", { id: message.id, ...value }));
    if (message.type === "push") reply({ type: "partial", text: "live text" });
    if (message.type === "clip" || message.type === "finish") reply({ type: "result", transcript: "final text" });
  }
  terminate() { this.terminated++; }
}

function setup({ idleMs = 60_000, answer = true } = {}) {
  const threads: Thread[] = [];
  const engine = builtinEngine({
    script: { thread: "thread.js", wasm: "asr.wasm" }, idleMs,
    spawn: () => {
      const thread = new Thread(answer);
      threads.push(thread);
      return thread as unknown as ThreadLike;
    },
  });
  return { engine, threads };
}

const recording: Recording = { model: "en-ru-uk.tzf.gz", vad: "vad.gz", language: "en", context: "Roam" };
const signal = () => new AbortController().signal;

test("a clip is sent at 16 kHz, and the loaded model serves the next recording", async () => {
  const { engine, threads } = setup();
  assert.equal(await engine.transcribe(recording, Buffer.alloc(600), signal()), "final text");
  assert.equal(await engine.transcribe(recording, Buffer.alloc(600), signal()), "final text");
  assert.equal(threads.length, 1);
  assert.equal(threads[0]!.sent[0]!.pcm!.length, 200);
  assert.equal(threads[0]!.sent[0]!.context, "Roam");
  await engine.transcribe({ ...recording, language: "ru" }, Buffer.alloc(6), signal());
  assert.equal(threads.length, 2, "another language loads anew");
  assert.equal(threads[0]!.terminated, 1);
  engine.dispose();
  assert.equal(threads[1]!.terminated, 1);
  await assert.rejects(engine.transcribe(recording, Buffer.alloc(6), signal()), { code: "unavailable" });
});

test("a live turn carries the resampler's remainder between frames and previews as it goes", async () => {
  const { engine, threads } = setup();
  const previews: string[] = [];
  const turn = await engine.live(recording, signal(), (text) => previews.push(text));
  turn.append(Buffer.alloc(8)); // one whole group and a sample over
  turn.append(Buffer.alloc(4));
  assert.equal(await turn.finish(), "final text");
  turn.close();
  const pushed = threads[0]!.sent.filter(({ type }) => type === "push").map(({ pcm }) => pcm!.length);
  assert.deepEqual(pushed, [2, 2]);
  assert.deepEqual(threads[0]!.sent.map(({ type }) => type), ["session", "push", "push", "finish"]);
  assert.deepEqual(previews, ["live text", "live text"]);
  engine.dispose();
});

test("closing or aborting a recording cancels it in the thread, which stays loaded", async () => {
  const { engine, threads } = setup();
  (await engine.live(recording, signal(), () => {})).close();
  const abort = new AbortController();
  const turn = await engine.live(recording, abort.signal, () => {});
  abort.abort();
  await assert.rejects(turn.finish(), { code: "timeout" });
  assert.deepEqual(threads[0]!.sent.map(({ type }) => type), ["session", "cancel", "session", "cancel"]);
  assert.equal(threads[0]!.terminated, 0);
  engine.dispose();
});

test("a thread that fails ends its recording and is replaced", async (t) => {
  t.mock.method(console, "error", () => {});
  const { engine, threads } = setup();
  const turn = await engine.live(recording, signal(), () => {});
  threads[0]!.emit("message", { type: "error", id: 1, message: "unreachable" });
  assert.deepEqual(await turn.failed, { code: "failed" });
  assert.equal(threads[0]!.terminated, 1);
  await engine.transcribe(recording, Buffer.alloc(6), signal());
  assert.equal(threads.length, 2);
  engine.dispose();
});

test("a model that never loads times out; an idle one is unloaded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stuck = setup({ answer: false });
  const pending = stuck.engine.transcribe(recording, Buffer.alloc(6), signal());
  t.mock.timers.tick(30_000);
  await assert.rejects(pending, { code: "unavailable" });
  assert.equal(stuck.threads[0]!.terminated, 1);

  const { engine, threads } = setup({ idleMs: 1_000 });
  await engine.transcribe(recording, Buffer.alloc(6), signal());
  t.mock.timers.tick(999);
  assert.equal(threads[0]!.terminated, 0);
  t.mock.timers.tick(1);
  assert.equal(threads[0]!.terminated, 1);
  engine.dispose();
});

test("context becomes at most 32 newline-joined terms", () => {
  assert.equal(contextTerms(" Roam, Chord;\n\n TinyASR "), "Roam\nChord\nTinyASR");
  assert.equal(contextTerms(""), "");
  assert.equal(contextTerms(Array.from({ length: 40 }, (_, i) => `t${i}`).join(",")).split("\n").length, 32);
});
