import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LANGUAGE_NAMES, packFor, PACKS } from "../languages.ts";
import { modelStore } from "../model-store.ts";

const file = (name: string, content: string) =>
  ({ file: name, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") });
const contents: Record<string, string> = { "vad.gz": "voice", "one.gz": "model one", "two.gz": "model two" };
const packs = [
  { id: "one", languages: ["en"], ...file("one.gz", "model one") },
  { id: "two", languages: ["ko"], ...file("two.gz", "model two") },
];

async function setup(t: import("node:test").TestContext, serve: (name: string, signal: AbortSignal) => Response = (name) => new Response(contents[name])) {
  const directory = await mkdtemp(join(tmpdir(), "dictate-models-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fetched: string[] = [];
  const store = modelStore({
    directory: () => directory, packs, vad: file("vad.gz", "voice"), base: "https://models.invalid/",
    fetcher: (async (url: string, init: RequestInit) => {
      const name = url.slice("https://models.invalid/".length);
      fetched.push(name);
      return serve(name, init.signal!);
    }) as typeof fetch,
  });
  return { directory, store, fetched };
}

test("downloads a pack and the voice detector once, and removes the pack", async (t) => {
  const { directory, store, fetched } = await setup(t);
  assert.equal(store.paths("one"), undefined);
  await Promise.all([store.download("one"), store.download("one"), store.download("two")]);
  assert.deepEqual(fetched.sort(), ["one.gz", "two.gz", "vad.gz"]);
  assert.deepEqual(store.paths("one"), { model: join(directory, "one.gz"), vad: join(directory, "vad.gz") });
  await store.remove("one");
  assert.deepEqual(store.status(), [{ id: "one", state: "missing" }, { id: "two", state: "installed" }]);
});

test("a file that does not match its checksum or size is not kept", async (t) => {
  for (const served of ["model onX", "model one and more", "model"]) {
    const { directory, store } = await setup(t, (name) => new Response(name === "one.gz" ? served : contents[name]));
    await assert.rejects(store.download("one"), /does not match/);
    assert.deepEqual(await readdir(directory), ["vad.gz"]);
    assert.deepEqual(store.status()[0], { id: "one", state: "missing", failed: true });
  }
});

test("removing a pack cancels its download", async (t) => {
  // Like fetch, the body fails when its signal aborts.
  const { directory, store } = await setup(t, (name, signal) => name === "vad.gz" ? new Response("voice")
    : new Response(new ReadableStream({ start: (stream) => {
      stream.enqueue(Buffer.from("mod"));
      signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
    } })));
  const download = store.download("one");
  while (store.status()[0]!.received !== 3) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.state("one"), "downloading");
  download.catch(() => {});
  store.dispose();
  await assert.rejects(download);
  assert.deepEqual(await readdir(directory), ["vad.gz"]);
  assert.deepEqual(store.status()[0], { id: "one", state: "missing" });
});

test("every language has one pack and a name", () => {
  const codes = PACKS.flatMap((pack) => pack.languages);
  assert.equal(new Set(codes).size, codes.length);
  assert.deepEqual([...codes].sort(), Object.keys(LANGUAGE_NAMES).sort());
  assert.equal(packFor("en")?.id, "en-ru-uk");
  assert.equal(packFor("xx"), undefined);
});

test("cancelling one pack leaves the shared voice detector to another's download", async (t) => {
  let release!: () => void;
  const { store } = await setup(t, (name, signal) => name !== "vad.gz" ? new Response(contents[name])
    : new Response(new ReadableStream({ start: (stream) => {
      release = () => { stream.enqueue(Buffer.from("voice")); stream.close(); };
      signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
    } })));
  const first = store.download("one"), second = store.download("two");
  first.catch(() => {});
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  const removed = store.remove("one");
  release();
  await Promise.all([removed, second]);
  await assert.rejects(first);
  assert.deepEqual(store.status(), [{ id: "one", state: "missing" }, { id: "two", state: "installed" }]);
});
