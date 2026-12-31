import { Composer, IconButton } from "@earendil-works/elanor-react";
import { defineFacet, PAGE_SIGN_IN_STORAGE, Translations } from "@earendil-works/pi-roam/v1";
import { thingPage, useMe } from "@earendil-works/pi-roam/v1/web";
import { composerPart, type ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { recordingSeconds } from "./audio-limits.ts";
import { isBackend, isCleanupLevel, PROCESSING_KEY } from "./preferences.ts";
import { capture, pcm16, type Capture } from "./capture.ts";
import { MODEL_DOWNLOADING, RealtimeBrowserError, startRealtime, type RealtimeTurn } from "./realtime-browser.ts";
import { resampler } from "./resampler.ts";
import { CLEANUP, MAX_SECONDS, PCM_TYPE, SETTINGS, SOURCE_HEADER, TRANSCRIBE, type Settings } from "./shared.ts";
import styles from "./web.module.css";
import { DictateSettingsKind, messages } from "./settings.ts";
import { DictateSettings } from "./settings-web.tsx";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  thingPage(self, DictateSettingsKind, {
    title: messages.message("settings"), icon: DictateIcon, views: [], configuration: true,
    settings: { component: DictateSettings },
  });
  // The sibling slots share the stable actions object of their own Composer.Root.
  // Weak keys keep separate roots (even for the same session) isolated.
  const previews = new WeakMap<object, PreviewStore>();
  function usePreviewStore() {
    const composer = Composer.useActions();
    let store = previews.get(composer);
    if (!store) previews.set(composer, store = previewStore());
    return store;
  }

  function OwnerControl(props: ComposerButtonProps) {
    const scope = useOwnerScope(props.where);
    const preview = usePreviewStore();
    return scope === null ? null : <Dictate key={scope} {...props} scope={scope} preview={preview} />;
  }
  function OwnerPreview({ where }: ComposerButtonProps) {
    const scope = useOwnerScope(where);
    const preview = usePreviewStore();
    const text = useSyncExternalStore(preview.subscribe, () => preview.read(scope), emptyPreview);
    return text ? <PreviewPanel key={scope} text={text} /> : null;
  }
  composerPart(self, { slot: "controls", part: "jbcode.dictate.mic", component: OwnerControl });
  composerPart(self, { slot: "below", part: "jbcode.dictate.preview", component: OwnerPreview });
});

function PreviewPanel({ text }: { text: string }) {
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const node = body.current;
    // Never scroll a containing panel or focus this region; follow only inside the preview.
    if (node && follow.current) node.scrollTop = node.scrollHeight;
  }, [text]);
  return (
    <section className={styles.preview} aria-label="Live dictation preview" data-dictate-preview="">
      <span className={styles.previewLabel}>Live dictation preview</span>
      <div ref={body} className={styles.previewText} tabIndex={0} onScroll={({ currentTarget: node }) => {
        follow.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
      }}>{text}</div>
    </section>
  );
}

function useOwnerScope({ workspace, session, conversation }: ComposerButtonProps["where"]) {
  const me = useMe();
  return me?.kind === "person" && me.owner ? JSON.stringify([me.person, workspace, session, conversation]) : null;
}

type Phase = "idle" | "permission" | "connecting" | "recording" | "live" | "working" | "cleaning";
type Job = {
  abort: AbortController;
  phase: Phase;
  capture?: Capture;
  realtime?: RealtimeTurn;
  cleanup?: boolean;
  maxSeconds: number;
  liveDeadline?: number;
  timer?: number;
};
const emptyPreview = () => "";
function previewStore() {
  let active: { job: Job; scope: string; text: string } | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read: (scope: string | null) => active?.scope === scope ? active.text : "",
    begin(job: Job, scope: string) {
      const visible = active?.text;
      active = { job, scope, text: "" };
      if (visible) notify();
    },
    update(job: Job, text: string) {
      if (active?.job !== job || active.text === text) return;
      active.text = text;
      notify();
    },
    clear(job: Job) {
      if (active?.job !== job) return;
      const visible = active.text;
      active = undefined;
      if (visible) notify();
    },
  };
}
type PreviewStore = ReturnType<typeof previewStore>;

const phases: Record<Phase, string> = {
  idle: "Dictate with this device’s microphone",
  permission: "Waiting for microphone permission…",
  connecting: "Connecting to realtime dictation…",
  recording: "Recording",
  live: "Recording live",
  working: "Transcribing…",
  cleaning: "Cleaning up…",
};
const isRecording = (phase: Phase) => phase === "recording" || phase === "live";
const limitLabel = (seconds: number) => seconds === 60 ? "1 minute" : `${seconds / 60} minutes`;
const limitReached = (seconds: number) => `Clip discarded. Stop within ${limitLabel(seconds)} to transcribe.`;
const BACKGROUNDED = "Recording discarded when you left the page.";
const errors: Record<number, string> = {
  401: "Sign in again to dictate.",
  403: "Dictation is available only to the Pi owner.",
  409: "Dictate is busy. Try again in a moment.",
  412: "Save an API key for the selected backend in Settings → Things → Dictate.",
  413: "That recording was too long.",
  424: "Roam couldn’t unlock the selected API key. Replace it in Dictate settings.",
  503: "Transcription is unavailable. Check your backend in Dictate settings.",
  504: "Transcription timed out. Try a shorter clip.",
};

/** The cleaned transcript, or `undefined` when it could not be had. */
async function cleanUp(transcript: string, signal: AbortSignal): Promise<string | undefined> {
  const token = sessionStorage.getItem(PAGE_SIGN_IN_STORAGE);
  if (!token) return;
  try {
    const response = await fetch(CLEANUP, {
      method: "POST", credentials: "same-origin", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", [SOURCE_HEADER]: "browser" },
      body: JSON.stringify({ transcript }),
    });
    if (!response.ok) return;
    const result = await response.json() as { transcript?: unknown } | null;
    if (typeof result?.transcript === "string") return result.transcript.trim() || undefined;
  } catch {
    // The raw transcript is inserted instead.
  }
}

class DictateSettingsError extends Error {}

type Mode = { backend: Settings["backend"]; live: boolean; cleanup: boolean };

async function readMode(token: string, signal: AbortSignal): Promise<Mode> {
  try {
    const response = await fetch(SETTINGS, {
      method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { Authorization: `Bearer ${token}`, [SOURCE_HEADER]: "browser" },
    });
    if (!response.ok) throw new DictateSettingsError(errors[response.status] ?? "Couldn’t load Dictate settings. Try again.");
    const result = await response.json() as {
      backend?: unknown; builtinMode?: unknown; cleanupLevel?: unknown; cleanupHasKey?: unknown; cleanupRemovalPending?: unknown;
    } | null;
    const backend = result?.backend;
    if (isBackend(backend)) {
      return {
        backend,
        live: backend === "openai-realtime" || (backend === "builtin" && result?.builtinMode === "realtime"),
        cleanup: isCleanupLevel(result?.cleanupLevel) && result.cleanupLevel !== "off" &&
          result.cleanupHasKey === true && result.cleanupRemovalPending !== true,
      };
    }
  } catch (error) {
    if (error instanceof DictateSettingsError) throw error;
  }
  throw new DictateSettingsError("Couldn’t load Dictate settings. Try again.");
}

function Dictate({ insert, focus, scope, preview }: ComposerButtonProps & { scope: string; preview: PreviewStore }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState("");
  // The words as spoken, kept while cleanup's edit is in the draft.
  const [raw, setRaw] = useState("");
  const current = useRef<Job | null>(null);
  // The composer can re-render while recording. Insert into its current editor at its current caret.
  const editor = useRef({ insert, focus });
  useLayoutEffect(() => { editor.current = { insert, focus }; }, [insert, focus]);

  useLayoutEffect(() => {
    function hide() {
      const job = current.current;
      // A job being cleaned up already has its transcript: it is inserted even if the page is left.
      if (job && job.phase !== "cleaning" && (job.phase !== "working" || job.realtime)) stopJob(job, BACKGROUNDED);
    }
    function visibilityChanged() { if (document.hidden) hide(); }
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("pagehide", hide);
      const job = current.current;
      current.current = null;
      if (job) dispose(job);
    };
  }, [preview]);

  function dispose(job: Job) {
    clearTimeout(job.timer);
    job.abort.abort();
    preview.clear(job);
  }
  function stopJob(job: Job, message = "") {
    if (current.current !== job) return;
    current.current = null;
    dispose(job);
    setPhase("idle");
    setNotice(message);
  }
  function update(job: Job, next: Phase) {
    job.phase = next;
    setPhase(next);
  }
  async function insertFinal(job: Job, transcript: string) {
    if (current.current !== job) return;
    if (job.realtime && document.hidden) return stopJob(job, BACKGROUNDED);
    const spoken = transcript.trim();
    if (!spoken) return stopJob(job, "No speech recognized.");
    let cleaned: string | undefined;
    if (job.cleanup) {
      clearTimeout(job.timer);
      update(job, "cleaning");
      cleaned = await cleanUp(spoken, job.abort.signal);
      if (current.current !== job) return;
    }
    const text = cleaned ?? spoken;
    editor.current.insert(text);
    editor.current.focus();
    stopJob(job, job.cleanup && cleaned === undefined ? "Cleanup failed. Inserted the raw transcript." : "");
    if (text !== spoken) setRaw(spoken);
  }
  async function finishLive(job: Job, turn: RealtimeTurn) {
    if (!canSendLive(job)) return;
    update(job, "working");
    try {
      // Capture posts the last partial frame before reporting that it has stopped.
      await job.capture!.drain();
      if (!canSendLive(job)) return;
      clearTimeout(job.timer);
      job.timer = window.setTimeout(() => stopJob(job, "Realtime transcription timed out. Try again."), 130_000);
      await insertFinal(job, await turn.finish());
    } catch (error) {
      stopJob(job, error instanceof RealtimeBrowserError ? error.message : "Couldn’t finish dictation. Try again.");
    }
  }
  async function finishClip(job: Job) {
    clearTimeout(job.timer);
    update(job, "working");
    job.timer = window.setTimeout(() => stopJob(job, "Transcription timed out. Try a shorter clip."), 165_000);
    try {
      const body = await job.capture!.finish();
      if (current.current !== job) return;
      if (body.byteLength < 4) return stopJob(job, "No speech captured.");
      const token = sessionStorage.getItem(PAGE_SIGN_IN_STORAGE);
      if (!token) return stopJob(job, "Sign in again to dictate.");
      const response = await fetch(TRANSCRIBE, {
        method: "POST", credentials: "same-origin", redirect: "error", signal: job.abort.signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": PCM_TYPE, [SOURCE_HEADER]: "browser" }, body,
      });
      if (!response.ok) {
        if (response.status === 409) {
          const status = await response.json().catch(() => null) as { code?: unknown } | null;
          if (status?.code === "mode_changed") return stopJob(job, "Dictate mode changed. Start a new recording.");
        }
        if (response.status === 503) {
          const status = await response.json().catch(() => null) as { code?: unknown } | null;
          if (status?.code === "model_downloading") return stopJob(job, MODEL_DOWNLOADING);
        }
        return stopJob(job, errors[response.status] ?? "Transcription failed. Try again.");
      }
      const result = await response.json() as { transcript?: unknown } | null;
      if (typeof result?.transcript !== "string") return stopJob(job, "Transcription failed. Try again.");
      await insertFinal(job, result.transcript);
    } catch {
      stopJob(job, "Couldn’t finish dictation. Try again.");
    }
  }

  function canSendLive(job: Job) {
    if (current.current !== job || job.abort.signal.aborted) return false;
    if (document.hidden) stopJob(job, BACKGROUNDED);
    else if (job.liveDeadline !== undefined && performance.now() >= job.liveDeadline) stopJob(job, limitReached(job.maxSeconds));
    return current.current === job;
  }

  async function press() {
    const active = current.current;
    if (active) {
      if (active.phase === "live") void finishLive(active, active.realtime!);
      else if (active.phase === "recording") void finishClip(active);
      else stopJob(active);
      return;
    }
    if (document.hidden) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setNotice("Open Roam over HTTPS to use this microphone.");
      return;
    }
    if (typeof AudioContext !== "function" || typeof AudioWorkletNode !== "function") {
      setNotice("This browser does not support microphone dictation.");
      return;
    }
    const job: Job = { phase: "permission", abort: new AbortController(), maxSeconds: MAX_SECONDS };
    current.current = job;
    setNotice("");
    setRaw("");
    update(job, "permission");
    // A clip reaching its cap without explicit Stop must never upload. A live
    // turn hitting the cap must not send any more audio or issue Stop.
    const reachedLimit = () => {
      if (job.realtime || job.phase !== "working") stopJob(job, limitReached(job.maxSeconds));
    };
    try {
      const token = sessionStorage.getItem(PAGE_SIGN_IN_STORAGE);
      if (!token) return stopJob(job, "Sign in again to dictate.");
      const signal = job.abort.signal;
      job.timer = window.setTimeout(() => stopJob(job, "Dictation setup timed out. Try again."), 20_000);
      // Prepare the mic in the click for Safari, but don't attach the worklet
      // to it until the authenticated mode (and, for live, relay readiness) is known.
      const processing = localStorage.getItem(PROCESSING_KEY) === "on";
      job.capture = capture(signal, reachedLimit, () => stopJob(job, "Microphone disconnected."), processing);
      const [{ backend, live, cleanup }] = await Promise.all([readMode(token, signal), job.capture.ready]);
      if (current.current !== job) return;
      if (document.hidden) return stopJob(job, BACKGROUNDED);
      job.maxSeconds = recordingSeconds(backend);
      job.cleanup = cleanup;
      if (live) {
        update(job, "connecting");
        const turn = await startRealtime(token, signal, (error) => stopJob(job, error.message), (snapshot) => {
          // Stop switches the UI to working before the capture drains its last PCM.
          // Ignore previews in that window too, not just once the socket sends Stop.
          if (job.phase === "live" && canSendLive(job)) preview.update(job, snapshot.trim());
        });
        if (!canSendLive(job)) return;
        const convert = resampler(job.capture.rate);
        job.realtime = turn;
        job.liveDeadline = performance.now() + job.maxSeconds * 1000;
        job.capture.start(job.maxSeconds, (samples) => {
          if (!canSendLive(job)) return;
          const frame = pcm16(convert(samples));
          if (canSendLive(job)) turn.send(frame);
        });
        preview.begin(job, scope);
        update(job, "live");
      } else {
        job.capture.start(job.maxSeconds);
        update(job, "recording");
      }
      clearTimeout(job.timer);
      job.timer = window.setTimeout(reachedLimit, job.maxSeconds * 1000);
    } catch (error) {
      if (error instanceof DictateSettingsError || error instanceof RealtimeBrowserError) {
        const message = error instanceof RealtimeBrowserError && error.status ? errors[error.status] ?? error.message : error.message;
        return stopJob(job, message);
      }
      if (job.phase === "connecting" && !job.realtime) return stopJob(job, "Couldn’t connect to realtime dictation. Try again.");
      const name = error instanceof DOMException ? error.name : "";
      stopJob(job, name === "NotAllowedError" ? "Allow microphone access in your browser to dictate." :
        name === "NotFoundError" ? "No microphone found on this device." : "Couldn’t open this device’s microphone.");
    }
  }

  const recording = isRecording(phase);
  const label = phase === "idle" ? phases.idle : recording ? "Stop recording and transcribe" : "Cancel dictation";
  const status = notice || (phase === "idle" ? "" : isRecording(phase)
    ? `${phases[phase]} · ${limitLabel(current.current?.maxSeconds ?? MAX_SECONDS)} max`
    : phases[phase]);
  return (
    <span className={styles.control}>
      <span className={styles.status} role="status" aria-live="polite">{status}</span>
      {raw && phase === "idle" && (
        <IconButton aria-label="Copy raw transcript" title="Copy raw transcript" hierarchy="tertiary" type="button" onClick={() => {
          void navigator.clipboard.writeText(raw).then(
            () => setNotice("Raw transcript copied."), () => setNotice("Couldn’t copy the raw transcript."));
        }}>
          <CopyIcon />
        </IconButton>
      )}
      <IconButton aria-label={label} title={label} hierarchy="tertiary" type="button" data-dictate-phase={recording ? "recording" : phase}
        className={recording ? styles.recording : undefined} onClick={() => void press()}>
        <DictateIcon phase={phase} size={18} />
      </IconButton>
      {phase === "live" && <IconButton aria-label="Cancel realtime dictation" title="Cancel realtime dictation"
        hierarchy="tertiary" type="button" onClick={() => {
          const job = current.current;
          if (job?.phase === "live") stopJob(job);
        }}>
        <DictateIcon phase="working" size={18} />
      </IconButton>}
    </span>
  );
}

function CopyIcon() {
  return (
    <svg aria-hidden="true" width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </svg>
  );
}

function DictateIcon({ phase = "idle", size = 24 }: { phase?: Phase; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {phase === "idle" ? <><rect x="9" y="2.5" width="6" height="12.5" rx="3" /><path d="M5.5 10.5v1.75a6.5 6.5 0 0 0 13 0V10.5M12 18.75v3m-3 0h6" /></>
        : isRecording(phase) ? <rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" />
        : <path d="m7 7 10 10M17 7 7 17" />}
    </svg>
  );
}
