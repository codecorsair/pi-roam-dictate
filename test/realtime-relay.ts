// SDK-only, but uses fake browser/provider sockets and no credentials or network.
// From the repository root: node --import @earendil-works/pi-roam/v1/testing/register --test test/realtime-relay.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { type Context, type Ctx } from "@earendil-works/pi-roam/v1";
import { type HttpRequest, OneThing, OwnerAccess, type WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { makeRealtimeServer } from "../realtime-server.ts";
import type { BuiltinTurn, Recording } from "../engine.ts";
import { MAX_BYTES, REALTIME_FRAME_BYTES, REALTIME_SOCKET, REALTIME_TICKET } from "../shared.ts";

class Peer extends EventEmitter {
  OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  sent: { type: string }[] = [];
  terminations = 0;
  previewSendFailure?: "throw" | "callback";

  send(text: string, callback?: (error?: Error) => void) {
    const event = JSON.parse(text);
    if (event.type === "preview" && this.previewSendFailure) {
      const error = new Error("mock preview send failure");
      if (this.previewSendFailure === "throw") throw error;
      callback?.(error);
      return;
    }
    this.sent.push(event);
    this.emit(event.type);
    callback?.();
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  terminate() { this.terminations++; this.close(); }
  pcm(bytes: number) { this.emit("message", Buffer.alloc(bytes), true); }
  peer(event: object) { this.emit("message", Buffer.from(JSON.stringify(event)), false); }
  delta(delta: string) {
    this.peer({ type: "conversation.item.input_audio_transcription.delta", item_id: "item-1", delta });
  }
}

const secret = "fake-provider-key";
const origin = "https://dictate.example.invalid";
async function start({ acquire = true, sentOrigin = origin, forged = false, builtin = false, missing = false } = {}) {
  const engine = { appended: 0, closed: 0, context: "", preview: (_transcript: string) => {} };
  const turn = Promise.withResolvers<void>();
  const browser = new Peer();
  const provider = new Peer();
  const root = new AbortController();
  const key = Buffer.from(secret);
  const opened = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const signIn = "test-sign-in";
  const query = new URLSearchParams({ "pi-roam-token": "fixture-ticket-issued-for-this-socket" });
  const state = { signedIn: true, owner: true, acquireCount: 0, releaseCount: 0, watchesClosed: 0 };
  browser.once("ready", ready.resolve);
  const current = builtin
    ? { backend: "builtin", builtinMode: "realtime", builtinLanguage: "en", token: "", removing: false, language: "", prompt: "Roam, Chord" }
    : { backend: "openai-realtime", token: "vault-reference", removing: false, language: "", prompt: "" };
  const ctx = {
    principal: { kind: "person", name: "Test owner", person: "person-test", signIn },
    abortSignal: root.signal,
    value: () => undefined,
    get: async (contract: unknown) => {
      if (contract === OneThing) return { thing: { value: "test-settings" } };
      if (contract === OwnerAccess) return { owner: {
        get value() { return state.owner; },
        watch: async ({ abortSignal }: Context) => ({
          value: state.owner, start: () => {},
          closed: new Promise<void>((resolve) => abortSignal!.addEventListener("abort", () => { state.watchesClosed++; resolve(); }, { once: true })),
        }),
      } };
      if (contract === SignIns) return {
        urlToken: async () => ({ url: `${REALTIME_SOCKET}?${query}` }),
        rows: { ofPersonByLastUse: { page: async () => ({ items: state.signedIn ? [{ signIn }] : [] }) } },
      };
      if (contract === Secrets) return { get: async () => key };
      return { read: async () => current }; // Dictate's private settings store.
    },
  } as unknown as Ctx;
  let downloading = missing;
  const { invalidate, routes, sockets, maxPayload } = makeRealtimeServer({
    browserSource: () => true,
    recording: (language, prompt): Recording | "model_downloading" =>
      downloading ? "model_downloading" : { model: "model", vad: "vad", language, context: prompt },
    engine: () => ({
      live: async (recording, _signal, preview): Promise<BuiltinTurn> => {
        engine.context = recording.context;
        engine.preview = preview;
        turn.resolve();
        return {
          failed: new Promise<never>(() => {}),
          append: (pcm) => { engine.appended += pcm.length; },
          finish: async () => "Recognized here.",
          close: () => { engine.closed++; },
        };
      },
    }),
    acquire: () => {
      state.acquireCount++;
      return acquire ? () => { state.releaseCount++; } : undefined;
    },
    createSocket: (url, options) => {
      assert.equal(url, "wss://api.openai.com/v1/realtime?intent=transcription");
      assert.equal(options.headers.Authorization, `Bearer ${secret}`);
      assert.equal(options.followRedirects, false);
      opened.resolve();
      return provider;
    },
  });
  assert.equal(maxPayload, REALTIME_FRAME_BYTES);
  if (!forged) {
    const ticket = await routes[`POST ${REALTIME_TICKET}`]!.handler({ origin, headers: new Headers({ origin }) } as HttpRequest, ctx);
    assert.equal(ticket.kind, "json");
    assert.equal(ticket.status ?? 200, missing ? 503 : 200);
  }
  downloading = false;
  return { browser, provider, engine, current, turn: turn.promise, ready: ready.promise, root, state, waitReady, providerFinal, invalidate, attach: () => sockets[REALTIME_SOCKET]!(browser as unknown as WebSocketHandle, {
    origin, query, headers: new Headers({ origin: sentOrigin }),
  } as HttpRequest, ctx) };

  async function waitReady() {
    await opened.promise;
    provider.peer({ type: "session.created" });
    provider.peer({ type: "session.updated" });
    await ready.promise;
    assert.ok(key.every((byte) => byte === 0), "withSecret wipes the key before ready");
  }
  function providerFinal() {
    provider.peer({ type: "input_audio_buffer.committed", item_id: "item-1" });
    provider.peer({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", content_index: 0, transcript: "Dictated text." });
  }
}

function assertClean(f: Awaited<ReturnType<typeof start>>) {
  assert.equal(f.provider.terminations, 1);
  assert.equal(f.state.watchesClosed, 1);
  assert.equal(f.state.releaseCount, 1);
  assert.equal(f.browser.listenerCount("message"), 0);
}

test("relays preview while recording and one final only after Stop; cleans up the watch, sockets and lock", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await start();
  const fDone = f.attach();
  await f.waitReady();
  f.provider.delta("before PCM");
  t.mock.timers.tick(100);
  assert.deepEqual(f.browser.sent, [{ type: "ready" }]);
  f.browser.pcm(4);
  f.provider.delta("Draft");
  f.provider.delta(" text");
  t.mock.timers.tick(100);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const recording = [{ type: "ready" }, { type: "preview", transcript: "Draft text" }];
  assert.deepEqual(f.browser.sent, recording);
  assert.deepEqual(f.provider.sent.map(({ type }) => type), ["session.update", "input_audio_buffer.append"]);
  f.provider.delta(" pending");
  f.browser.peer({ type: "stop" });
  t.mock.timers.tick(100); // Even while the access check delays commit, Stop suppresses the queued preview.
  assert.deepEqual(f.browser.sent, recording);
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.provider.delta(" after Stop");
  t.mock.timers.tick(100);
  f.providerFinal();
  await fDone;
  assert.deepEqual(f.provider.sent.map(({ type }) => type), ["session.update", "input_audio_buffer.append", "input_audio_buffer.commit"]);
  assert.deepEqual(f.browser.sent, [...recording, { type: "final", transcript: "Dictated text." }]);
  assertClean(f);
});

test("retries only the latest preview after congestion or send failure, even without new deltas", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await start();
  const done = f.attach();
  await f.waitReady();
  f.browser.pcm(4);
  const tick = async () => {
    t.mock.timers.tick(100);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  f.browser.bufferedAmount = 128 * 1024;
  f.provider.delta("one");
  await tick();
  f.provider.delta(" two");
  await tick();
  f.browser.bufferedAmount = 0;
  f.browser.previewSendFailure = "throw";
  await tick();
  f.browser.previewSendFailure = "callback";
  await tick();
  assert.deepEqual(f.browser.sent, [{ type: "ready" }]);
  assert.equal(f.state.releaseCount, 0);

  f.browser.previewSendFailure = undefined;
  await tick();
  f.browser.peer({ type: "stop" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.providerFinal();
  await done;
  assert.deepEqual(f.browser.sent, [
    { type: "ready" },
    { type: "preview", transcript: "one two" },
    { type: "final", transcript: "Dictated text." },
  ]);
  assertClean(f);
});

test("a revoked sign-in cannot receive a preview between periodic access checks", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await start();
  const done = f.attach();
  await f.waitReady();
  f.browser.pcm(4);
  f.provider.delta("allowed");
  t.mock.timers.tick(100);
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.state.signedIn = false;
  f.provider.delta(" revoked");
  t.mock.timers.tick(100); // Well before the 1s poll.
  await done;
  assert.deepEqual(f.browser.sent, [
    { type: "ready" }, { type: "preview", transcript: "allowed" }, { type: "error", code: "forbidden" },
  ]);
  assertClean(f);
});

test("refuses wrong origin, a competing clip, and PCM arriving before ready", { timeout: 2_000 }, async () => {
  const crossOrigin = await start({ sentOrigin: "https://elsewhere.example.invalid" });
  const crossOriginDone = crossOrigin.attach();
  await crossOriginDone;
  assert.deepEqual(crossOrigin.browser.sent, [{ type: "error", code: "forbidden" }]);
  assert.equal(crossOrigin.state.acquireCount, 0);
  const competing = await start({ acquire: false });
  const competingDone = competing.attach();
  await competingDone;
  assert.deepEqual(competing.browser.sent, [{ type: "error", code: "busy" }]);
  assert.equal(competing.state.releaseCount, 0);
  const tooSoon = await start();
  const tooSoonDone = tooSoon.attach();
  tooSoon.browser.pcm(4);
  await tooSoonDone;
  assert.deepEqual(tooSoon.browser.sent, [{ type: "error", code: "invalid_protocol" }]);
  assert.equal(tooSoon.state.acquireCount, 0);
});

test("validates the PCM budget and exact Stop frame without committing invalid audio", { timeout: 2_000 }, async () => {
  for (const [send, code] of [
    [(browser: Peer) => browser.pcm(1), "invalid_audio"],
    [(browser: Peer) => browser.pcm(REALTIME_FRAME_BYTES + 2), "invalid_audio"],
    [(browser: Peer) => {
      for (let bytes = MAX_BYTES; bytes > 0; bytes -= REALTIME_FRAME_BYTES) browser.pcm(Math.min(bytes, REALTIME_FRAME_BYTES));
      browser.pcm(2);
    }, "invalid_audio"],
    [(browser: Peer) => browser.peer({ type: "stop", extra: true }), "invalid_protocol"],
    [(browser: Peer) => browser.peer({ type: "stop" }), "invalid_audio"],
  ] as const) {
    const f = await start();
    const fDone = f.attach();
    await f.waitReady();
    send(f.browser);
    await fDone;
    assert.deepEqual(f.browser.sent, [{ type: "ready" }, { type: "error", code }]);
    assert.ok(!f.provider.sent.some(({ type }) => type === "input_audio_buffer.commit"));
    assertClean(f);
  }
});

test("a revoked sign-in can't receive a final, and context abort silently cancels", { timeout: 2_000 }, async () => {
  const revoked = await start();
  const revokedDone = revoked.attach();
  await revoked.waitReady();
  revoked.browser.pcm(4);
  revoked.state.signedIn = false;
  revoked.browser.peer({ type: "stop" });
  revoked.providerFinal();
  await revokedDone;
  assert.deepEqual(revoked.browser.sent, [{ type: "ready" }, { type: "error", code: "forbidden" }]);
  assert.ok(!revoked.provider.sent.some(({ type }) => type === "input_audio_buffer.commit"));
  assertClean(revoked);
  const disconnected = await start();
  const disconnectedDone = disconnected.attach();
  await disconnected.waitReady();
  disconnected.root.abort();
  await disconnectedDone;
  assert.deepEqual(disconnected.browser.sent, [{ type: "ready" }]);
  assertClean(disconnected);
});

test("the relay tears down a revoked sign-in even without further WebSocket traffic", { timeout: 3_000 }, async () => {
  const f = await start();
  const fDone = f.attach();
  await f.waitReady();
  f.state.signedIn = false;
  await fDone;
  assert.deepEqual(f.browser.sent, [{ type: "ready" }, { type: "error", code: "forbidden" }]);
  assertClean(f);
});


test("rejects an authenticated owner with a fabricated token that the ticket route never issued", async () => {
  const forged = await start({ forged: true });
  await forged.attach();
  assert.deepEqual(forged.browser.sent, [{ type: "error", code: "forbidden" }]);
  assert.equal(forged.state.acquireCount, 0);
});


test("mode or credential invalidation stops forwarding immediately, before another poll or commit", async () => {
  for (const code of ["mode_changed", "openai_key_unavailable"] as const) {
    const f = await start();
    const done = f.attach();
    await f.waitReady();
    f.invalidate(code);
    f.browser.pcm(4);
    f.browser.peer({ type: "stop" });
    await done;
    assert.deepEqual(f.browser.sent, [{ type: "ready" }, { type: "error", code }]);
    assert.deepEqual(f.provider.sent.map(({ type }) => type), ["session.update"]);
    assertClean(f);
  }
});

test("the built-in backend hears the relay's audio itself: newest preview text, one final, then closed", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await start({ builtin: true });
  const done = f.attach();
  await f.turn;
  await f.ready;
  assert.equal(f.engine.context, "Roam, Chord");
  f.browser.pcm(4);
  f.engine.preview(`${"a".repeat(5_000)} latest`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const preview = f.browser.sent.at(-1) as { type: string; transcript: string };
  assert.equal(preview.type, "preview");
  assert.equal(preview.transcript.length, 4096);
  assert.ok(preview.transcript.endsWith(" latest"));
  f.browser.peer({ type: "stop" });
  await done;
  assert.deepEqual(f.browser.sent.at(-1), { type: "final", transcript: "Recognized here." });
  assert.equal(f.engine.appended, 4);
  assert.equal(f.engine.closed, 1);
  assert.equal(f.state.releaseCount, 1);
  assert.equal(f.provider.sent.length, 0, "no provider is involved");
});

test("changing the built-in language ends a live recording without a transcript", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await start({ builtin: true });
  const done = f.attach();
  await f.ready;
  f.browser.pcm(4);
  f.current.builtinLanguage = "ru";
  t.mock.timers.tick(1_000);
  await done;
  assert.deepEqual(f.browser.sent.at(-1), { type: "error", code: "mode_changed" });
  assert.equal(f.engine.closed, 1);
  assert.equal(f.state.releaseCount, 1);
});

test("a missing built-in model refuses the ticket", async () => {
  await start({ builtin: true, missing: true });
});
