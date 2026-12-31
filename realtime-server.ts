import { createHash } from "node:crypto";
import { type Ctx, type PiRoamPrincipal, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { callerKey, type HttpRequest, type HttpResponse, type HttpSocket, OwnerAccess, WebSocket } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { pcmBytes, recordingSeconds } from "./audio-limits.ts";
import { DictateFailure } from "./bridge.ts";
import type { BuiltinEngine, Recording } from "./engine.ts";
import { openOpenAIRealtime, type OpenAIRealtimeSocketFactory, type OpenAIRealtimeTurn } from "./openai-realtime.ts";
import { codeResponse, isOwner, selection } from "./settings-server.ts";
import { MAX_REALTIME_PREVIEW_CHARS } from "./preferences.ts";
import { MAX_KEY_LENGTH, REALTIME_FRAME_BYTES, REALTIME_SOCKET, REALTIME_TICKET } from "./shared.ts";

const SETUP_MS = 15_000;
const STOP_GRACE_S = 5; // Stop has transit grace; the audio itself is still capped.
const FINAL_MS = { "openai-realtime": 30_000, builtin: 125_000 }; // a slow host may still be decoding a long recording
const ACCESS_CHECK_MS = 1_000;
const PREVIEW_RETRY_MS = 100;
const TICKET_PARAM = "pi-roam-token"; // Roam SignIns.urlToken admission parameter.
const TICKET_TTL_MS = 60_000;
const MAX_PENDING_TICKETS = 64;
const MAX_BROWSER_OUTPUT = 128 * 1024;
const noStore = { "Cache-Control": "no-store" };

type Failure = DictateFailure["code"] | "forbidden" | "invalid_protocol" | "invalid_audio" | "mode_changed" | "openai_key_missing" | "openai_key_unavailable" | "model_downloading";
type Invalidation = "mode_changed" | "openai_key_unavailable";
type Terminal = { type: "error"; code: Failure } | { type: "final"; transcript: string };
type Person = Extract<PiRoamPrincipal, { kind: "person" }>;
type Turn = Pick<OpenAIRealtimeTurn, "append" | "finish" | "close"> & { failed: Promise<{ code: DictateFailure["code"] }> };
type SignedInPerson = Person & { signIn: NonNullable<Person["signIn"]> };

function signedIn(ctx: Ctx): SignedInPerson | undefined {
  const principal = ctx.principal as PiRoamPrincipal | undefined;
  if (principal?.kind === "person" && principal.signIn) return { ...principal, signIn: principal.signIn };
}

type Selected = NonNullable<Awaited<ReturnType<typeof selection>>>["selected"];
type LiveBackend = keyof typeof FINAL_MS;

/** The backend that hears these settings' audio as it is recorded, if one does. */
function liveBackend({ backend, builtinMode }: Selected): LiveBackend | undefined {
  if (backend === "openai-realtime" || (backend === "builtin" && builtinMode === "realtime")) return backend;
}

function sameOrigin(request: HttpRequest): boolean {
  return request.headers.get("origin") === request.origin;
}

export function makeRealtimeServer({ browserSource, acquire, createSocket = upstreamSocket, engine, recording }: {
  browserSource: (request: HttpRequest) => boolean;
  acquire: () => (() => void) | undefined;
  createSocket?: OpenAIRealtimeSocketFactory;
  engine: () => Pick<BuiltinEngine, "live">;
  recording: (language: string, prompt: string) => Recording | "model_downloading";
}) {
  // Roam can also authenticate sockets with a normal bearer. Require evidence
  // of our own ticket mint, without keeping the ticket itself in this facet.
  let invalidateActive: ((code: Invalidation) => void) | undefined;
  const pending = new Map<string, { signIn: SignedInPerson["signIn"]; origin: string; expires: number }>();
  function ticketId(query: URLSearchParams): string | undefined {
    const [token, duplicate] = query.getAll(TICKET_PARAM);
    if (duplicate !== undefined || !token || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) return;
    return createHash("sha256").update(token).digest("hex");
  }

  function consume(request: HttpRequest, person: SignedInPerson): boolean {
    const id = ticketId(request.query);
    if (!id) return false;
    const admission = pending.get(id);
    if (!admission || admission.signIn !== person.signIn || admission.origin !== request.origin) return false;
    pending.delete(id);
    return admission.expires > Date.now();
  }

  async function ticket(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
    const person = signedIn(ctx);
    try {
      if (!person || !sameOrigin(request) || !browserSource(request) || !(await isOwner(ctx))) {
        return codeResponse(403, "forbidden");
      }
      const current = await selection(ctx);
      if (!current) return codeResponse(503, "unavailable");
      const live = liveBackend(current.selected);
      if (!live) return codeResponse(409, "mode_changed");
      if (live === "openai-realtime") {
        if (!current.selected.token || current.selected.removing) return codeResponse(412, "openai_key_missing");
      } else {
        const options = recording(current.selected.builtinLanguage, current.selected.prompt);
        if (options === "model_downloading") return codeResponse(503, options);
      }
      const signIns = await ctx.get(SignIns, {});
      const value = await signIns.urlToken({ signIn: person.signIn, path: REALTIME_SOCKET }, ctx);
      const url = new URL(value.url, request.origin);
      const id = ticketId(url.searchParams);
      if (!id || url.origin !== request.origin || url.pathname !== REALTIME_SOCKET) return codeResponse(503, "unavailable");
      const now = Date.now();
      for (const [key, admission] of pending) if (admission.expires <= now) pending.delete(key);
      if (pending.size >= MAX_PENDING_TICKETS) return codeResponse(409, "busy");
      pending.set(id, { signIn: person.signIn, origin: request.origin, expires: now + TICKET_TTL_MS });
      return { kind: "json", value, headers: noStore };
    } catch {
      return codeResponse(503, "unavailable");
    }
  }

  const attach: HttpSocket = async (socket, request, ctx) => {
    const person = signedIn(ctx);
    const { promise: done, resolve: settled } = Promise.withResolvers<void>();
    const controller = new AbortController();
    const call = withAbortSignal(controller.signal, ctx);
    let phase: "opening" | "audio" | "finalizing" | "done" = "opening";
    let release: (() => void) | undefined;
    let upstream: Turn | undefined;
    let totalBytes = 0;
    let maxBytes = 0;
    let finalMs = FINAL_MS["openai-realtime"];
    let deadline = setTimeout(() => fail("timeout"), SETUP_MS);
    let poll: ReturnType<typeof setTimeout> | undefined;
    let checkAccess: (() => Promise<Failure | undefined>) | undefined;

    let pendingPreview: string | undefined;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    let previewBusy = false;

    function send(
      value: Terminal | { type: "ready" } | { type: "preview"; transcript: string },
      onPreviewSent?: (sent: boolean) => void,
    ): boolean {
      if (socket.readyState !== socket.OPEN) return false;
      // Don't stack previews in the socket's send buffer. One bounded preview
      // leaves room under the output cap even for a maximally escaped final.
      if (value.type === "preview" && socket.bufferedAmount !== 0) return false;
      const text = JSON.stringify(value);
      if (socket.bufferedAmount + Buffer.byteLength(text) > MAX_BROWSER_OUTPUT) return false;
      try {
        socket.send(text, (error?: Error) => {
          if (onPreviewSent) onPreviewSent(!error);
          else if (error) cancelled();
        });
        return true;
      } catch {
        return false;
      }
    }

    function clearPreview() {
      clearTimeout(previewTimer);
      previewTimer = undefined;
      pendingPreview = undefined;
    }

    function retryPreview() {
      if (phase !== "audio" || pendingPreview === undefined || previewTimer !== undefined) return;
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        void flushPreview();
      }, PREVIEW_RETRY_MS);
    }

    async function flushPreview() {
      if (phase !== "audio" || pendingPreview === undefined || previewBusy || previewTimer !== undefined) return;
      if (socket.bufferedAmount !== 0) return retryPreview();
      previewBusy = true;
      try {
        // The owner watch and periodic check also cover silence. Like final
        // delivery, each preview needs fresh access immediately before sending.
        const denied = await checkAccess!();
        if (phase !== "audio" || pendingPreview === undefined) return;
        if (denied) return fail(denied);
        const transcript = pendingPreview;
        pendingPreview = undefined;
        const sent = await new Promise<boolean>((resolve) => {
          if (!send({ type: "preview", transcript }, resolve)) resolve(false);
        });
        if (!sent && phase === "audio") pendingPreview ??= transcript;
      } catch {
        if (phase === "audio") fail("unavailable");
      } finally {
        previewBusy = false;
        retryPreview();
      }
    }

    function preview(transcript: string) {
      if (phase !== "audio") return;
      pendingPreview = transcript;
      void flushPreview();
    }

    function end(value?: Terminal) {
      if (phase === "done") return;
      phase = "done";
      clearPreview();
      clearTimeout(deadline);
      clearTimeout(poll);
      ctx.abortSignal?.removeEventListener("abort", cancelled);
      socket.off("message", message);
      socket.off("error", cancelled);
      socket.off("close", cancelled);
      controller.abort();
      upstream?.close();
      if (invalidateActive === fail) invalidateActive = undefined;
      release?.();
      settled();
      if (!value || !send(value)) {
        socket.terminate();
        return;
      }
      // ws sends queued data before its close frame; do not keep a nonresponsive browser indefinitely.
      const reap = setTimeout(() => socket.terminate(), 1_000);
      reap.unref();
      socket.once("close", () => clearTimeout(reap));
      socket.close(value.type === "final" ? 1000 : 1008);
    }

    function fail(code: Failure) { end({ type: "error", code }); }
    function cancelled() {
      if (phase === "done") socket.terminate();
      else end();
    }

    function resetDeadline(ms: number) {
      clearTimeout(deadline);
      deadline = setTimeout(() => fail("timeout"), ms);
    }

    function message(data: unknown, binary: boolean) {
      if (phase === "done") return;
      if (phase !== "audio" || !upstream || !Buffer.isBuffer(data)) return fail("invalid_protocol");
      if (!binary) {
        // One exact command, allowing only JSON whitespace around its tokens. No extra/duplicate fields.
        if (data.byteLength > 64 || !/^[ \t\r\n]*\{[ \t\r\n]*"type"[ \t\r\n]*:[ \t\r\n]*"stop"[ \t\r\n]*\}[ \t\r\n]*$/.test(data.toString())) {
          return fail("invalid_protocol");
        }
        if (!totalBytes) return fail("invalid_audio");
        phase = "finalizing";
        clearPreview();
        resetDeadline(finalMs);
        void finish(upstream);
        return;
      }
      if (data.byteLength === 0 || data.byteLength % 2 || data.byteLength > REALTIME_FRAME_BYTES ||
          totalBytes + data.byteLength > maxBytes) return fail("invalid_audio");
      totalBytes += data.byteLength;
      try {
        upstream.append(data); // Synchronous; the adapter bounds its upstream send buffer, no relay queue.
      } catch (error) {
        fail(failureOf(error));
      }
    }

    async function finish(turn: Turn) {
      try {
        const deniedBeforeCommit = await checkAccess!();
        if (controller.signal.aborted) return;
        if (deniedBeforeCommit) return fail(deniedBeforeCommit);
        const transcript = await turn.finish();
        if (controller.signal.aborted) return;
        const denied = await checkAccess!();
        if (denied) fail(denied);
        else end({ type: "final", transcript });
      } catch (error) {
        fail(failureOf(error));
      }
    }

    async function verifyPeriodically() {
      if (controller.signal.aborted) return;
      try {
        const denied = await checkAccess!();
        if (denied) fail(denied);
        else if (!controller.signal.aborted) poll = setTimeout(() => { void verifyPeriodically(); }, ACCESS_CHECK_MS);
      } catch {
        fail("unavailable");
      }
    }

    async function open() {
      try {
        if (!person || !sameOrigin(request) || !consume(request, person) || !(await isOwner(ctx))) return fail("forbidden");
        if (controller.signal.aborted) return;
        release = acquire();
        if (!release) return fail("busy");
        invalidateActive = fail;

        const ownerAccess = await ctx.get(OwnerAccess, { callerKey: callerKey(person) });
        const ownerWatch = await ownerAccess.owner.watch(call);
        if (!ownerWatch.value) return fail("forbidden");
        ownerWatch.start(async (change) => {
          if (change.kind === "failed" || !change.value || change.retired) fail("forbidden");
        });
        void ownerWatch.closed.then(() => fail("forbidden"));

        const signIns = await ctx.get(SignIns, {});
        // Plugin sockets aren't Chord links: SignIns.revoke won't close ours. Check the live row even before dialing.
        const signedInNow = async (): Promise<boolean> => {
          let after: string | undefined;
          // Bounded scan; exceptionally many newer sessions may require a fresh sign-in (fail closed).
          for (let page = 0; page < 8; page++) {
            const result = await signIns.rows.ofPersonByLastUse.page({ person: person.person }, 100, call, after === undefined ? undefined : { after });
            if (result.items.some((row) => row.signIn === person.signIn)) return true;
            after = result.next;
            if (!after) break;
          }
          return false;
        };
        if (!(await signedInNow())) return fail("forbidden");
        const initial = await selection(ctx);
        if (!initial) return fail("unavailable");
        const live = liveBackend(initial.selected);
        if (!live) return fail("mode_changed");
        const { thing, selected: { token, removing, language, prompt, builtinLanguage } } = initial;
        const openAI = live === "openai-realtime";
        if (openAI && (!token || removing)) return fail("openai_key_missing");
        const seconds = recordingSeconds(live);
        maxBytes = pcmBytes(seconds);
        finalMs = FINAL_MS[live];
        checkAccess = async () => {
          if (!ownerAccess.owner.value) return "forbidden";
          const current = await selection(ctx);
          if (!current || current.thing !== thing) return "unavailable";
          if (liveBackend(current.selected) !== live) return "mode_changed";
          if (openAI) {
            if (current.selected.token !== token || current.selected.removing) return "openai_key_unavailable";
          } else if (current.selected.builtinLanguage !== builtinLanguage) return "mode_changed";
          if (!(await signedInNow()) || !ownerAccess.owner.value) return "forbidden";
        };
        if (controller.signal.aborted) return;
        poll = setTimeout(() => { void verifyPeriodically(); }, ACCESS_CHECK_MS);

        if (openAI) {
          const secrets = await ctx.get(Secrets, {});
          const loading = await withSecret(secrets, { thing, token }, (bytes) => {
            if (controller.signal.aborted || !usableKey(bytes)) return;
            // The adapter constructs its authenticated socket synchronously. Wipe bytes without waiting for readiness.
            return { opening: openOpenAIRealtime(bytes, controller.signal, { language, prompt }, createSocket, preview) };
          }, call).catch(() => undefined);
          if (!loading) return fail("openai_key_unavailable");
          upstream = await loading.opening;
        } else {
          const options = recording(builtinLanguage, prompt);
          if (options === "model_downloading") return fail(options);
          // Long recordings outgrow the preview: show the newest text.
          upstream = await engine().live(options, controller.signal,
            (transcript) => preview(transcript.slice(-MAX_REALTIME_PREVIEW_CHARS)));
        }
        if (controller.signal.aborted) { upstream.close(); return; }
        void upstream.failed.then(({ code }) => fail(code));
        const denied = await checkAccess();
        if (denied) return fail(denied);
        if (controller.signal.aborted) return;
        phase = "audio";
        resetDeadline((seconds + STOP_GRACE_S) * 1_000);
        if (!send({ type: "ready" })) cancelled();
      } catch (error) {
        fail(failureOf(error));
      }
    }

    socket.on("message", message);
    socket.once("close", cancelled);
    socket.once("error", cancelled);
    ctx.abortSignal?.addEventListener("abort", cancelled, { once: true });
    if (ctx.abortSignal?.aborted || socket.readyState !== socket.OPEN) cancelled();
    else void open();
    await done;
  };

  return {
    routes: { [`POST ${REALTIME_TICKET}`]: { handler: ticket } }, sockets: { [REALTIME_SOCKET]: attach }, maxPayload: REALTIME_FRAME_BYTES,
    invalidate: (code: Invalidation) => invalidateActive?.(code),
  };
}

function failureOf(error: unknown): Failure {
  return error instanceof DictateFailure ? error.code : "unavailable";
}

function usableKey(bytes: Uint8Array): boolean {
  return !!bytes.byteLength && bytes.byteLength <= MAX_KEY_LENGTH && bytes.every((byte) =>
    (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) || byte === 45 || byte === 95);
}

const upstreamSocket: OpenAIRealtimeSocketFactory = (url, options) => new WebSocket(url, { ...options, perMessageDeflate: false });
