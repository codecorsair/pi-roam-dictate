import { DictateFailure } from "./bridge.ts";

const ENDPOINT = "wss://api.meta.ai/v1/asr/realtime";
export const META_MODEL = "muse-voice-transcribe-1.0";

const BYTES_PER_SECOND = 24_000 * 2; // Mono PCM16 LE, no WAV header.
const MAX_CLIP_BYTES = BYTES_PER_SECOND * 60;
const FRAME_MS = 80;
const FRAME_BYTES = BYTES_PER_SECOND * FRAME_MS / 1000;
const END_STREAM = '{"type":"endStream"}';
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_EVENTS = 4096; // No partial history is retained; also bound aggregate parsing work per turn.
const MAX_TRANSCRIPT_BYTES = 32 * 1024;
const MAX_TRANSCRIPT_CHARS = 16 * 1024;
const OPEN_TIMEOUT_MS = 10_000;
const ACK_TIMEOUT_MS = 10_000;
const STREAM_SLACK_MS = 10_000;
const FINAL_TIMEOUT_MS = 45_000;

// The Node global WebSocket rejects HTTP upgrade redirects. Send no credentials
// in the upgrade request itself, and check the socket URL before the first frame.
type Transport = Pick<WebSocket, "url" | "bufferedAmount" | "close" | "addEventListener" | "removeEventListener"> & {
  send(data: string | Uint8Array<ArrayBuffer>): void;
};
type Failure = DictateFailure["code"];
type Phase = "open" | "ack" | "audio" | "final" | "done";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Send one completed browser clip to Meta's documented realtime endpoint. */
export async function transcribeMeta(
  key: Uint8Array,
  clip: Uint8Array,
  signal: AbortSignal,
  connect: (url: string) => Transport = (url) => new WebSocket(url),
): Promise<string> {
  if (signal.aborted) throw new DictateFailure("timeout");
  if (clip.byteLength < 4 || clip.byteLength > MAX_CLIP_BYTES || clip.byteLength % 2) throw new DictateFailure("failed");
  if (!key.byteLength || key.byteLength > 4096 || key.some((byte) => byte < 0x21 || byte > 0x7e)) {
    throw new DictateFailure("unavailable");
  }

  return new Promise((resolve, reject) => {
    let phase: Phase = "open";
    let socket: Transport;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let tick: ReturnType<typeof setTimeout> | undefined;
    let offset = 0;
    let eventCount = 0;

    function finish(code: Failure | null, transcript = "") {
      if (phase === "done") return;
      phase = "done";
      clearTimeout(deadline);
      clearTimeout(tick);
      signal.removeEventListener("abort", abort);
      socket.removeEventListener("open", open);
      socket.removeEventListener("message", message);
      socket.removeEventListener("error", transportError);
      socket.removeEventListener("close", close);
      try { socket.close(); } catch { /* Cleanup must never expose transport details. */ }
      if (code) reject(new DictateFailure(code));
      else resolve(transcript);
    }

    function abort() { finish("timeout"); }
    function transportError() { finish("unavailable"); }
    function close(event: Event) {
      const code = (event as CloseEvent).code;
      finish(code === 1013 ? "busy" : code === 1011 || phase === "open" ? "unavailable" : "failed");
    }
    function armDeadline(ms: number) {
      clearTimeout(deadline);
      deadline = setTimeout(abort, ms);
    }
    function open() {
      if (phase !== "open" || socket.url !== ENDPOINT) return finish("unavailable");
      phase = "ack";
      armDeadline(ACK_TIMEOUT_MS);
      send(JSON.stringify({
        authorization: { accessToken: `Bearer ${new TextDecoder().decode(key)}` },
        audioEncoding: "PCM_24KHZ",
        model: META_MODEL,
        mode: "PUSH_TO_TALK",
        partialMode: "CUMULATIVE",
        emitAudioProgress: false,
      }));
    }
    function send(payload: string | Uint8Array): boolean {
      // A caller's Uint8Array may be backed by shared memory; WebSocket.send
      // requires an ordinary ArrayBuffer-backed frame.
      try { socket.send(typeof payload === "string" ? payload : Uint8Array.from(payload)); } catch { finish("unavailable"); }
      return phase !== "done";
    }
    function pump() {
      if (phase !== "audio") return;
      const length = Math.min(clip.byteLength - offset, FRAME_BYTES);
      // Keep at most one 80 ms frame buffered locally, well below Meta's five
      // second backlog limit. After a stall, resume pacing instead of catching up.
      if (socket.bufferedAmount + (length || END_STREAM.length) > FRAME_BYTES) {
        tick = setTimeout(pump, FRAME_MS);
        return;
      }
      if (!length) {
        phase = "final";
        armDeadline(FINAL_TIMEOUT_MS);
        send(END_STREAM);
        return;
      }
      const frame = clip.subarray(offset, offset + length);
      offset += length;
      if (send(frame)) tick = setTimeout(pump, Math.ceil(length * 1000 / BYTES_PER_SECOND));
    }

    function message(event: Event) {
      const raw: unknown = (event as MessageEvent).data;
      // Node has already assembled the WebSocket message. Bound work before JSON
      // parsing, and reject binary events (the provider sends text JSON only).
      if (++eventCount > MAX_EVENTS || typeof raw !== "string" || raw.length > MAX_EVENT_BYTES ||
          Buffer.byteLength(raw) > MAX_EVENT_BYTES) return finish("failed");
      let data: unknown;
      try { data = JSON.parse(raw); } catch { return finish("failed"); }
      if (!isRecord(data)) return finish("failed");
      if (data.type === "error" || Object.hasOwn(data, "error")) {
        const nested = data.error;
        if (nested != null && !isRecord(nested)) return finish("failed");
        const code = nested?.code ?? nested?.type ?? data.code ?? data.errorCode;
        // Expose only our fixed failure codes, never raw provider fields.
        const rateLimited = typeof code === "string" && code.toLowerCase().includes("rate") ||
          code === "429" || code === 429 || code === "1013" || code === 1013;
        return finish(rateLimited ? "busy" : "failed");
      }
      if (phase === "ack") {
        const id = data.sessionId;
        if (Object.keys(data).length !== 1 || typeof id !== "string" || !id || Buffer.byteLength(id) > 128) {
          return finish("failed");
        }
        phase = "audio";
        armDeadline(Math.ceil(clip.byteLength * 1000 / BYTES_PER_SECOND) + STREAM_SLACK_MS);
        pump();
        return;
      }
      if (phase !== "audio" && phase !== "final") return finish("failed");
      if (typeof data.type !== "string" || !data.type || Buffer.byteLength(data.type) > 128) return finish("failed");
      if (data.type !== "transcript") return;
      const value = Object.hasOwn(data, "text") ? data.text : data.transcript;
      const text = isRecord(value) ? value.text : value;
      if (typeof data.final !== "boolean" || typeof text !== "string" || text.length > MAX_TRANSCRIPT_CHARS ||
          Buffer.byteLength(text) > MAX_TRANSCRIPT_BYTES) return finish("failed");
      if (phase === "final" && data.final) finish(null, text);
    }

    try { socket = connect(ENDPOINT); } catch { return reject(new DictateFailure("unavailable")); }
    socket.addEventListener("open", open);
    socket.addEventListener("message", message);
    socket.addEventListener("error", transportError);
    socket.addEventListener("close", close);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else armDeadline(OPEN_TIMEOUT_MS);
  });
}
