import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { BROWSER_SKIP, DESKTOP, ids, openPage, owner, PHONE, TEST_MODEL_PROVIDER, testModelProvider } from "@earendil-works/pi-roam/v1/testing";
import { DictateSettingsKind } from "../settings.ts";
import { readmeScheme, readmeShot } from "./readme-shot.ts";

// Deliberately outside the unit-test glob. From the repository root, with the Roam SDK installed:
// PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN=/path/to/chromium node --import @earendil-works/pi-roam/v1/testing/register --test test/realtime-browser-integration.ts
const root = fileURLToPath(new URL("../", import.meta.url));
const base = "/x/jbcode.dictate";
const editor = "[contenteditable=true]";
const draft = process.env.DICTATE_SHOT ? "Draft the release notes." : "Keep this draft.";
const preview = "[data-dictate-preview]";
const finalText = "Include the upgrade steps.";
const mic = (phase: string) => `[data-dictate-phase=${phase}]`;

// Runs only in Chromium. The oscillator feeds a private MediaStream, never the speaker. No physical
// microphone is opened; the app still loads its real AudioWorklet and does the real PCM conversion.
function installBrowserFixtures(base: string, editor: string) {
  const tracks: MediaStreamTrack[] = [];
  const clocks: AudioContext[] = [];
  navigator.mediaDevices.getUserMedia = async () => {
    const audio = new AudioContext();
    const source = audio.createOscillator();
    const stream = audio.createMediaStreamDestination();
    source.connect(stream);
    source.start();
    clocks.push(audio);
    tracks.push(...stream.stream.getAudioTracks());
    await audio.resume();
    return stream.stream;
  };

  class LocalRelay {
    readyState: number = WebSocket.OPEN;
    readonly bufferedAmount = 0;
    readonly controls: string[] = [];
    readonly frameSizes: number[] = [];
    nonzero = false;
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    onerror = null;
    onclose = null;
    message(value: object) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(value) })); }
    send(value: string | ArrayBuffer) {
      if (typeof value === "string") this.controls.push(value);
      else {
        this.frameSizes.push(value.byteLength);
        this.nonzero ||= new Int16Array(value).some((sample) => sample !== 0);
      }
    }
    close() { this.readyState = WebSocket.CLOSED; }
  }
  const sockets: LocalRelay[] = [];
  let tickets = 0;
  let clipRequests = 0;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin === location.origin && url.pathname === `${base}/realtime-ticket`) {
      tickets++;
      return Promise.resolve(Response.json({ url: `${base}/realtime?ticket=browser-fixture-${tickets}` }));
    }
    if (url.origin === location.origin && url.pathname === `${base}/transcribe`) clipRequests++;
    return nativeFetch(input, init);
  };
  const NativeSocket = window.WebSocket;
  window.WebSocket = new Proxy(NativeSocket, {
    construct(target, args) {
      const url = new URL(args[0], location.href);
      if (url.host !== location.host || url.pathname !== `${base}/realtime`) return Reflect.construct(target, args);
      const socket = new LocalRelay();
      sockets.push(socket);
      return socket;
    },
  });

  const draftChanges: string[] = [];
  const input = document.querySelector(editor)!;
  let lastDraft = input.textContent;
  const observe = new MutationObserver(() => {
    if (input.textContent === lastDraft) return;
    lastDraft = input.textContent;
    draftChanges.push(lastDraft ?? "");
  });
  observe.observe(input, { childList: true, characterData: true, subtree: true });
  Object.assign(window, { dictateFixture: {
    sockets, tracks, clocks, draftChanges,
    calls: () => ({ tickets, clipRequests, sockets: sockets.length }),
    async cleanup() {
      observe.disconnect();
      tracks.forEach((track) => track.stop());
      await Promise.all(clocks.map((audio) => audio.close()));
    },
  } });
}

// Pi Roam's own SSH plugin reports itself unavailable on Windows.
const unexpected = <T,>(errors: readonly T[]) =>
  errors.filter((entry) => (entry as { error?: { object?: string } }).error?.object !== "pi.ssh.access");

test("Chromium previews Realtime text separately and inserts only the final on Stop", { skip: BROWSER_SKIP, timeout: 60_000 }, async () => {
  const page = await openPage({ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP }, ctx);
  const { browser, server } = page;
  try {
    const pi = await server.host.root(async (call) => {
      const things = await call.get(Things, {});
      const settings = await call.get(OneThing, { kind: DictateSettingsKind.name });
      await until(settings.thing, Boolean, call);
      return things.pi({}, call);
    }, ctx);
    const provider = await testModelProvider(server, { workspace: pi, by: page.as, script: ["Unexpected composer submit"] }, ctx);
    const session = await server.host.root(async (call) => sessionOf((await makeWorkspace(
      await call.get(Things, {}), SessionWorkspace, {
        workspace: pi, name: "Dictate smoke test", by: { kind: "person", person: page.as.person },
        input: { model: { provider, model: ids.model("faux-1"), thinking: "off" }, shared: false },
      }, call,
    )).workspace), ctx);
    const preferences = {
      builtinMode: "realtime", builtinLanguage: "en",
      cleanupLevel: "clarity", cleanupUrl: "https://api.openai.com/v1", cleanupModel: "gpt-6-luna",
    };
    const select = async (backend: "openai-realtime" | "openai") => {
      const response = await fetch(`${page.origin}${base}/settings`, {
        method: "PUT", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: {
          authorization: `Bearer ${server.token(page.as)}`, origin: page.origin,
          "x-dictate-source": "browser", "content-type": "application/json",
        },
        body: JSON.stringify({ backend, model: "gpt-transcribe", language: "", prompt: "", ...preferences }),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.deepEqual(JSON.parse(body), {
        backend, model: "gpt-transcribe", language: "", prompt: "", ...preferences, hasKey: false, metaHasKey: false,
        removalPending: false, metaRemovalPending: false, cleanupHasKey: false, cleanupRemovalPending: false,
      });
    };
    await select("openai-realtime");
    // Even a regression in routing cannot send fixture audio to the disposable server or a provider.
    await browser.call("Network.enable");
    await browser.call("Network.setBlockedURLs", { urls: [
      `*${base}/transcribe*`, `*${base}/realtime*`, "*://api.openai.com/*", "*://api.meta.ai/*",
    ] });
    await readmeScheme(browser);
    await page.open(`/w/${pi}/${session}?app=pi.coding.app`);
    await browser.type(editor, draft);
    assert.equal(await browser.text(editor), draft);
    await browser.evaluate(`(${installBrowserFixtures.toString()})(${JSON.stringify(base)}, ${JSON.stringify(editor)})`);

    const fixture = "window.dictateFixture";
    const socket = (index: number) => `${fixture}.sockets[${index}]`;
    const receive = (index: number, event: object) => browser.evaluate(`${socket(index)}.message(${JSON.stringify(event)})`);
    const conversationEntries = () => server.host.root(async (call) => {
      const conversation = await call.get(AgentConversation, { session, conversation: ROOT_MAIN });
      assert.ok(conversation.entries, "The test can read conversation entries");
      return conversation.entries({ limit: 20 }, call);
    }, ctx);
    const callCounts = (tickets: number) => ({ tickets, clipRequests: 0, sockets: tickets });
    const checkDraft = async (text: string, changes: string[]) => {
      assert.equal(await browser.text(editor), text);
      assert.deepEqual(await browser.evaluate(`${fixture}.draftChanges`), changes);
    };
    const previewContains = (value: string) => browser.wait(
      `document.querySelector(${JSON.stringify(preview)})?.textContent.includes(${JSON.stringify(value)})`,
    );
    const previewGone = () => browser.wait(`!document.querySelector(${JSON.stringify(preview)})`);
    const composerWidth = () => browser.evaluate<number>(`document.querySelector(${JSON.stringify(editor)}).getBoundingClientRect().width`);
    const startLive = async (index: number) => {
      await browser.click(mic("idle"));
      await browser.wait(socket(index));
      assert.equal(await browser.evaluate(`${socket(index)}.frameSizes.length`), 0, "No PCM until the relay says ready");
      await receive(index, { type: "ready" });
      await browser.wait(`${socket(index)}.nonzero`);
      const frames = await browser.evaluate<number[]>(`${socket(index)}.frameSizes`);
      assert.equal(frames[0], 4_800, "A 100 ms worklet buffer becomes 24 kHz mono PCM16");
      assert.ok(frames.every((bytes) => bytes > 0 && bytes <= 16 * 1024 && bytes % 2 === 0), "Binary PCM16 frames");
      assert.deepEqual(await browser.evaluate(`${socket(index)}.controls`), [], "PCM is sent before Stop");
    };

    try {
      const before = await conversationEntries();
      await startLive(0);
      await previewGone();
      const desktopWidth = await composerWidth();
      const interim = "Mention the new keyboard shortcuts.";
      await receive(0, { type: "preview", transcript: interim });
      await previewContains(interim);
      /** The composer and what hangs under it, down to `bottom`'s lower edge. */
      const composerArea = (bottom: string) => `(() => {
        const field = document.querySelector(${JSON.stringify(editor)}).getBoundingClientRect();
        const end = document.querySelector(${JSON.stringify(bottom)}).getBoundingClientRect();
        const x = Math.max(0, field.left - 28);
        return { x, y: field.top - 28, width: Math.min(innerWidth - x, field.width + 56), height: end.bottom - field.top + 40 };
      })()`;
      await readmeShot(browser, "dictate", composerArea(preview));
      await checkDraft(draft, []);
      await browser.evaluate(`(() => {
        const field = document.querySelector(${JSON.stringify(editor)});
        field.focus();
        getSelection().selectAllChildren(field);
        getSelection().collapseToEnd();
      })()`);
      await browser.call("Input.insertText", { text: " Keep it short." });
      const edited = `${draft} Keep it short.`;
      await checkDraft(edited, [edited]);
      await receive(0, { type: "preview", transcript: "Revised preview <b>as text</b>." });
      await previewContains("Revised preview <b>as text</b>.");
      assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(preview)}).querySelector('b') !== null`), false);
      assert.equal(await composerWidth(), desktopWidth, "The preview does not narrow the composer");
      assert.equal(await browser.evaluate(`document.activeElement.matches(${JSON.stringify(editor)})`), true);
      await checkDraft(edited, [edited]);
      await browser.click(mic("recording"));
      await browser.wait(`${socket(0)}.controls.length > 0`);
      await receive(0, { type: "preview", transcript: "This preview arrived after Stop." });
      assert.equal(await browser.evaluate(`document.body.textContent.includes('This preview arrived after Stop.')`), false);
      await previewContains("Revised preview <b>as text</b>.");
      await checkDraft(edited, [edited]);
      assert.deepEqual(await browser.evaluate(`${socket(0)}.controls`), ['{"type":"stop"}']);
      assert.equal(await browser.evaluate(`${fixture}.tracks[0].readyState`), "ended", "Stop releases the microphone before final");
      await receive(0, { type: "final", transcript: ` ${finalText} ` });
      await browser.wait(`document.querySelector(${JSON.stringify(editor)}).textContent.includes(${JSON.stringify(finalText)})`);
      const inserted = `${edited} ${finalText}`;
      await checkDraft(inserted, [edited, inserted]);
      await previewGone();
      assert.deepEqual(await browser.evaluate(`${socket(0)}.controls`), ['{"type":"stop"}']);
      assert.equal(await browser.evaluate(`${socket(0)}.readyState`), 3);
      assert.deepEqual(await browser.evaluate(`${fixture}.calls()`), callCounts(1));

      await browser.size(PHONE);
      await browser.wait(`innerWidth === ${PHONE.width}`);
      await startLive(1);
      await previewGone();
      const phoneWidth = await composerWidth();
      await receive(1, { type: "preview", transcript: "Phone preview ".repeat(24) });
      await previewContains("Phone preview");
      assert.equal(await browser.evaluate(`(() => {
        const box = document.querySelector(${JSON.stringify(preview)}).getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
      })()`), true);
      assert.equal(await composerWidth(), phoneWidth);
      await browser.wait(`(() => {
        const words = document.querySelector(${JSON.stringify(`${preview} > div`)});
        return words && words.scrollHeight > words.clientHeight && words.scrollHeight - words.clientHeight - words.scrollTop <= 2;
      })()`);
      await checkDraft(inserted, [edited, inserted]);
      await browser.click('button[aria-label="Cancel realtime dictation"]');
      await browser.wait(`document.querySelector(${JSON.stringify(mic("idle"))}) && ${socket(1)}.readyState === 3`);
      assert.equal(await browser.evaluate(`${fixture}.tracks[1].readyState`), "ended");
      assert.deepEqual(await browser.evaluate(`${socket(1)}.controls`), [], "Cancel closes without committing");
      await previewGone();
      await receive(1, { type: "preview", transcript: "Cancelled preview" });
      await receive(1, { type: "final", transcript: "Cancelled result" });
      await previewGone();
      await checkDraft(inserted, [edited, inserted]);

      await startLive(2);
      await receive(2, { type: "preview", transcript: "This preview should vanish on failure." });
      await previewContains("vanish on failure");
      await receive(2, { type: "error", code: "unavailable" });
      await browser.wait(`document.querySelector(${JSON.stringify(mic("idle"))}) && ${socket(2)}.readyState === 3`);
      await previewGone();
      await checkDraft(inserted, [edited, inserted]);

      await startLive(3);
      await receive(3, { type: "preview", transcript: "This preview should vanish on pagehide." });
      await previewContains("vanish on pagehide");
      await browser.evaluate('window.dispatchEvent(new PageTransitionEvent("pagehide"))');
      await browser.wait(`document.querySelector(${JSON.stringify(mic("idle"))}) && ${socket(3)}.readyState === 3`);
      assert.deepEqual(await browser.evaluate(`${socket(3)}.controls`), []);
      await previewGone();
      await checkDraft(inserted, [edited, inserted]);

      await select("openai");
      await browser.click(mic("idle"));
      await browser.wait(`document.querySelector(${JSON.stringify(mic("recording"))}) && ${fixture}.clocks[4]?.currentTime > 0.3`);
      assert.deepEqual(await browser.evaluate(`${fixture}.calls()`), callCounts(4), "Clip mode sends no audio before Stop");
      await previewGone();
      await browser.evaluate('window.dispatchEvent(new PageTransitionEvent("pagehide"))');
      await browser.wait(`document.querySelector(${JSON.stringify(mic("idle"))})`);
      assert.equal(await browser.evaluate(`${fixture}.tracks[4].readyState`), "ended");
      assert.deepEqual(await browser.evaluate(`${fixture}.calls()`), callCounts(4), "Discarded clip never uploads");
      await checkDraft(inserted, [edited, inserted]);
      // With a cleanup key the final is rewritten before insertion and the spoken words stay copyable.
      // The route is answered here: nothing reaches a cleanup server.
      await select("openai-realtime");
      const saved = await fetch(`${page.origin}${base}/cleanup-key`, {
        method: "PUT", redirect: "error", signal: AbortSignal.timeout(5000), body: "test-cleanup-key",
        headers: {
          authorization: `Bearer ${server.token(page.as)}`, origin: page.origin,
          "x-dictate-source": "browser", "content-type": "text/plain; charset=utf-8",
        },
      });
      assert.equal(saved.status, 200);
      await browser.evaluate(`(() => {
        const next = window.fetch;
        window.dictateCleanups = [];
        window.fetch = (input, init) => {
          if (!String(input).endsWith(${JSON.stringify(`${base}/cleanup`)})) return next(input, init);
          window.dictateCleanups.push(JSON.parse(init.body).transcript);
          if (window.dictateCleanups.length > 1) return Promise.resolve(new Response("", { status: 502 }));
          return new Promise((resolve) => { window.dictateRelease = () => resolve(Response.json({ transcript: "Ship it on Thursday." })); });
        };
      })()`);
      const finish = async (index: number, transcript: string) => {
        await startLive(index);
        await browser.click(mic("recording"));
        await browser.wait(`${socket(index)}.controls.length > 0`);
        await receive(index, { type: "final", transcript });
      };
      const spoken = "um ship it friday no wait thursday";
      await finish(4, spoken);
      // Leaving the page during cleanup keeps the finished transcript.
      await browser.wait("window.dictateRelease");
      await browser.evaluate('window.dispatchEvent(new PageTransitionEvent("pagehide")); window.dictateRelease()');
      const copy = 'button[aria-label="Copy raw transcript"]';
      await browser.wait(`document.querySelector('${copy}')`);
      // The phone resize replaced the editor, so only its text is checked from here.
      const cleaned = `${inserted} Ship it on Thursday.`;
      assert.equal(await browser.text(editor), cleaned);
      assert.deepEqual(await browser.evaluate("window.dictateCleanups"), [spoken]);
      assert.equal(await browser.evaluate(`(() => {
        const box = document.querySelector('${copy}').getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
      })()`), true);
      await readmeShot(browser, "cleanup-composer", composerArea(copy));
      await browser.evaluate(`navigator.clipboard.writeText = (text) => { window.dictateCopied = text; return Promise.resolve(); }`);
      await browser.click(copy);
      await browser.wait(`window.dictateCopied === ${JSON.stringify(spoken)}`);
      // A new recording drops the previous raw text; a failed cleanup inserts what was said.
      await finish(5, "keep these words");
      const fallback = `${cleaned} keep these words`;
      await browser.wait(`document.body.textContent.includes("Cleanup failed. Inserted the raw transcript.")`);
      assert.equal(await browser.text(editor), fallback);
      assert.equal(await browser.evaluate(`document.querySelector('${copy}') === null`), true);
      assert.deepEqual(await conversationEntries(), before, "Dictation inserts into the draft but not the conversation");
      assert.deepEqual(browser.errors, []);
      assert.deepEqual(unexpected(server.errors), []);
    } finally {
      await browser.evaluate(`${fixture}.cleanup()`);
    }
  } finally {
    await page.close(ctx);
  }
});
