import { join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, type Ctx, defineFacet } from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { DictateFailure, transcribe } from "./bridge.ts";
import { cleanupTranscript, MAX_CLEANUP_CHARS } from "./cleanup.ts";
import { type BuiltinEngine, builtinEngine, contextTerms, type Recording } from "./engine.ts";
import { DEFAULT_BUILTIN_LANGUAGE, packFor } from "./languages.ts";
import { type ModelStore, modelStore } from "./model-store.ts";
import { dictatePlugin } from "./plugin.ts";
import { pcmBytes, recordingSeconds } from "./audio-limits.ts";
import { CAPTURE_PROCESSOR, CLEANUP, PCM_TYPE, TRANSCRIBE } from "./shared.ts";
import { processor } from "./processor.ts";
import { makeRealtimeServer } from "./realtime-server.ts";
import { transcribeMeta } from "./meta.ts";
import { transcribeOpenAI } from "./openai.ts";
import { browserSource, codeResponse as response, isOwner, selection, serveSettings } from "./settings-server.ts";

const noStore = { "Cache-Control": "no-store" };

export default defineFacet((host, self) => {
  let busy = false;
  function acquire(): (() => void) | undefined {
    if (busy) return;
    busy = true;
    return () => { busy = false; };
  }
  // Roam serves routes from a facet's plain values; the engine and the downloads belong to an object's attempt, which
  // an apply or a shutdown closes.
  let engine: BuiltinEngine | undefined;
  let models: ModelStore | undefined;
  const need = <T>(value: T | undefined): T => {
    if (value === undefined) throw new DictateFailure("unavailable");
    return value;
  };
  contribute(host, dictatePlugin.id("builtin"), (own) => {
    const runtime = own.registry(ServerRuntime);
    own.open(async () => {
      const store = modelStore({ directory: () => join(runtime.value.cacheDir, "jbcode.dictate", "models") });
      const opened = builtinEngine({ script: { thread: pluginFile("tinyasr/thread.js"), wasm: pluginFile("tinyasr/tinyasr-mt-relaxed.wasm") } });
      engine = opened;
      models = store;
      return { store, opened };
    }, ({ store, opened }) => {
      store.dispose();
      opened.dispose();
      if (engine === opened) engine = undefined;
      if (models === store) models = undefined;
    });
  });

  /** The files and options for one built-in recording; a missing model starts downloading. */
  function recording(language: string, prompt: string): Recording | "model_downloading" {
    const pack = packFor(language) ?? packFor(DEFAULT_BUILTIN_LANGUAGE)!;
    const store = need(models);
    const paths = store.paths(pack.id);
    if (!paths) {
      void store.download(pack.id).catch((error: Error) => console.error(`jbcode.dictate: model download failed: ${error.message}`));
      return "model_downloading";
    }
    return { ...paths, language: packFor(language) ? language : DEFAULT_BUILTIN_LANGUAGE, context: contextTerms(prompt) };
  }

  const realtime = makeRealtimeServer({ browserSource, acquire, engine: () => need(engine), recording });
  const settings = serveSettings(host, realtime.invalidate, () => need(models));
  self.contribute(Http, {
    sockets: realtime.sockets,
    maxPayload: realtime.maxPayload,
    scripts: [CAPTURE_PROCESSOR],
    routes: {
      ...settings,
      ...realtime.routes,
      [`GET ${CAPTURE_PROCESSOR}`]: {
        // Static code only: AudioWorklet.addModule cannot attach Roam’s Authorization header.
        public: true,
        handler: async () => ({
          kind: "html", body: processor,
          headers: { ...noStore, "Content-Type": "text/javascript; charset=utf-8" },
        }),
      },
      [`POST ${CLEANUP}`]: { handler: cleanup },
      [`POST ${TRANSCRIBE}`]: {
        handler: async (request, ctx) => {
          if (!isBrowserPost(request, PCM_TYPE) || !(await isOwner(ctx))) return response(403, "forbidden");
          const release = acquire();
          if (!release) return response(409, "busy");
          try {
            const initial = await selection(ctx);
            if (!initial) return response(503, "unavailable");
            const before = initial.selected.backend;
            if (before === "openai-realtime") return response(409, "mode_changed");
            const pieces: Uint8Array[] = [];
            for await (const piece of request.body(pcmBytes(recordingSeconds(before)))) pieces.push(piece);
            const clip = Buffer.concat(pieces);
            if (clip.length < 4 || clip.length % 2) return response(400, "invalid_audio");
            if (!(await isOwner(ctx))) return response(403, "forbidden");
            const current = await selection(ctx);
            if (!current) return response(503, "unavailable");
            const signal = ctx.abortSignal ?? new AbortController().signal;
            const { backend, language, prompt, token, removing, metaToken, metaRemoving, builtinLanguage } = current.selected;
            if (backend !== before) return response(409, "mode_changed");
            let transcript: string;
            if (backend === "builtin") {
              const options = recording(builtinLanguage, prompt);
              if (options === "model_downloading") return response(503, options);
              transcript = await need(engine).transcribe(options, clip, signal);
            } else if (backend !== "host") {
              const activeToken = backend === "meta" ? metaToken : token;
              const removalPending = backend === "meta" ? metaRemoving : removing;
              if (!activeToken || removalPending) return response(412, `${backend}_key_missing`);
              try {
                const secrets = await ctx.get(Secrets, {});
                transcript = await withSecret(secrets, { thing: current.thing, token: activeToken },
                  (bytes) => backend === "meta" ? transcribeMeta(bytes, clip, signal)
                    : transcribeOpenAI(bytes, clip, signal, { language, prompt }), ctx);
              } catch (error) {
                if (error instanceof DictateFailure) throw error;
                return response(424, `${backend}_key_unavailable`);
              }
            } else {
              const uid = process.getuid?.();
              if (uid === undefined) return response(503, "unavailable");
              const path = `${process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`}/pi-dictate.sock`;
              transcript = await transcribe(path, clip, signal);
            }
            return { kind: "json", value: { transcript }, headers: noStore };
          } catch (error) {
            if (!(error instanceof DictateFailure)) throw error; // Body length/transport errors belong to Roam.
            return failureResponse(error);
          } finally {
            release();
          }
        },
      },
    },
  });
});

/** Rewrites a finished transcript with the cleanup server; any failure leaves the browser its raw text. */
async function cleanup(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
  if (!isBrowserPost(request, "application/json") || !(await isOwner(ctx))) return response(403, "forbidden");
  // JSON may escape every character as six bytes.
  const input = await request.json(MAX_CLEANUP_CHARS * 6 + 32) as { transcript?: unknown } | null;
  const transcript = input?.transcript;
  if (typeof transcript !== "string" || !transcript.trim() || transcript.length > MAX_CLEANUP_CHARS) {
    return response(400, "invalid_transcript");
  }
  const current = await selection(ctx);
  if (!current) return response(503, "unavailable");
  const { cleanupLevel, cleanupUrl, cleanupModel, cleanupToken, cleanupRemoving, prompt } = current.selected;
  if (cleanupLevel === "off" || !cleanupToken || cleanupRemoving) return response(409, "cleanup_off");
  const options = { url: cleanupUrl, model: cleanupModel, level: cleanupLevel, terms: prompt };
  try {
    const secrets = await ctx.get(Secrets, {});
    const text = await withSecret(secrets, { thing: current.thing, token: cleanupToken },
      (key) => cleanupTranscript(key, transcript, options, ctx.abortSignal ?? new AbortController().signal), ctx);
    return { kind: "json", value: { transcript: text }, headers: noStore };
  } catch (error) {
    return error instanceof DictateFailure ? failureResponse(error) : response(424, "cleanup_key_unavailable");
  }
}

function failureResponse({ code }: DictateFailure) {
  return response({ unavailable: 503, busy: 409, timeout: 504, failed: 502 }[code], code);
}

function isBrowserPost(request: HttpRequest, type: string): boolean {
  // Browser credentialed writes must be same-origin and non-simple; no CORS is exposed.
  const headers = request.headers;
  return headers.get("origin") === request.origin && browserSource(request) && headers.get("content-type") === type;
}
