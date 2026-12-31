import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { DictateFailure, localRateStream, toLocalRate } from "./bridge.ts";
import type { ModelPaths } from "./model-store.ts";

const MAX_THREADS = 4;
const MAX_PHRASES = 32;
const LOAD_MS = 30_000;
const CLIP_MS = 150_000;
const FINISH_MS = 120_000;
export const IDLE_UNLOAD_MS = 10 * 60_000;

export type Recording = ModelPaths & { language: string; context: string };

/** The same shape as an OpenAI realtime turn, so one relay serves both. */
export type BuiltinTurn = {
  append(pcm24: Buffer): void;
  finish(): Promise<string>;
  close(): void;
  failed: Promise<{ code: DictateFailure["code"] }>;
};

export type BuiltinEngine = {
  transcribe(recording: Recording, pcm24: Buffer, signal: AbortSignal): Promise<string>;
  live(recording: Recording, signal: AbortSignal, preview: (transcript: string) => void): Promise<BuiltinTurn>;
  dispose(): void;
};

type Message = { type: string; id?: number; text?: string; transcript?: string; message?: string };
export type ThreadLike = {
  postMessage(message: unknown, transfer?: ArrayBuffer[]): void;
  on(event: "message", listener: (message: Message) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: () => void): unknown;
  terminate(): unknown;
};

/** Names and terms from the context field, newline-joined; TinyASR uses at most 32 phrases. */
export function contextTerms(prompt: string): string {
  return prompt.split(/[\n,;]+/).map((term) => term.trim()).filter(Boolean).slice(0, MAX_PHRASES).join("\n");
}

function samples(pcm: Buffer): Int16Array<ArrayBuffer> {
  // A copy: pooled Buffers are neither aligned nor transferable.
  const out = new Int16Array(pcm.byteLength / 2);
  new Uint8Array(out.buffer).set(pcm);
  return out;
}

type Job = {
  id: number;
  partial?: (text: string) => void;
  resolve: (transcript: string) => void;
  reject: (error: DictateFailure) => void;
};
type Loaded = { key: string; thread: ThreadLike; ready: Promise<void>; jobs: Map<number, Job> };

/**
 * Loads a model on the first recording, keeps it for the next and unloads it when idle. The server admits one recording
 * at a time.
 */
export function builtinEngine({ script, spawn = (path, workerData) => new Worker(path, { workerData }), idleMs = IDLE_UNLOAD_MS }: {
  script: { thread: string; wasm: string };
  spawn?: (path: string, workerData: object) => ThreadLike;
  idleMs?: number;
}): BuiltinEngine {
  let loaded: Loaded | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let next = 0;
  let disposed = false;

  function unload(entry = loaded, code: DictateFailure["code"] = "failed") {
    if (!entry) return;
    if (loaded === entry) loaded = undefined;
    const jobs = [...entry.jobs.values()];
    entry.jobs.clear();
    for (const job of jobs) job.reject(new DictateFailure(code));
    void entry.thread.terminate();
  }

  function rest() {
    clearTimeout(idle);
    if (!loaded || loaded.jobs.size) return;
    idle = setTimeout(() => unload(), idleMs);
    idle.unref();
  }

  function load({ model, vad, language }: Recording): Loaded {
    if (disposed) throw new DictateFailure("unavailable");
    clearTimeout(idle);
    // A new pack or language starts a new thread: WebAssembly memory never shrinks.
    const key = JSON.stringify([model, vad, language]);
    if (loaded?.key === key) return loaded;
    unload();
    const threads = Math.min(MAX_THREADS, availableParallelism());
    let thread: ThreadLike;
    try {
      thread = spawn(script.thread, { wasm: script.wasm, model, vad, language, threads });
    } catch {
      throw new DictateFailure("unavailable");
    }
    const ready = Promise.withResolvers<void>();
    ready.promise.catch(() => {});
    const entry: Loaded = { key, thread, ready: ready.promise, jobs: new Map() };
    const timer = setTimeout(() => broken(), LOAD_MS);
    function broken() {
      clearTimeout(timer);
      ready.reject(new DictateFailure("unavailable"));
      unload(entry);
    }
    thread.on("message", (message) => {
      if (message.type === "ready") {
        clearTimeout(timer);
        return ready.resolve();
      }
      const job = entry.jobs.get(message.id!);
      if (message.type === "partial") job?.partial?.(message.text!);
      else if (message.type === "result" && job) {
        entry.jobs.delete(job.id);
        job.resolve(message.transcript!);
        rest();
      } else if (message.type === "error") {
        console.error(`jbcode.dictate: built-in recognition failed: ${message.message}`);
        unload(entry);
      }
    });
    thread.on("error", (error) => {
      console.error(`jbcode.dictate: built-in recognition stopped: ${error.message}`);
      broken();
    });
    thread.on("exit", broken);
    loaded = entry;
    return entry;
  }

  /** One recording's place in the thread, until its result, its failure or its cancellation. */
  async function start(recording: Recording, signal: AbortSignal, partial?: (text: string) => void) {
    signal.throwIfAborted();
    const entry = load(recording);
    const id = ++next;
    const result = Promise.withResolvers<string>();
    result.promise.catch(() => {});
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (!entry.jobs.delete(id)) return;
      entry.thread.postMessage({ type: "cancel", id });
      result.reject(new DictateFailure("timeout"));
      rest();
    };
    const settled = () => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
    };
    void result.promise.then(settled, settled);
    entry.jobs.set(id, { id, partial, resolve: result.resolve, reject: result.reject });
    signal.addEventListener("abort", cancel, { once: true });
    await Promise.race([entry.ready, result.promise]);
    return {
      id,
      entry,
      result: result.promise,
      cancel,
      expire: (ms: number) => { deadline = setTimeout(() => unload(entry, "timeout"), ms); },
    };
  }

  return {
    async transcribe(recording, pcm24, signal) {
      const job = await start(recording, signal);
      const pcm = samples(toLocalRate(pcm24));
      if (!job.entry.jobs.has(job.id)) return job.result;
      job.expire(CLIP_MS);
      job.entry.thread.postMessage({ type: "clip", id: job.id, pcm, context: recording.context }, [pcm.buffer]);
      return job.result;
    },
    async live(recording, signal, preview) {
      const job = await start(recording, signal, preview);
      const rate = localRateStream();
      const failed = Promise.withResolvers<{ code: DictateFailure["code"] }>();
      let closed = false;
      job.result.catch((error: DictateFailure) => { if (!closed) failed.resolve({ code: error.code }); });
      job.entry.thread.postMessage({ type: "session", id: job.id, context: recording.context });
      function push(bytes: Buffer) {
        if (!bytes.length || !job.entry.jobs.has(job.id)) return;
        const pcm = samples(bytes);
        job.entry.thread.postMessage({ type: "push", id: job.id, pcm }, [pcm.buffer]);
      }
      return {
        failed: failed.promise,
        append: (pcm24) => push(rate.push(pcm24)),
        finish() {
          push(rate.end());
          if (job.entry.jobs.has(job.id)) {
            job.expire(FINISH_MS);
            job.entry.thread.postMessage({ type: "finish", id: job.id });
          }
          return job.result;
        },
        close() {
          closed = true;
          job.cancel();
        },
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(idle);
      unload(loaded, "unavailable");
    },
  };
}
