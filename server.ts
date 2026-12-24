import { type Ctx, defineFacet, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { callerKey, Http, type HttpRequest, type HttpResponse, OwnerAccess } from "@earendil-works/pi-roam/v1/server";
import { DictateFailure, transcribe } from "./bridge.ts";
import { CAPTURE_PROCESSOR, MAX_BYTES, PCM_TYPE, SOURCE_HEADER, TRANSCRIBE } from "./shared.ts";
import { processor } from "./processor.ts";

const noStore = { "Cache-Control": "no-store" };
const response = (status: number, code: string): HttpResponse => ({ kind: "json", status, headers: noStore, value: { code } });
async function isOwner(ctx: Ctx): Promise<boolean> {
  const me = ctx.principal as PiRoamPrincipal | undefined;
  return me?.kind === "person" && (await ctx.get(OwnerAccess, { callerKey: callerKey(me) })).owner.value;
}

export default defineFacet((_host, self) => {
  let busy = false;
  self.contribute(Http, {
    scripts: [CAPTURE_PROCESSOR],
    routes: {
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
            const uid = process.getuid?.();
            if (uid === undefined) return response(503, "unavailable");
            const path = `${process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`}/pi-dictate.sock`;
            const transcript = await transcribe(path, clip, ctx.abortSignal ?? new AbortController().signal);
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
  return headers.get("origin") === request.origin && headers.get(SOURCE_HEADER) === "browser" &&
    headers.get("content-type") === PCM_TYPE && !headers.has("content-encoding");
}
