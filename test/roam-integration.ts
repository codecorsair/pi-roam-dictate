import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, until } from "@earendil-works/pi-roam/v1";
import { OneThing, Things, WebSocket } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { BROWSER_SKIP, DESKTOP, openPage, owner, person, PHONE, targetPath, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { DictateSettingsKind } from "../settings.ts";
import { readmeScheme, readmeShot } from "./readme-shot.ts";

// Requires the Pi Roam SDK and its register hook; kept outside the repo's unit-test glob.
// From the repository root: node --import @earendil-works/pi-roam/v1/testing/register --test test/roam-integration.ts
const root = fileURLToPath(new URL("../", import.meta.url));
const openaiKey = "test-openai-key-not-a-credential";
const metaKey = "test-meta.key+not/a~credential==";
const cleanupKey = "gsk.test+cleanup/key";
const builtin = {
  builtinMode: "realtime", builtinLanguage: "en",
  cleanupLevel: "clarity", cleanupUrl: "https://api.openai.com/v1", cleanupModel: "gpt-6-luna",
};
const unconfigured = { backend: "builtin", model: "gpt-transcribe", language: "", prompt: "", ...builtin };
const defaults = { ...unconfigured, backend: "openai" };
const selection = { backend: "meta", model: "gpt-transcribe", language: "fr", prompt: "Example vocabulary", ...builtin };

function settingsBody(value: typeof selection): RequestInit {
  return { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function keyBody(value: string): RequestInit {
  return { method: "PUT", headers: { "content-type": "text/plain; charset=utf-8" }, body: value };
}

function expected(preferences: typeof selection, hasKey = false, metaHasKey = false) {
  return {
    ...preferences, hasKey, metaHasKey, removalPending: false, metaRemovalPending: false,
    cleanupHasKey: false, cleanupRemovalPending: false,
  };
}

// A freshly started SDK server can return before the file vault's singleton is ready.
async function waitForVault(server: TestServer) {
  await server.host.root(async (call) => {
    const vault = await call.get(OneThing, { kind: FileVaultKind.name });
    await until(vault.thing, Boolean, call);
  }, ctx);
}

// Pi Roam's own SSH plugin reports itself unavailable on Windows.
const unexpected = <T,>(errors: readonly T[]) =>
  errors.filter((entry) => (entry as { error?: { object?: string } }).error?.object !== "pi.ssh.access");

// Roam answers 413 and closes before the upload ends; macOS and Windows may then report the reset, not the answer.
const refusedLength = (upload: Promise<Response>) => upload.then(
  async (response) => { await response.body?.cancel(); return response.status; },
  (error) => { assert.match((error as { cause?: { code?: string } }).cause?.code ?? "", /^(EPIPE|ECONNRESET)$/); return 413; },
);

test("Dictate settings are owner-only, persist, and expose no credential material", { timeout: 90_000 }, async (t) => {
  let server = await testServer({ plugins: [root] }, ctx);
  try {
    await waitForVault(server);
    const by = await owner(server, ctx);
    const stranger = await person(server, { name: "Not the Pi owner" }, ctx);
    let ownerToken = server.token(by);
    const request = async (
      route: "settings" | "key" | "meta-key" | "cleanup" | "cleanup-key" | "transcribe" | "realtime-ticket" | "packs",
      init: RequestInit = {},
      options: { token?: string | null; origin?: string; browser?: boolean } = {},
    ) => {
      const origin = `http://127.0.0.1:${server.port}`;
      const headers = new Headers(init.headers);
      if (options.browser !== false) headers.set("x-dictate-source", "browser");
      if (options.token !== null) headers.set("authorization", `Bearer ${options.token ?? ownerToken}`);
      if (init.method) headers.set("origin", options.origin ?? origin);
      return fetch(`${origin}/x/jbcode.dictate/${route}`, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(5_000) });
    };
    const check = async (response: Response, status: number, value: object | string) => {
      const raw = await response.text();
      assert.equal(response.status, status, `${raw} ${JSON.stringify(server.errors)}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.ok(!raw.includes(openaiKey) && !raw.includes(metaKey) && !raw.includes(cleanupKey) && !raw.includes(ownerToken), "Response contains no key or sign-in token");
      // Exact fields also ensure opaque vault tokens (including any renamed credential fields) do not escape.
      assert.deepEqual(typeof value === "string" ? raw : JSON.parse(raw), value);
    };
    const forbidden = { code: "forbidden" };

    await check(await request("settings"), 200, expected(unconfigured));
    await check(await request("settings", settingsBody(defaults)), 200, expected(defaults));
    await check(await request("transcribe", {
      method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(4),
    }), 412, { code: "openai_key_missing" });
    const anonymous = await request("settings", {}, { token: null });
    await anonymous.body?.cancel();
    assert.equal(anonymous.status, 401);
    const strangerToken = server.token(stranger);
    await check(await request("settings", {}, { token: strangerToken }), 403, forbidden);
    await check(await request("settings", settingsBody(selection), { token: strangerToken }), 403, forbidden);
    // Roam itself denies a foreign Origin before the request reaches the plugin.
    await check(await request("settings", settingsBody(selection), { origin: "https://elsewhere.invalid" }), 403, "Forbidden");
    await check(await request("key", keyBody(openaiKey), { browser: false }), 403, forbidden);
    await check(await request("meta-key", keyBody(metaKey), { token: strangerToken }), 403, forbidden);
    await check(await request("settings"), 200, expected(defaults));

    await check(await request("settings", settingsBody(selection)), 200, expected(selection));
    await check(await request("settings", settingsBody({ ...defaults, model: "not-an-openai-model" })), 400, { code: "invalid_settings" });
    await check(await request("key", keyBody(openaiKey)), 200, expected(selection, true));
    await check(await request("meta-key", keyBody(metaKey)), 200, expected(selection, true, true));
    await check(await request("settings"), 200, expected(selection, true, true));
    await check(await request("key", { method: "DELETE" }, { token: strangerToken }), 403, forbidden);
    await check(await request("meta-key", { method: "DELETE" }, { origin: "https://elsewhere.invalid" }), 403, "Forbidden");

    server = await server.restart(ctx);
    ownerToken = server.token(by);
    await check(await request("settings"), 200, expected(selection, true, true));
    await check(await request("key", { method: "DELETE" }), 200, expected(selection, false, true));

    server = await server.restart(ctx);
    ownerToken = server.token(by);
    await check(await request("settings"), 200, expected(selection, false, true));
    await check(await request("key", keyBody(openaiKey)), 200, expected(selection, true, true));
    await check(await request("meta-key", { method: "DELETE" }), 200, expected(selection, true, false));
    await check(await request("settings"), 200, expected(selection, true, false));

    server = await server.restart(ctx);
    ownerToken = server.token(by);
    await check(await request("settings"), 200, expected(selection, true, false));
    const openai = { ...selection, backend: "openai" };
    await check(await request("settings", settingsBody(openai)), 200, expected(openai, true, false));
    const fetchLoopback = globalThis.fetch;
    const requests: RequestInit[] = [];
    // Prove the retained OpenAI key still decrypts after deleting Meta and restarting. A synthetic
    // silent PCM fixture exercises the public route; no request can leave the disposable server.
    t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === `http://127.0.0.1:${server.port}`) return fetchLoopback(input, init);
      if (url.href === "https://api.openai.com/v1/chat/completions") {
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${cleanupKey}`);
        return Promise.resolve(Response.json({ choices: [{ message: { content: "The draft." }, finish_reason: "stop" }] }));
      }
      assert.equal(url.href, "https://api.openai.com/v1/audio/transcriptions");
      requests.push(init ?? {});
      return Promise.resolve(Response.json({ text: "Offline provider test" }));
    });
    const pcm = Buffer.alloc(24_000 * 2 * 300);
    pcm.writeInt16LE(-123, 0);
    pcm.writeInt16LE(789, pcm.length - 2);
    const recording = (body: BodyInit) => request("transcribe", {
      method: "POST", headers: { "content-type": "application/octet-stream" }, body,
    });
    await check(await recording(pcm), 200, { transcript: "Offline provider test" });
    assert.equal(await refusedLength(recording(new Uint8Array(pcm.length + 2))), 413);
    assert.equal(requests.length, 1);
    assert.equal(new Headers(requests[0]?.headers).get("authorization"), `Bearer ${openaiKey}`);
    const form = requests[0]?.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get("model"), openai.model);
    assert.equal(form.get("language"), null);
    assert.deepEqual(form.getAll("languages[]"), [openai.language]);
    assert.equal(form.get("prompt"), openai.prompt);
    const file = form.get("file");
    assert.ok(file instanceof File);
    const wav = Buffer.from(await file.arrayBuffer());
    assert.equal(wav.readUInt32LE(24), 24_000);
    assert.equal(wav.readUInt32LE(40), pcm.length);
    assert.deepEqual(wav.subarray(44), pcm);

    for (const backend of ["host", "meta"]) {
      await check(await request("settings", settingsBody({ ...defaults, backend })), 200, expected({ ...defaults, backend }, true));
      assert.equal(await refusedLength(recording(new Uint8Array(24_000 * 2 * 60 + 2))), 413, `${backend} still caps uploaded clips at one minute`);
    }
    assert.equal(requests.length, 1, "Rejected clips never reach the provider");

    // Cleanup: off without its own key, then sent to the configured server; a new URL forgets the key.
    const clean = () => request("cleanup", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transcript: "um the draft" }),
    });
    const current = { ...defaults, backend: "meta" };
    await check(await clean(), 409, { code: "cleanup_off" });
    await check(await request("cleanup-key", keyBody(cleanupKey)), 200, { ...expected(current, true), cleanupHasKey: true });
    await check(await clean(), 200, { transcript: "The draft." });
    const moved = { ...current, cleanupUrl: "http://127.0.0.1:9/v1" };
    await check(await request("settings", settingsBody(moved)), 200, expected(moved, true));
    await check(await clean(), 409, { code: "cleanup_off" });
    assert.deepEqual(unexpected(server.errors), []);
  } finally {
    await server.close(ctx);
  }
});

test("Realtime requires opt-in, same-origin ownership, and one-use socket admission", { timeout: 25_000 }, async () => {
  const server = await testServer({ plugins: [root] }, ctx);
  try {
    await waitForVault(server);
    const by = await owner(server, ctx);
    const stranger = await person(server, { name: "Not the Pi owner" }, ctx);
    const { token } = await server.host.root(async (call) => (await call.get(SignIns, {})).issue({
      person: by.person, name: by.name, provider: "dictate-test", subject: "owner", label: "test", kind: "browser",
    }, call), ctx);
    const origin = `http://127.0.0.1:${server.port}`;
    const request = (path: string, init: RequestInit, authenticated = token, sourceOrigin = origin) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${authenticated}`);
      headers.set("origin", sourceOrigin);
      headers.set("x-dictate-source", "browser");
      return fetch(`${origin}/x/jbcode.dictate/${path}`, { ...init, headers, signal: AbortSignal.timeout(5_000) });
    };
    const ticket = (auth = token, sourceOrigin = origin) => request("realtime-ticket", { method: "POST" }, auth, sourceOrigin);
    const expectStatus = async (response: Response, status: number) => {
      await response.body?.cancel();
      assert.equal(response.status, status);
    };
    await expectStatus(await ticket(server.token(stranger)), 403);
    await expectStatus(await ticket(token, "https://elsewhere.invalid"), 403);
    await expectStatus(await request("settings", settingsBody(defaults)), 200);
    await expectStatus(await ticket(), 409);
    await expectStatus(await request("settings", settingsBody({ ...defaults, backend: "openai-realtime" })), 200);
    await expectStatus(await request("transcribe", {
      method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(4),
    }), 409);
    await expectStatus(await ticket(), 412);
    await expectStatus(await request("key", keyBody(openaiKey)), 200);
    const issued = await ticket();
    assert.equal(issued.status, 200);
    assert.equal(issued.headers.get("cache-control"), "no-store");
    const { url } = await issued.json() as { url: string };
    assert.match(url, /^\/x\/jbcode\.dictate\/realtime\?/);
    assert.ok(!url.includes(token) && !url.includes(openaiKey));
    // Change mode and remove the key before attaching. This exercises stale tickets with no OpenAI socket or audio.
    await expectStatus(await request("settings", settingsBody(defaults)), 200);
    await expectStatus(await request("key", { method: "DELETE" }), 200);
    const address = new URL(url, origin);
    address.protocol = "ws:";
    const received = await new Promise<unknown>((resolve, reject) => {
      const socket = new WebSocket(address, { origin, handshakeTimeout: 3_000 });
      const timeout = setTimeout(() => { socket.terminate(); reject(new Error("No reply to stale ticket")); }, 4_000);
      socket.on("error", reject);
      socket.once("message", (data: Buffer) => {
        try { resolve(JSON.parse(data.toString())); } catch (error) { reject(error); }
      });
      socket.once("close", () => { clearTimeout(timeout); reject(new Error("Socket closed without a reply")); });
    });
    assert.deepEqual(received, { type: "error", code: "mode_changed" });
    const replay = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(address, { origin, handshakeTimeout: 3_000 });
      socket.on("error", reject);
      socket.once("open", () => { socket.terminate(); reject(new Error("Ticket replay admitted")); });
      socket.once("unexpected-response", (_req: unknown, response: IncomingMessage) => { response.resume(); resolve(response.statusCode ?? 0); });
    });
    assert.equal(replay, 401);
    assert.deepEqual(unexpected(server.errors), []);
  } finally {
    await server.close(ctx);
  }
});

test("Dictate preferences and both credential controls work at desktop and phone widths", { skip: BROWSER_SKIP, timeout: 45_000 }, async () => {
  const page = await openPage({ plugins: [root], as: owner, viewport: DESKTOP }, ctx);
  try {
    const path = await page.server.host.root(async (call) => {
      const workspace = await (await call.get(Things, {})).pi({}, call);
      const single = await call.get(OneThing, { kind: DictateSettingsKind.name });
      const thing = await until(single.thing, Boolean, call);
      return targetPath([workspace], { kind: "thing", thing, workspace }, { kind: "settings" });
    }, ctx);
    const { browser } = page;
    await readmeScheme(browser);
    await page.open(path);
    const form = "[data-dictate-settings]";
    const keyForm = (provider: string) => `${form} form[aria-label="${provider} API key"]`;
    const password = (provider: string) => `${keyForm(provider)} input[type=password]`;
    const see = (text: string) => browser.wait(`document.querySelector('${form}')?.textContent.includes(${JSON.stringify(text)})`);
    await see("TinyASR");
    const processing = `${form} [aria-label="Browser audio processing"] [data-choice="on"]`;
    await browser.click(processing);
    await browser.wait(`document.querySelector('${processing}')?.getAttribute('aria-pressed') === 'true'`);
    assert.equal(await browser.evaluate("localStorage.getItem('jbcode.dictate.audio-processing')"), "on");
    assert.equal(await browser.evaluate("innerWidth"), DESKTOP.width);
    const absent = async (provider: string) =>
      assert.equal(await browser.evaluate(`document.querySelector('${keyForm(provider)}')`), null, `${provider} key is hidden`);
    await absent("OpenAI");
    await absent("Meta");
    // All language packs, a page at a time, narrowed by search. Nothing here downloads.
    const rows = (count: number) => browser.wait(`document.querySelectorAll('${form} [data-dictate-pack]').length === ${count}`);
    const button = (name: string) => browser.evaluate(`Array.from(document.querySelectorAll('${form} button'))
      .find((each) => each.textContent.trim() === ${JSON.stringify(name)}).click()`);
    await browser.wait(`document.querySelector('${form}')?.textContent.includes("None downloaded yet.")`);
    await button("Show all languages");
    await rows(8);
    await see("Page 1 of 5");
    await button("Next");
    await see("Page 2 of 5");
    await browser.type(`${form} input[aria-label="Search languages"]`, "french");
    await rows(1);
    await see("French, German");
    await button("Show downloaded only");
    await rows(0);
    const segment = (group: string, choice: string) => `${form} [aria-label="${group}"] [data-choice="${choice}"]`;
    const pressed = (group: string, choice: string) =>
      browser.wait(`document.querySelector('${segment(group, choice)}')?.getAttribute('aria-pressed') === 'true'`);
    const choose = async (group: string, choice: string) => {
      await browser.click(segment(group, choice));
      await pressed(group, choice);
      await see("Dictate settings saved."); // picking saves
    };
    await choose("Provider", "openai");
    await choose("Mode", "realtime");
    await absent("Meta");
    await waitForVault(page.server);
    await browser.type(password("OpenAI"), openaiKey);
    await browser.click(`${keyForm("OpenAI")} button[type=submit]`);
    await see("OpenAI API key saved.");

    await browser.size(PHONE);
    await page.open(path);
    await see("gpt-live-transcribe");
    assert.equal(await browser.evaluate("innerWidth"), PHONE.width);
    await pressed("Provider", "openai");
    await pressed("Mode", "realtime");
    const blankAndFits = async (provider: string) => assert.equal(await browser.evaluate(`(() => {
      const input = document.querySelector('${password(provider)}');
      const box = input?.getBoundingClientRect();
      return input?.value === '' && box.width > 0 && box.left >= 0 && box.right <= innerWidth;
    })()`), true, `${provider} key field is blank and fits the phone viewport`);
    await blankAndFits("OpenAI");
    await choose("Provider", "meta");
    await absent("OpenAI");
    await blankAndFits("Meta");
    await browser.type(password("Meta"), metaKey);
    await browser.click(`${keyForm("Meta")} button[type=submit]`);
    await see("Meta API key saved.");
    assert.equal(await browser.evaluate(`document.querySelector('${password("Meta")}').value`), "");
    await choose("Provider", "openai");
    await see("OpenAI API key saved.");
    await browser.click(`${keyForm("OpenAI")} button[type=button]`);
    await see("OpenAI API key removed.");
    await choose("Provider", "meta");
    await see("Meta API key saved.");
    // Cleanup: its own key turns it on; the server settings are tucked away.
    const cleanup = `${form} [data-dictate-cleanup]`;
    await see("Save an API key to clean up transcripts.");
    await browser.type(password("Cleanup"), cleanupKey);
    await browser.click(`${keyForm("Cleanup")} button[type=submit]`);
    await see("Cleanup API key saved.");
    await pressed("Cleanup", "clarity");
    await see("Cleanup uses it too.");
    await choose("Cleanup", "light");
    await browser.evaluate(`document.querySelector('${cleanup} summary').click()`);
    assert.equal(await browser.evaluate(`(() => {
      const boxes = [...document.querySelectorAll('${cleanup} input')].map((input) => input.getBoundingClientRect());
      return boxes.length === 3 && boxes.every((box) => box.width > 0 && box.left >= 0 && box.right <= innerWidth);
    })()`), true);
    await browser.size(DESKTOP);
    await choose("Cleanup", "clarity");
    await readmeShot(browser, "cleanup-settings", `(() => {
      const section = document.querySelector('${cleanup}');
      section.scrollIntoView({ block: "center" });
      const box = section.getBoundingClientRect();
      return { x: box.left - 16, y: box.top - 16, width: box.width + 32, height: box.height + 32 };
    })()`);
    assert.deepEqual(browser.errors, []);
    assert.deepEqual(unexpected(page.server.errors), []);
  } finally {
    await page.close(ctx);
  }
});
