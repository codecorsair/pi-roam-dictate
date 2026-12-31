import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { transcribe, toLocalRate, localRateStream } from "../bridge.ts";

type Frame = { type: string; requestId: string; generationId?: string; pcm?: string };
async function withSocket(run: (path: string) => Promise<void>, accept: (socket: Socket, frame: Frame) => void) {
  const dir = await mkdtemp(join(tmpdir(), "roam-dictate-test-"));
  // Windows' Node listens on named pipes, not socket files.
  const path = process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "service.sock");
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    createInterface({ input: socket }).on("error", () => socket.destroy()).on("line", (line) => accept(socket, JSON.parse(line)));
  });
  try {
    await new Promise<void>((resolve) => server.listen(path, resolve));
    await run(path);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}
function reply(socket: Socket, frame: Frame, event: object) {
  socket.write(JSON.stringify({ version: 2, requestId: frame.requestId, generationId: frame.generationId, ...event }) + "\n");
}

test("resampling preserves little-endian signed sample order and handles a short tail", () => {
  const source = Buffer.alloc(8);
  [-9000, 3000, 6000, 15000].forEach((sample, i) => source.writeInt16LE(sample, i * 2));
  const output = toLocalRate(source);
  assert.equal(output.toString("hex"), "78ec8813"); // -5000, 5000
  assert.equal(toLocalRate(Buffer.alloc(4)).byteLength, 2);
});

for (const sampleRate of [16_000, 24_000]) {
  test(`uploads bounded ordered frames and returns a final transcript at ${sampleRate} Hz`, async () => {
    const clip = Buffer.alloc(24_000 * 2 * 2);
    clip.writeInt16LE(1234, 0);
    const parts: Buffer[] = [];
    const kinds: string[] = [];
    await withSocket(async (path) => {
      assert.equal(await transcribe(path, clip, AbortSignal.timeout(3000)), "final transcript");
      assert.deepEqual(kinds.slice(0, 2), ["hello_input", "start_input"]);
      assert.equal(kinds.at(-1), "stop");
      assert.ok(parts.length > 1);
      assert.deepEqual(Buffer.concat(parts), sampleRate === 16000 ? toLocalRate(clip) : clip);
    }, (socket, frame) => {
      kinds.push(frame.type);
      if (frame.type === "hello_input") reply(socket, frame, { type: "pong", service: "pi-dictate", sampleRate });
      if (frame.type === "start_input") reply(socket, frame, { type: "state", state: "receiving" });
      if (frame.type === "audio") {
        const data = Buffer.from(frame.pcm!, "base64");
        assert.ok(data.length <= 24 * 1024 && data.length % 2 === 0);
        parts.push(data);
      }
      if (frame.type === "stop") {
        reply(socket, frame, { type: "state", state: "transcribing" });
        reply(socket, frame, { type: "result", transcript: "final transcript" });
      }
    });
  });
}

test("an old service or busy generation receives no audio", async () => {
  for (const old of [true, false]) {
    await withSocket(async (path) => {
      await assert.rejects(transcribe(path, Buffer.alloc(20), AbortSignal.timeout(3000)), { code: old ? "unavailable" : "busy" });
    }, (socket, frame) => {
      assert.ok(frame.type === "hello_input" || frame.type === "start_input");
      if (old || frame.type === "start_input") reply(socket, frame, { type: "error", code: old ? "invalid_request" : "busy" });
      else reply(socket, frame, { type: "pong", service: "pi-dictate", sampleRate: 16000 });
    });
  }
});

test("HTTP cancellation closes the generation socket without returning late text", async () => {
  const controller = new AbortController();
  let closed = false;
  await withSocket(async (path) => {
    await assert.rejects(transcribe(path, Buffer.alloc(20), controller.signal), { code: "timeout" });
  }, (socket, frame) => {
    if (frame.type === "hello_input") {
      socket.once("close", () => { closed = true; });
      reply(socket, frame, { type: "pong", service: "pi-dictate", sampleRate: 24000 });
    }
    if (frame.type === "start_input") reply(socket, frame, { type: "state", state: "receiving" });
    if (frame.type === "stop") {
      controller.abort();
      reply(socket, frame, { type: "result", transcript: "late" });
    }
  });
  assert.equal(closed, true);
});

test("frames of any size resample to the same bytes as the whole recording", () => {
  const pcm = Buffer.alloc(2 * 1_001);
  for (let i = 0; i < 1_001; i++) pcm.writeInt16LE((i * 397) % 30_000 - 15_000, i * 2);
  for (const size of [2, 4, 6, 8, 4_800, 16 * 1024]) {
    const stream = localRateStream();
    const pieces: Buffer[] = [];
    for (let at = 0; at < pcm.length; at += size) pieces.push(stream.push(pcm.subarray(at, at + size)));
    pieces.push(stream.end());
    assert.deepEqual(Buffer.concat(pieces), toLocalRate(pcm), `frames of ${size} bytes`);
  }
});
