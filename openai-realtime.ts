import { DictateFailure } from "./bridge.ts";
import { isLanguage, MAX_PROMPT_LENGTH, MAX_REALTIME_PREVIEW_CHARS } from "./preferences.ts";

const ENDPOINT = "wss://api.openai.com/v1/realtime?intent=transcription";
const RATE = 24_000;
const MAX_PCM_BYTES = RATE * 2 * 60;
const MAX_FRAME_BYTES = 24 * 1024; // Input bound; split into smaller upstream append messages.
const CHUNK_BYTES = RATE * 2 * 80 / 1_000;
const MAX_BUFFERED_BYTES = 128 * 1024;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_EVENTS = 4096;
const MAX_PRE_ACK_RESULTS = 8;
const MAX_TRANSCRIPT_BYTES = 32 * 1024;
const MAX_TRANSCRIPT_CHARS = 16 * 1024;
const OPEN_TIMEOUT_MS = 10_000;
const UPDATE_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 10_000;
const RECORDING_TIMEOUT_MS = 75_000;
const FINAL_TIMEOUT_MS = 45_000;
const PREVIEW_INTERVAL_MS = 100;

export interface OpenAIRealtimeTurn {
  append(frame: Uint8Array): void;
  finish(): Promise<string>;
  close(): void;
  /** Resolves only for a failure; explicit cancellation and a successful finish leave it pending. */
  readonly failed: Promise<DictateFailure>;
}

export interface OpenAIRealtimeSocketOptions {
  headers: { Authorization: string };
  followRedirects: false;
  handshakeTimeout: number;
  maxPayload: number;
}

// Roam's server WebSocket implements this contract; keeping the constructor at
// the relay boundary lets the adapter tests run without loading the Roam SDK.
export interface OpenAIRealtimeSocket {
  readonly bufferedAmount: number;
  send(data: string): void;
  terminate(): void;
  on(event: "message", listener: (data: unknown, isBinary?: boolean) => void): unknown;
  on(event: "error" | "close", listener: () => void): unknown;
  off(event: "message", listener: (data: unknown, isBinary?: boolean) => void): unknown;
  off(event: "error" | "close", listener: () => void): unknown;
}

export type OpenAIRealtimeSocketFactory = (url: string, options: OpenAIRealtimeSocketOptions) => OpenAIRealtimeSocket;

type Failure = DictateFailure["code"];
type Phase = "created" | "updated" | "audio" | "final" | "done";
type Result = { transcript: string } | { code: Failure };
const ignoreSocketError = () => {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isItemId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && Buffer.byteLength(value) <= 128;
}

function providerFailure(error: unknown): Failure {
  if (!isRecord(error)) return "failed";
  if (error.code === "rate_limit_exceeded" || error.type === "rate_limit_error") return "busy";
  switch (error.code ?? error.type) {
    case "invalid_api_key": case "insufficient_quota": case "model_not_found":
    case "permission_denied": case "server_error": case "authentication_error":
      return "unavailable";
    default:
      return "failed";
  }
}

/** One transcription-only session, with exactly one manual input boundary. */
export async function openOpenAIRealtime(
  key: Uint8Array,
  signal: AbortSignal,
  { language, prompt }: { language: string; prompt: string },
  createSocket: OpenAIRealtimeSocketFactory,
  onPreview?: (transcript: string) => void,
): Promise<OpenAIRealtimeTurn> {
  if (signal.aborted) throw new DictateFailure("timeout");
  if (!key.byteLength || key.byteLength > 4096 || key.some((byte) => byte < 0x21 || byte > 0x7e)) {
    throw new DictateFailure("unavailable");
  }
  if (!isLanguage(language) || typeof prompt !== "string" || prompt.length > MAX_PROMPT_LENGTH ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) throw new DictateFailure("failed");

  let socket: OpenAIRealtimeSocket;
  try {
    socket = createSocket(ENDPOINT, {
      headers: { Authorization: `Bearer ${new TextDecoder().decode(key)}` },
      followRedirects: false,
      handshakeTimeout: OPEN_TIMEOUT_MS,
      maxPayload: MAX_EVENT_BYTES,
    });
  } catch {
    throw new DictateFailure("unavailable");
  }

  return new Promise((ready, rejectReady) => {
    const { promise: failed, resolve: reportFailure } = Promise.withResolvers<DictateFailure>();
    const { promise: final, resolve: resolveFinal, reject: rejectFinal } = Promise.withResolvers<string>();
    // A failure may occur before the caller asks for the final.
    void final.catch(() => {});
    const preAck = new Map<string, Result>();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let phase: Phase = "created";
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let recordingDeadline: ReturnType<typeof setTimeout> | undefined;
    let pcmBytes = 0;
    let eventCount = 0;
    let committedItem: string | undefined;
    let terminalError: DictateFailure | undefined;
    let previewItem: string | undefined;
    let previewText = "";
    let previewTimer: ReturnType<typeof setTimeout> | undefined;

    function discardPreview() {
      clearTimeout(previewTimer);
      previewTimer = undefined;
      previewItem = undefined;
      previewText = "";
    }

    function acceptDelta(event: Record<string, unknown>) {
      if (!onPreview || phase !== "audio" || !pcmBytes || !isItemId(event.item_id) ||
          (event.content_index !== undefined && event.content_index !== 0) ||
          typeof event.delta !== "string" || !event.delta ||
          (previewItem !== undefined && event.item_id !== previewItem) ||
          previewText.length === MAX_REALTIME_PREVIEW_CHARS) return;

      // Lock previews to their first valid item. Only commit acknowledgements
      // select the authoritative item; a wrong preview cannot affect the final.
      previewItem = event.item_id;
      previewText += event.delta.slice(0, MAX_REALTIME_PREVIEW_CHARS - previewText.length);
      previewTimer ??= setTimeout(() => {
        previewTimer = undefined;
        if (phase !== "audio") return;
        // A delta (or the cap) can split a surrogate pair. Retain the prefix
        // for aggregation, but don't send the dangling half in a snapshot.
        const snapshot = previewText.replace(/[\uD800-\uDBFF]$/, "");
        if (snapshot) {
          try { onPreview(snapshot); } catch { /* Preview delivery is best effort. */ }
        }
      }, PREVIEW_INTERVAL_MS);
    }

    function end(result: Result, report = true) {
      if (phase === "done") return;
      const opening = phase === "created" || phase === "updated";
      phase = "done";
      clearTimeout(deadline);
      clearTimeout(recordingDeadline);
      discardPreview();
      preAck.clear();
      signal.removeEventListener("abort", abort);
      socket.off("message", message);
      socket.off("close", peerClose);
      // ws can asynchronously emit error then close after terminate(), notably
      // when cancelling an upgrade. Leave only a stateless error sink attached.
      socket.on("error", ignoreSocketError);
      socket.off("error", peerError);
      try { socket.terminate(); } catch { /* Do not expose transport details. */ }
      if ("code" in result) {
        terminalError = new DictateFailure(result.code);
        if (report) reportFailure(terminalError);
        if (opening) rejectReady(terminalError);
        rejectFinal(terminalError);
      } else {
        resolveFinal(result.transcript);
      }
    }

    function abort() { end({ code: "timeout" }, false); }
    function peerError() { end({ code: "unavailable" }); }
    function peerClose() { end({ code: phase === "created" || phase === "updated" ? "unavailable" : "failed" }); }
    function timeout() { end({ code: "timeout" }); }
    function arm(ms: number) {
      clearTimeout(deadline);
      deadline = setTimeout(timeout, ms);
    }

    function send(event: object) {
      const data = JSON.stringify(event);
      if (socket.bufferedAmount + Buffer.byteLength(data) > MAX_BUFFERED_BYTES) {
        end({ code: "busy" });
        return;
      }
      try { socket.send(data); } catch { end({ code: "unavailable" }); }
    }

    function append(frame: Uint8Array) {
      if (phase !== "audio") throw terminalError ?? new DictateFailure("failed");
      if (!frame.byteLength || frame.byteLength % 2 || frame.byteLength > MAX_FRAME_BYTES ||
          frame.byteLength > MAX_PCM_BYTES - pcmBytes) {
        end({ code: "failed" });
        throw terminalError;
      }
      pcmBytes += frame.byteLength;
      for (let offset = 0; offset < frame.byteLength; offset += CHUNK_BYTES) {
        const audio = Buffer.from(frame.subarray(offset, offset + CHUNK_BYTES)).toString("base64");
        send({ type: "input_audio_buffer.append", audio });
        if (terminalError) throw terminalError;
      }
      arm(IDLE_TIMEOUT_MS);
    }

    function finish() {
      if (phase === "audio") {
        if (!pcmBytes) end({ code: "failed" });
        else {
          phase = "final";
          discardPreview();
          clearTimeout(recordingDeadline);
          arm(FINAL_TIMEOUT_MS);
          send({ type: "input_audio_buffer.commit" });
        }
      }
      return final;
    }

    function message(raw: unknown, isBinary?: boolean) {
      if (phase === "done") return;
      if (++eventCount > MAX_EVENTS || isBinary || !(typeof raw === "string" || raw instanceof Uint8Array) ||
          (typeof raw === "string" ? raw.length > MAX_EVENT_BYTES || Buffer.byteLength(raw) > MAX_EVENT_BYTES
            : raw.byteLength > MAX_EVENT_BYTES)) return end({ code: "failed" });
      let event: unknown;
      try { event = JSON.parse(typeof raw === "string" ? raw : decoder.decode(raw)); }
      catch { return end({ code: "failed" }); }
      if (!isRecord(event) || typeof event.type !== "string") return end({ code: "failed" });
      if (event.type === "error") return end({ code: providerFailure(event.error) });

      if (phase === "created" && event.type === "session.created") {
        phase = "updated";
        arm(UPDATE_TIMEOUT_MS);
        send({ type: "session.update", session: {
          type: "transcription",
          audio: { input: {
            format: { type: "audio/pcm", rate: RATE },
            transcription: {
              model: "gpt-live-transcribe",
              ...(language ? { languages: [language] } : {}),
              ...(prompt ? { prompt } : {}),
            },
            turn_detection: null,
          } },
        } });
        return;
      }
      if (phase === "updated" && event.type === "session.updated") {
        phase = "audio";
        arm(IDLE_TIMEOUT_MS);
        recordingDeadline = setTimeout(timeout, RECORDING_TIMEOUT_MS);
        ready({ append, finish, close: () => end({ code: "failed" }, false), failed });
        return;
      }
      if (event.type === "conversation.item.input_audio_transcription.delta") {
        acceptDelta(event);
        return;
      }
      if (phase !== "final") return;

      if (event.type === "input_audio_buffer.committed") {
        if (!isItemId(event.item_id)) return end({ code: "failed" });
        if (committedItem !== undefined) {
          if (event.item_id !== committedItem) end({ code: "failed" });
          return;
        }
        committedItem = event.item_id;
        const result = preAck.get(committedItem);
        preAck.clear();
        if (result) end(result);
        return;
      }
      if (event.type !== "conversation.item.input_audio_transcription.completed" &&
          event.type !== "conversation.item.input_audio_transcription.failed") return;
      // The single input part is 0; observed providers may omit its index.
      if (!isItemId(event.item_id) || (event.content_index !== undefined && event.content_index !== 0) ||
          (committedItem !== undefined && event.item_id !== committedItem)) return;

      let result: Result;
      if (event.type.endsWith(".failed")) result = { code: providerFailure(event.error) };
      else if (typeof event.transcript !== "string" || event.transcript.length > MAX_TRANSCRIPT_CHARS ||
          Buffer.byteLength(event.transcript) > MAX_TRANSCRIPT_BYTES) result = { code: "failed" };
      else result = { transcript: event.transcript };
      if (event.item_id === committedItem) return end(result);
      if (preAck.has(event.item_id)) return;
      if (preAck.size >= MAX_PRE_ACK_RESULTS) return end({ code: "failed" });
      preAck.set(event.item_id, result);
    }

    socket.on("error", peerError);
    socket.on("close", peerClose);
    socket.on("message", message);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else arm(OPEN_TIMEOUT_MS);
  });
}
