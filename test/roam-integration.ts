import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, until } from "@earendil-works/pi-roam/v1";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { BROWSER_SKIP, DESKTOP, openPage, owner, person, PHONE, targetPath, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { DictateSettingsKind } from "../settings.ts";

// Requires the Pi Roam SDK and its register hook; kept outside the repo's unit-test glob.
// From roam-plugins/dictate: node --import @earendil-works/pi-roam/v1/testing/register --test test/roam-integration.ts
const root = fileURLToPath(new URL("../", import.meta.url));
const openaiKey = "test-openai-key-not-a-credential";
const metaKey = "test-meta.key+not/a~credential==";
const original = { backend: "host", model: "gpt-4o-mini-transcribe", language: "", prompt: "" };
const selection = { backend: "meta", model: "whisper-1", language: "fr", prompt: "Example vocabulary" };

function settingsBody(value: typeof selection): RequestInit {
  return { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function keyBody(value: string): RequestInit {
  return { method: "PUT", headers: { "content-type": "text/plain; charset=utf-8" }, body: value };
}

function expected(preferences: typeof selection, hasKey = false, metaHasKey = false) {
  return { ...preferences, hasKey, metaHasKey, removalPending: false, metaRemovalPending: false };
}

// A freshly started SDK server can return before the file vault's singleton is ready.
async function waitForVault(server: TestServer) {
  await server.host.root(async (call) => {
    const vault = await call.get(OneThing, { kind: FileVaultKind.name });
    await until(vault.thing, Boolean, call);
  }, ctx);
}

test("Dictate settings are owner-only, persist, and expose no credential material", { timeout: 90_000 }, async (t) => {
  let server = await testServer({ plugins: [root] }, ctx);
  try {
    await waitForVault(server);
    const by = await owner(server, ctx);
    const stranger = await person(server, { name: "Not the Pi owner" }, ctx);
    let ownerToken = server.token(by);
    const request = async (
      route: "settings" | "key" | "meta-key" | "transcribe",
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
      assert.ok(!raw.includes(openaiKey) && !raw.includes(metaKey) && !raw.includes(ownerToken), "Response contains no key or sign-in token");
      // Exact fields also ensure opaque vault tokens (including any renamed credential fields) do not escape.
      assert.deepEqual(typeof value === "string" ? raw : JSON.parse(raw), value);
    };
    const forbidden = { code: "forbidden" };

    await check(await request("settings"), 200, expected(original));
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
    await check(await request("settings"), 200, expected(original));

    await check(await request("settings", settingsBody(selection)), 200, expected(selection));
    await check(await request("settings", settingsBody({ ...original, model: "not-an-openai-model" })), 400, { code: "invalid_settings" });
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
      assert.equal(url.href, "https://api.openai.com/v1/audio/transcriptions");
      requests.push(init ?? {});
      return Promise.resolve(Response.json({ text: "Offline provider test" }));
    });
    await check(await request("transcribe", {
      method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(4),
    }), 200, { transcript: "Offline provider test" });
    assert.equal(requests.length, 1);
    assert.equal(new Headers(requests[0]?.headers).get("authorization"), `Bearer ${openaiKey}`);
    const form = requests[0]?.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get("model"), openai.model);
    assert.equal(form.get("language"), openai.language);
    assert.equal(form.get("prompt"), openai.prompt);
    assert.deepEqual(server.errors, []);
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
    await page.open(path);
    const form = "[data-dictate-settings]";
    const keyForm = (provider: string) => `${form} form[aria-label="${provider} API key"]`;
    const password = (provider: string) => `${keyForm(provider)} input[type=password]`;
    const see = (text: string) => browser.wait(`document.querySelector('${form}')?.textContent.includes(${JSON.stringify(text)})`);
    await see("gpt-4o-mini-transcribe");
    assert.equal(await browser.evaluate("innerWidth"), DESKTOP.width);
    const picker = async (name: string) => {
      const id = await browser.evaluate<string | null>(`Array.from(document.querySelectorAll('${form} label'))
        .find((label) => label.textContent === ${JSON.stringify(name)})?.control?.id ?? null`);
      assert.ok(id, `${name} has a labeled control`);
      return `[id=${JSON.stringify(id)}]`;
    };
    for (const [name, value] of [["Transcription backend", "meta"], ["OpenAI model", "whisper-1"]]) {
      await browser.click(await picker(name));
      await browser.click(`[data-pick-option="${value}"]`);
    }
    await browser.click(`${form} form[aria-label="Transcription settings"] button[type=submit]`);
    await see("Dictate settings saved.");
    await waitForVault(page.server);
    await browser.type(password("OpenAI"), openaiKey);
    await browser.click(`${keyForm("OpenAI")} button[type=submit]`);
    await see("OpenAI API key saved.");

    await browser.size(PHONE);
    await page.open(path);
    await see("whisper-1");
    assert.equal(await browser.evaluate("innerWidth"), PHONE.width);
    const backend = await picker("Transcription backend");
    assert.equal(await browser.evaluate(`document.querySelector('${backend}')?.textContent.trim()`), "Meta");
    for (const provider of ["OpenAI", "Meta"]) {
      assert.equal(await browser.evaluate(`(() => {
        const input = document.querySelector('${password(provider)}');
        const box = input?.getBoundingClientRect();
        return input?.value === '' && box.width > 0 && box.left >= 0 && box.right <= innerWidth;
      })()`), true, `${provider} key field is blank and fits the phone viewport`);
    }
    await browser.type(password("Meta"), metaKey);
    await browser.click(`${keyForm("Meta")} button[type=submit]`);
    await see("Meta API key saved.");
    assert.equal(await browser.evaluate(`document.querySelector('${password("Meta")}').value`), "");
    await browser.click(`${keyForm("OpenAI")} button[type=button]`);
    await see("OpenAI API key removed.");
    await see("Meta API key saved.");
    assert.deepEqual(browser.errors, []);
    assert.deepEqual(page.server.errors, []);
  } finally {
    await page.close(ctx);
  }
});
