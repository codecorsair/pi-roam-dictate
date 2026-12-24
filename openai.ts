import { DictateFailure } from "./bridge.ts";
import { DEFAULT_OPENAI_MODEL, isLanguage, isOpenAIModel, MAX_PROMPT_LENGTH, type OpenAIModel } from "./preferences.ts";

const ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
const RATE = 24_000;
const MAX_PCM_BYTES = RATE * 2 * 60; // Same 60-second limit as the browser upload.
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_BYTES = 32 * 1024; // Same transcript byte limit as the socket bridge.
const MAX_TRANSCRIPT_CHARS = 16 * 1024;
const TIMEOUT_MS = 150_000;

function wav(clip: Uint8Array): Blob {
  const bytes = new Uint8Array(44 + clip.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt chunk
  view.setUint32(16, 16, true); // PCM format chunk length
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true); // bytes per frame
  view.setUint16(34, 16, true); // bits per sample
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, clip.byteLength, true);
  bytes.set(clip, 44);
  return new Blob([bytes], { type: "audio/wav" });
}

async function readTranscript(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<string> {
  if (!body) throw new DictateFailure("failed");
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - length) throw new DictateFailure("failed");
      bytes.set(value, length);
      length += value.byteLength;
    }
    const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    const transcript: unknown = response?.text;
    if (typeof transcript !== "string" || transcript.length > MAX_TRANSCRIPT_CHARS ||
        Buffer.byteLength(transcript) > MAX_TRANSCRIPT_BYTES) throw new DictateFailure("failed");
    return transcript;
  } catch {
    // Parse/transport errors can contain provider data. Do not retain their details.
    throw new DictateFailure(signal.aborted ? "timeout" : "failed");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function transcribeOpenAI(
  key: Uint8Array,
  clip: Uint8Array,
  signal: AbortSignal,
  options?: { language: string; prompt: string; model?: OpenAIModel },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  if (signal.aborted) throw new DictateFailure("timeout");
  if (clip.byteLength < 4 || clip.byteLength > MAX_PCM_BYTES || clip.byteLength % 2) throw new DictateFailure("failed");
  if (!key.byteLength || key.byteLength > 4096 || key.some((byte) => byte < 0x21 || byte > 0x7e)) {
    throw new DictateFailure("unavailable");
  }

  const { language = "", prompt = "", model = DEFAULT_OPENAI_MODEL } = options ?? {};
  if (!isOpenAIModel(model) || !isLanguage(language) || prompt.length > MAX_PROMPT_LENGTH) throw new DictateFailure("failed");

  const controller = new AbortController();
  const abort = () => controller.abort();
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new DictateFailure("timeout")), { once: true });
  });
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, TIMEOUT_MS);
  try {
    return await Promise.race([cancelled, request()]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }

  async function request(): Promise<string> {
    let res: Response;
    try {
      const form = new FormData();
      form.set("model", model);
      form.set("response_format", "json");
      if (language) form.set("language", language);
      if (prompt) form.set("prompt", prompt);
      form.set("file", wav(clip), "dictation.wav");
      res = await fetcher(ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${new TextDecoder().decode(key)}` },
        body: form,
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      throw new DictateFailure(controller.signal.aborted ? "timeout" : "unavailable");
    }
    if (controller.signal.aborted || !res.ok || res.redirected) {
      void res.body?.cancel().catch(() => {});
      if (controller.signal.aborted) throw new DictateFailure("timeout");
      throw new DictateFailure(res.status === 429 ? "busy" : res.status >= 500 ? "unavailable" : "failed");
    }
    return readTranscript(res.body, controller.signal);
  }
}
