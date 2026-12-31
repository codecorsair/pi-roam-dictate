import { createConnection } from "node:net";

const VERSION = 2;
const MAX_FRAME = 64 * 1024;
const MAX_CHUNK = 24 * 1024;
const MAX_TRANSCRIPT = 32 * 1024;
const GENERATION = "roam-clip"; // IDs are scoped to this single-use socket.

type Failure = "unavailable" | "busy" | "timeout" | "failed";
export class DictateFailure extends Error {
  readonly code: Failure;
  constructor(code: Failure) {
    super(code);
    this.code = code;
  }
}

/** 24→16 kHz by averaging each 1.5-sample output window. Both formats are mono PCM16 LE. */
export function toLocalRate(pcm: Buffer): Buffer {
  const samples = Math.floor(pcm.length / 3);
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const offset = Math.floor(i / 2) * 6 + (i % 2) * 2;
    const a = pcm.readInt16LE(offset);
    const b = pcm.readInt16LE(offset + 2);
    out.writeInt16LE(Math.round(i % 2 ? (a + 2 * b) / 3 : (2 * a + b) / 3), i * 2);
  }
  return out;
}

/**
 * `toLocalRate` for audio arriving in frames: whole 3-sample groups convert at once and the rest waits for the next
 * frame, so the joined output equals converting the whole recording.
 */
export function localRateStream(): { push(pcm: Buffer): Buffer; end(): Buffer } {
  let rest = Buffer.alloc(0);
  return {
    push(pcm) {
      const data = rest.length ? Buffer.concat([rest, pcm]) : pcm;
      const whole = data.length - data.length % 6;
      rest = Buffer.from(data.subarray(whole));
      return toLocalRate(data.subarray(0, whole));
    },
    end() {
      const out = toLocalRate(rest);
      rest = Buffer.alloc(0);
      return out;
    },
  };
}

/** One authenticated HTTP request owns one Unix connection. Closing it cancels its generation. */
export function transcribe(path: string, clip: Buffer, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = createConnection(path);
    let phase: "hello" | "start" | "stop" = "hello";
    let rate = 0;
    let pending = Buffer.alloc(0);
    let done = false;
    let timeout = setTimeout(() => fail("unavailable"), 5000);
    timeout.unref();

    function finish(error: Error | null, transcript = "") {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(transcript);
    }
    function fail(code: Failure) {
      finish(new DictateFailure(code));
    }
    function abort() {
      fail("timeout");
    }
    function send(type: string, requestId: string, fields: object = {}): boolean {
      return socket.write(JSON.stringify({ version: VERSION, type, requestId, ...fields }) + "\n");
    }
    async function upload() {
      const pcm = rate === 16_000 ? toLocalRate(clip) : clip;
      if (!pcm.length) return fail("failed");
      for (let i = 0; i < pcm.length && !done; i += MAX_CHUNK) {
        const buf = pcm.subarray(i, i + MAX_CHUNK);
        if (!send("audio", `audio-${i}`, { generationId: GENERATION, pcm: buf.toString("base64") })) {
          // The next iteration waits on write backpressure, or wakes on destruction/cancellation.
          await new Promise<void>((resume) => {
            function ready() {
              socket.off("drain", ready);
              socket.off("close", ready);
              resume();
            }
            socket.once("drain", ready);
            socket.once("close", ready);
          });
        }
      }
      if (!done) send("stop", "stop", { generationId: GENERATION });
    }
    function frame(line: Buffer) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
        if (!msg || typeof msg !== "object" || msg.version !== VERSION) throw new Error();
      } catch {
        return fail("failed");
      }
      if (msg.type === "error") return fail(msg.code === "busy" ? "busy" : phase === "hello" ? "unavailable" : "failed");
      if (phase === "hello") {
        if (msg.type !== "pong" || msg.requestId !== "hello" || msg.service !== "pi-dictate" ||
            (msg.sampleRate !== 16_000 && msg.sampleRate !== 24_000)) return fail("unavailable");
        rate = msg.sampleRate;
        phase = "start";
        send("start_input", "start", { generationId: GENERATION });
      } else if (phase === "start") {
        if (msg.type !== "state" || msg.state !== "receiving" || msg.requestId !== "start" || msg.generationId !== GENERATION) {
          return fail("failed");
        }
        phase = "stop";
        clearTimeout(timeout);
        timeout = setTimeout(() => fail("timeout"), 150_000);
        timeout.unref();
        void upload().catch(() => fail("failed"));
      } else if (msg.type === "result") {
        if (msg.requestId !== "stop" || msg.generationId !== GENERATION || typeof msg.transcript !== "string" ||
            Buffer.byteLength(msg.transcript) > MAX_TRANSCRIPT) return fail("failed");
        finish(null, msg.transcript);
      }
    }

    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", () => fail(phase === "hello" ? "unavailable" : "failed"));
    socket.on("close", () => fail(phase === "hello" ? "unavailable" : "failed"));
    socket.on("connect", () => send("hello_input", "hello"));
    socket.on("data", (chunk: Buffer) => {
      const data = Buffer.concat([pending, chunk]);
      let offset = 0;
      while (!done) {
        const end = data.indexOf(10, offset);
        if ((end === -1 ? data.length : end) - offset > MAX_FRAME) return fail("failed");
        if (end === -1) {
          pending = data.subarray(offset);
          break;
        }
        frame(data.subarray(offset, end));
        offset = end + 1;
      }
    });
  });
}
