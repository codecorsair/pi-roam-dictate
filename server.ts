import { defineFacet } from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { DictateFailure, transcribe } from "./bridge.ts";
import { CAPTURE_PROCESSOR, MAX_BYTES, PCM_TYPE, TRANSCRIBE } from "./shared.ts";
import { processor } from "./processor.ts";
import { transcribeMeta } from "./meta.ts";
import { transcribeOpenAI } from "./openai.ts";
import { browserSource, codeResponse as response, isOwner, selection, serveSettings } from "./settings-server.ts";

const noStore = { "Cache-Control": "no-store" };

export default defineFacet((host, self) => {
  const settings = serveSettings(host);
  let busy = false;
  self.contribute(Http, {
    scripts: [CAPTURE_PROCESSOR],
    routes: {
      ...settings,
      [`GET ${CAPTURE_PROCESSOR}`]: {
        // Static code only: AudioWorklet.addModule cannot attach Roam’s Authorization header.
        public: true,
        handler: async () => ({
          kind: "html", body: processor,
          headers: { ...noStore, "Content-Type": "text/javascript; charset=utf-8" },
        }),
      },
      [`POST ${TRANSCRIBE}`]: {
        handler: async (request, ctx) => {
          if (!isBrowserUpload(request) || !(await isOwner(ctx))) return response(403, "forbidden");
          if (busy) return response(409, "busy");
          busy = true;
          try {
            const pieces: Uint8Array[] = [];
            for await (const piece of request.body(MAX_BYTES)) pieces.push(piece);
            const clip = Buffer.concat(pieces);
            if (clip.length < 4 || clip.length % 2) return response(400, "invalid_audio");
            if (!(await isOwner(ctx))) return response(403, "forbidden");
            const current = await selection(ctx);
            if (!current) return response(503, "unavailable");
            const signal = ctx.abortSignal ?? new AbortController().signal;
            const { backend, model, language, prompt, token, removing, metaToken, metaRemoving } = current.selected;
            let transcript: string;
            if (backend !== "host") {
              const activeToken = backend === "meta" ? metaToken : token;
              const removalPending = backend === "meta" ? metaRemoving : removing;
              if (!activeToken || removalPending) return response(412, `${backend}_key_missing`);
              try {
                const secrets = await ctx.get(Secrets, {});
                transcript = await withSecret(secrets, { thing: current.thing, token: activeToken },
                  (bytes) => backend === "meta" ? transcribeMeta(bytes, clip, signal)
                    : transcribeOpenAI(bytes, clip, signal, { model, language, prompt }), ctx);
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
            return response({ unavailable: 503, busy: 409, timeout: 504, failed: 502 }[error.code], error.code);
          } finally {
            busy = false;
          }
        },
      },
    },
  });
});

function isBrowserUpload(request: HttpRequest): boolean {
  // Browser credentialed writes must be same-origin and non-simple; no CORS is exposed.
  const headers = request.headers;
  return headers.get("origin") === request.origin && browserSource(request) && headers.get("content-type") === PCM_TYPE;
}
