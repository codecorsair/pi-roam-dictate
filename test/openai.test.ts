import assert from "node:assert/strict";
import { test } from "node:test";
import { DictateFailure } from "../bridge.ts";
import { transcribeOpenAI } from "../openai.ts";
import { OPENAI_MODELS, type OpenAIModel } from "../preferences.ts";

const token = "fake-token-not-a-real-key";
const key = new TextEncoder().encode(token);
const clip = Uint8Array.of(0xff, 0xff, 0x34, 0x12);
const signal = new AbortController().signal;
const encoder = new TextEncoder();

function failure(code: DictateFailure["code"]) {
  return (error: unknown) => {
    assert.ok(error instanceof DictateFailure);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("posts only a bounded mono 24 kHz PCM16 WAV to the fixed endpoint and rejects redirects", async () => {
  let upload: Request | undefined;
  const fetcher: typeof fetch = async (url, init) => {
    upload = new Request(url, init);
    return Response.json({ text: "Déjà vu 🎙" });
  };
  assert.equal(await transcribeOpenAI(key, clip, signal, undefined, fetcher), "Déjà vu 🎙");
  assert.ok(upload);
  assert.equal(upload.url, "https://api.openai.com/v1/audio/transcriptions");
  assert.equal(upload.method, "POST");
  assert.equal(upload.redirect, "error");
  assert.equal(upload.headers.get("authorization"), `Bearer ${token}`);
  const form = await upload.formData();
  assert.deepEqual([...form.keys()].sort(), ["file", "model", "response_format"]);
  assert.equal(form.get("model"), "gpt-4o-mini-transcribe");
  assert.equal(form.get("response_format"), "json");
  const file = form.get("file");
  assert.ok(file instanceof File);
  assert.equal(file.type, "audio/wav");
  assert.equal(file.name, "dictation.wav");
  const wav = Buffer.from(await file.arrayBuffer());
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt32LE(28), 48_000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), clip.length);
  assert.deepEqual(wav.subarray(44), Buffer.from(clip));
});

test("sends only nonempty language and prompt fields and accepts an empty transcript", async () => {
  const cases = [
    { language: "de", prompt: "Earendil, Pi Roam" },
    { language: "", prompt: "🎙".repeat(250) },
    { language: "en", prompt: "" },
    { language: "", prompt: "" },
  ];
  for (const options of cases) {
    let form: FormData | undefined;
    const fetcher: typeof fetch = async (_url, init) => {
      form = init?.body as FormData;
      return Response.json({ text: "" });
    };
    assert.equal(await transcribeOpenAI(key, clip, signal, options, fetcher), "");
    assert.ok(form);
    assert.equal(form.get("language"), options.language || null);
    assert.equal(form.get("prompt"), options.prompt || null);
  }
});

test("uses each supported clip model without changing transport", async () => {
  for (const model of OPENAI_MODELS) {
    const fetcher: typeof fetch = async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/audio/transcriptions");
      assert.equal((init?.body as FormData).get("model"), model);
      return Response.json({ text: model });
    };
    assert.equal(await transcribeOpenAI(key, clip, signal, { model, language: "", prompt: "" }, fetcher), model);
  }
});

test("invalid inputs and an already-aborted caller never reach the transport", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return Response.json({ text: "unexpected" }); };
  for (const size of [0, 2, 5, 24_000 * 2 * 60 + 2]) {
    await assert.rejects(transcribeOpenAI(key, new Uint8Array(size), signal, undefined, fetcher), failure("failed"));
  }
  for (const invalid of [new Uint8Array(), encoder.encode(`${token}\n`)]) {
    await assert.rejects(transcribeOpenAI(invalid, clip, signal, undefined, fetcher), failure("unavailable"));
  }
  for (const language of ["EN", "jpn", "de\n"]) {
    await assert.rejects(transcribeOpenAI(key, clip, signal, { language, prompt: "" }, fetcher), failure("failed"));
  }
  await assert.rejects(transcribeOpenAI(key, clip, signal, { language: "", prompt: "🎙".repeat(251) }, fetcher), failure("failed"));
  await assert.rejects(transcribeOpenAI(key, clip, AbortSignal.abort(token), undefined, fetcher), failure("timeout"));
  await assert.rejects(transcribeOpenAI(key, clip, signal, { model: "gpt-live-transcribe" as OpenAIModel, language: "", prompt: "" }, fetcher), failure("failed"));
  assert.equal(calls, 0);
});

test("provider status and network failures return redacted codes without consuming error bodies", async () => {
  for (const [status, code] of [[302, "failed"], [401, "failed"], [429, "busy"], [503, "unavailable"]] as const) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(token)); },
      cancel() { cancelled = true; },
    });
    const fetcher: typeof fetch = async () => new Response(body, { status });
    await assert.rejects(transcribeOpenAI(key, clip, signal, undefined, fetcher), failure(code));
    assert.equal(cancelled, true);
  }
  const fetcher: typeof fetch = async () => { throw new Error(token); };
  await assert.rejects(transcribeOpenAI(key, clip, signal, undefined, fetcher), failure("unavailable"));
});

test("caps streamed response bytes even with a short advertised Content-Length", { timeout: 2000 }, async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024));
      controller.enqueue(encoder.encode(token));
    },
    cancel() { cancelled = true; },
  });
  const fetcher: typeof fetch = async () => new Response(body, { headers: { "Content-Length": "4" } });
  await assert.rejects(transcribeOpenAI(key, clip, signal, undefined, fetcher), failure("failed"));
  assert.equal(cancelled, true);
});

test("rejects invalid UTF-8, malformed JSON, missing text and over-limit transcripts", async () => {
  for (const body of [token, '{"text":false}', '{}', Uint8Array.of(0xff),
    JSON.stringify({ text: "a".repeat(16 * 1024 + 1) }),
    JSON.stringify({ text: "界".repeat(12 * 1024) }),
  ]) {
    const fetcher: typeof fetch = async () => new Response(body);
    await assert.rejects(transcribeOpenAI(key, clip, signal, undefined, fetcher), failure("failed"));
  }
});

test("caller cancellation aborts the fetch and cancels a body stalled mid-response", { timeout: 2000 }, async () => {
  const controller = new AbortController();
  let providerSignal: AbortSignal | null | undefined;
  let cancelled = false;
  const body = new ReadableStream({
    start(stream) { stream.enqueue(encoder.encode('{"text":"')); },
    cancel() { cancelled = true; },
  });
  const fetcher: typeof fetch = async (_url, init) => {
    providerSignal = init?.signal;
    return new Response(body);
  };
  const result = transcribeOpenAI(key, clip, controller.signal, undefined, fetcher);
  await Promise.resolve();
  assert.equal(body.locked, true);
  controller.abort(new Error(token));
  await assert.rejects(result, failure("timeout"));
  assert.equal(providerSignal?.aborted, true);
  assert.equal(cancelled, true);
});

test("deadline rejects a stalled transport and discards any late provider body", { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let providerSignal: AbortSignal | null | undefined;
  let respond!: (response: Response) => void;
  const fetcher: typeof fetch = (_url, init) => {
    providerSignal = init?.signal;
    return new Promise((resolve) => { respond = resolve; });
  };
  const result = transcribeOpenAI(key, clip, signal, undefined, fetcher);
  t.mock.timers.tick(149_999);
  assert.equal(providerSignal?.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(result, failure("timeout"));
  assert.equal(providerSignal?.aborted, true);
  let cancelled = false;
  respond(new Response(new ReadableStream({
    start(stream) { stream.enqueue(encoder.encode('{"text":"late"}')); },
    cancel() { cancelled = true; },
  })));
  await Promise.resolve();
  assert.equal(cancelled, true);
});
