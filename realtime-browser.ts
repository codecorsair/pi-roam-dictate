import { MAX_REALTIME_PREVIEW_CHARS } from "./preferences.ts";
import { REALTIME_FRAME_BYTES, REALTIME_SOCKET, REALTIME_TICKET, SOURCE_HEADER } from "./shared.ts";

const MAX_BUFFERED_BYTES = 128 * 1024;
const STOP = '{"type":"stop"}';
const UNAVAILABLE = "Couldn’t connect to realtime dictation. Try again.";
const FAILED = "Realtime transcription failed. Try again.";
export const MODEL_DOWNLOADING = "Downloading the speech model to your Roam host. Try again in a moment.";

export class RealtimeBrowserError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

function relayError(code: unknown) {
  switch (code) {
    case "forbidden": return "Sign in again to dictate.";
    case "busy": return "Dictate is busy. Try again in a moment.";
    case "mode_changed": return "Dictate mode changed. Start a new recording.";
    case "model_downloading": return MODEL_DOWNLOADING;
    case "openai_key_missing": return "Save an OpenAI API key in Settings → Things → Dictate.";
    case "openai_key_unavailable": return "Roam couldn’t unlock the OpenAI API key. Replace it in Dictate settings.";
    case "timeout": return "Realtime transcription timed out. Try again.";
    case "unavailable": return "Realtime transcription is unavailable. Check Dictate settings.";
    default: return FAILED;
  }
}

export function realtimeSocketURL(value: unknown, origin: string): URL {
  try {
    if (typeof value !== "string") throw new Error();
    const url = new URL(value, origin);
    if (url.origin !== origin || url.pathname !== REALTIME_SOCKET || url.username || url.password || url.hash ||
        (url.protocol !== "https:" && url.protocol !== "http:")) throw new Error();
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url;
  } catch {
    // Never put a ticket (or an exception containing it) in a notice or log.
    throw new RealtimeBrowserError(UNAVAILABLE);
  }
}

export type RealtimeTurn = {
  readonly send: (pcm: ArrayBuffer) => void;
  readonly finish: () => Promise<string>;
};

type RealtimeSocket = Pick<WebSocket, "readyState" | "bufferedAmount" | "onmessage" | "onerror" | "onclose" | "send" | "close">;

/** One ready → PCM → Stop → final exchange. The signal bounds setup and the turn. */
export function realtimeSocket(
  socket: RealtimeSocket, signal: AbortSignal, lost: (error: RealtimeBrowserError) => void,
  preview?: (transcript: string) => void,
) {
  let phase: "setup" | "recording" | "working" | "closed" = "setup";
  const ready = Promise.withResolvers<void>();
  let final: PromiseWithResolvers<string> | undefined;
  let bytesSent = 0;

  function close() {
    phase = "closed";
    signal.removeEventListener("abort", abort);
    socket.onmessage = socket.onclose = socket.onerror = null;
    socket.close();
  }

  function fail(error: RealtimeBrowserError) {
    const previous = phase;
    if (previous === "closed") return;
    close();
    if (previous === "setup") ready.reject(error);
    else if (final) final.reject(error);
    else if (!signal.aborted) lost(error);
  }
  function abort() { fail(new RealtimeBrowserError(FAILED)); }

  socket.onclose = socket.onerror = () => fail(new RealtimeBrowserError(phase === "setup" ? UNAVAILABLE : FAILED));
  socket.onmessage = ({ data }) => {
    if (signal.aborted || phase === "closed") return;
    let event: { type?: unknown; code?: unknown; transcript?: unknown } | null;
    try {
      event = typeof data === "string" ? JSON.parse(data) : null;
    } catch {
      event = null;
    }
    if (event?.type === "preview") {
      // Advisory snapshots never change the protocol phase or settle either promise.
      if (phase === "recording" && typeof event.transcript === "string" && event.transcript.length <= MAX_REALTIME_PREVIEW_CHARS) {
        preview?.(event.transcript);
      }
    } else if (event?.type === "ready" && phase === "setup") {
      phase = "recording";
      ready.resolve();
    } else if (event?.type === "final" && phase === "working" && typeof event.transcript === "string") {
      close();
      final!.resolve(event.transcript);
    } else {
      fail(new RealtimeBrowserError(event?.type === "error" ? relayError(event.code) : FAILED));
    }
  };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });

  function send(data: ArrayBuffer | string) {
    if (socket.readyState !== WebSocket.OPEN) throw new RealtimeBrowserError(FAILED);
    const size = typeof data === "string" ? data.length : data.byteLength;
    if (socket.bufferedAmount + size > MAX_BUFFERED_BYTES) {
      throw new RealtimeBrowserError("Realtime connection is too slow. Try again.");
    }
    try { socket.send(data); } catch { throw new RealtimeBrowserError(FAILED); }
  }
  const turn: RealtimeTurn = {
    send: (pcm) => {
      if (phase !== "recording" || signal.aborted) return;
      try {
        for (let offset = 0; offset < pcm.byteLength; offset += REALTIME_FRAME_BYTES) {
          const frame = offset === 0 && pcm.byteLength <= REALTIME_FRAME_BYTES
            ? pcm : pcm.slice(offset, offset + REALTIME_FRAME_BYTES);
          send(frame);
          bytesSent += frame.byteLength;
        }
      } catch (error) {
        fail(error instanceof RealtimeBrowserError ? error : new RealtimeBrowserError(FAILED));
      }
    },
    finish: () => {
      if (phase !== "recording" || signal.aborted) return Promise.reject(new RealtimeBrowserError(FAILED));
      final = Promise.withResolvers<string>();
      if (bytesSent < 4) {
        // No input to commit; close instead of sending Stop on an empty buffer.
        fail(new RealtimeBrowserError("No speech captured."));
      } else {
        phase = "working";
        try { send(STOP); } catch (error) {
          fail(error instanceof RealtimeBrowserError ? error : new RealtimeBrowserError(FAILED));
        }
      }
      return final.promise;
    },
  };
  return { ready: ready.promise, turn };
}

export async function startRealtime(
  token: string, signal: AbortSignal, lost: (error: RealtimeBrowserError) => void,
  preview: (transcript: string) => void,
): Promise<RealtimeTurn> {
  const response = await fetch(REALTIME_TICKET, {
    method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
    headers: { Authorization: `Bearer ${token}`, [SOURCE_HEADER]: "browser" },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { code?: unknown } | null;
    if (error?.code === "mode_changed" || error?.code === "model_downloading") throw new RealtimeBrowserError(relayError(error.code));
    throw new RealtimeBrowserError(UNAVAILABLE, response.status);
  }
  const data = await response.json() as { url?: unknown } | null;
  signal.throwIfAborted();
  const url = realtimeSocketURL(data?.url, window.location.origin);
  let socket: WebSocket;
  try { socket = new WebSocket(url); } catch { throw new RealtimeBrowserError(UNAVAILABLE); }
  const { ready, turn } = realtimeSocket(socket, signal, lost, preview);
  await ready;
  signal.throwIfAborted();
  return turn;
}
