import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { MODEL_BASE_URL, type ModelFile, PACKS, VAD } from "./languages.ts";

export type PackState = "installed" | "downloading" | "missing";
export type PackStatus = { id: string; state: PackState; received?: number; failed?: true };
export type ModelPaths = { model: string; vad: string };
export type ModelStore = ReturnType<typeof modelStore>;

const STALL_MS = 60_000;

/**
 * The model files on this host, downloaded into `directory`, which outlives plugin updates. A file takes its name only
 * after its size and checksum matched.
 */
export function modelStore({ directory, fetcher = fetch, packs = PACKS, vad = VAD, base = MODEL_BASE_URL }: {
  directory: () => string;
  fetcher?: typeof fetch;
  packs?: typeof PACKS;
  vad?: ModelFile;
  base?: string;
}) {
  const running = new Map<string, { abort: AbortController; received: number; done: Promise<void> }>();
  const failed = new Set<string>();
  // The voice detector is shared: one download of it at a time, which cancelling one pack leaves to the others.
  const closing = new AbortController();
  let detector: Promise<void> | undefined;

  function complete({ file, bytes }: ModelFile): boolean {
    try { return statSync(join(directory(), file)).size === bytes; } catch { return false; }
  }
  const find = (id: string) => packs.find((pack) => pack.id === id);

  function state(id: string): PackState {
    if (running.has(id)) return "downloading";
    const pack = find(id);
    return pack && complete(pack) ? "installed" : "missing";
  }

  /** The files recognition with `id` needs, or undefined until they are all here. */
  function paths(id: string): ModelPaths | undefined {
    const pack = find(id);
    if (!pack || !complete(pack) || !complete(vad)) return;
    return { model: join(directory(), pack.file), vad: join(directory(), vad.file) };
  }

  async function fetchFile(file: ModelFile, signal: AbortSignal, progress: (bytes: number) => void) {
    if (complete(file)) return;
    const folder = directory();
    await mkdir(folder, { recursive: true });
    const part = join(folder, `${file.file}.part`);
    const stalled = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), STALL_MS);
    };
    try {
      alive();
      const response = await fetcher(base + file.file, { signal: AbortSignal.any([signal, stalled.signal]) });
      if (!response.ok || !response.body) throw new Error(`download answered ${response.status}`);
      const hash = createHash("sha256");
      let size = 0;
      const out = await open(part, "w");
      try {
        for await (const chunk of response.body) {
          alive();
          size += chunk.byteLength;
          if (size > file.bytes) break;
          hash.update(chunk);
          await out.writeFile(chunk);
          progress(chunk.byteLength);
        }
      } finally {
        await out.close();
      }
      signal.throwIfAborted();
      if (size !== file.bytes || hash.digest("hex") !== file.sha256) throw new Error("downloaded file does not match");
      await rename(part, join(folder, file.file));
    } finally {
      clearTimeout(timer);
      await rm(part, { force: true });
    }
  }

  /** Starts fetching `id` (and the voice detector if it is missing); `status` follows it. */
  function download(id: string): Promise<void> {
    const pack = find(id);
    if (!pack) return Promise.reject(new Error("unknown pack"));
    const active = running.get(id);
    if (active) return active.done;
    failed.delete(id);
    const job = { abort: new AbortController(), received: 0, done: Promise.resolve() };
    running.set(id, job);
    job.done = (async () => {
      try {
        await (detector ??= fetchFile(vad, closing.signal, () => {}).finally(() => { detector = undefined; }));
        job.abort.signal.throwIfAborted();
        await fetchFile(pack, job.abort.signal, (bytes) => { job.received += bytes; });
      } catch (error) {
        if (!job.abort.signal.aborted) failed.add(id);
        throw error;
      } finally {
        running.delete(id);
      }
    })();
    job.done.catch(() => {});
    return job.done;
  }

  /** Cancels a download, or deletes a downloaded pack. */
  async function remove(id: string): Promise<void> {
    const pack = find(id);
    if (!pack) return;
    const active = running.get(id);
    if (active) {
      active.abort.abort();
      await active.done.catch(() => {});
    }
    failed.delete(id);
    await rm(join(directory(), pack.file), { force: true });
  }

  function status(): PackStatus[] {
    return packs.map(({ id }) => ({
      id, state: state(id),
      ...(running.has(id) ? { received: running.get(id)!.received } : {}),
      ...(failed.has(id) ? { failed: true as const } : {}),
    }));
  }

  function dispose() {
    closing.abort();
    for (const job of running.values()) job.abort.abort();
  }

  return { state, paths, download, remove, status, dispose };
}
