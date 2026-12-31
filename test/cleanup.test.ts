import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanupTranscript, type CleanupOptions } from "../cleanup.ts";
import { isCleanupUrl } from "../preferences.ts";

const key = new TextEncoder().encode("test-key");
const options: CleanupOptions = { url: "http://localhost:11434/v1/", model: "local", level: "light", terms: "TinyASR\n" };
const raw = "um can you uh rename the tiny a s r loader on friday no wait thursday";
const answer = (content: string, finish_reason = "stop") => Response.json({ choices: [{ message: { content }, finish_reason }] });
const clean = (respond: () => Response) =>
  cleanupTranscript(key, raw, options, new AbortController().signal, async () => respond());

test("sends the transcript as delimited text with the level and terms, and returns the edit", async () => {
  const requests: { url: string; body: any }[] = [];
  const text = await cleanupTranscript(key, raw, options, new AbortController().signal, async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return answer("<think>\nhm\n</think>\n<transcript>Can you rename the TinyASR loader on Thursday?</transcript>");
  });
  assert.equal(text, "Can you rename the TinyASR loader on Thursday?");
  const [{ url, body }] = requests as [typeof requests[number]];
  assert.equal(url, "http://localhost:11434/v1/chat/completions");
  assert.equal(body.reasoning_effort, "none");
  assert.match(body.messages[0].content, /own words[\s\S]*TinyASR$/);
  assert.equal(body.messages[1].content, `<transcript>\n${raw}\n</transcript>`);
});

test("asks again without the reasoning setting when the server rejects it", async () => {
  for (const status of [400, 422]) {
    const efforts: unknown[] = [];
    const text = await cleanupTranscript(key, raw, options, new AbortController().signal, async (_url, init) => {
      efforts.push(JSON.parse(String(init?.body)).reasoning_effort);
      return efforts.length === 1 ? new Response("", { status }) : answer("Rename it.");
    });
    assert.equal(text, "Rename it.");
    assert.deepEqual(efforts, ["none", undefined]);
  }
});

test("refuses an answer that should not replace the raw transcript", async () => {
  for (const respond of [
    () => answer("   "),
    () => answer("Sure! Here is how you rename a loader. ".repeat(10)),
    () => answer("Can you", "length"),
    () => Response.json({ choices: [] }),
    () => new Response("no", { status: 401 }),
  ]) await assert.rejects(clean(respond), { code: "failed" });
  await assert.rejects(clean(() => new Response("", { status: 429 })), { code: "busy" });
  await assert.rejects(clean(() => new Response("not json")), { code: "unavailable" });
});

test("a server URL is plain http or https", () => {
  assert(isCleanupUrl("http://localhost:11434/v1"));
  for (const url of ["ftp://x", "https://user:secret@x/v1", "https://x/v1?key=1", "https://x/v1?", "https://x/v1#", "https://x/v1 ", "api.openai.com"]) assert(!isCleanupUrl(url));
});
