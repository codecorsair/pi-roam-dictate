import { IconButton } from "@earendil-works/elanor-react";
import { defineFacet, PAGE_SIGN_IN_STORAGE, Translations } from "@earendil-works/pi-roam/v1";
import { thingPage, useMe } from "@earendil-works/pi-roam/v1/web";
import { composerPart, type ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import { capture, type Capture } from "./capture.ts";
import { MAX_SECONDS, PCM_TYPE, SOURCE_HEADER, TRANSCRIBE } from "./shared.ts";
import styles from "./web.module.css";
import { DictateSettingsKind, messages } from "./settings.ts";
import { DictateSettings } from "./settings-web.tsx";

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  thingPage(self, DictateSettingsKind, {
    title: messages.message("settings"), icon: DictateIcon, views: [], configuration: true,
    settings: { component: DictateSettings },
  });
  composerPart(self, { slot: "controls", part: "jbcode.dictate.mic", component: OwnerControl });
});

function OwnerControl(props: ComposerButtonProps) {
  const me = useMe();
  if (me?.kind !== "person" || !me.owner) return null;
  const { workspace, session, conversation } = props.where;
  return <Dictate key={JSON.stringify([me.person, workspace, session, conversation])} {...props} />;
}

type Phase = "idle" | "permission" | "recording" | "working";
type Job = { abort: AbortController; phase: Phase; capture?: Capture; timer?: number };
const phases: Record<Phase, string> = {
  idle: "Dictate with this device’s microphone",
  permission: "Waiting for microphone permission…",
  recording: `Recording · ${MAX_SECONDS}s max`,
  working: "Transcribing…",
};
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

function Dictate({ insert, focus }: ComposerButtonProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState("");
  const current = useRef<Job | null>(null);
  // The composer can re-render while recording. Insert into its current editor at its current caret.
  const editor = useRef({ insert, focus });
  useEffect(() => { editor.current = { insert, focus }; }, [insert, focus]);

  useEffect(() => {
    function hide() {
      const job = current.current;
      if (document.hidden && (job?.phase === "permission" || job?.phase === "recording")) {
        stopJob(job, "Recording discarded when you left the page.");
      }
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      if (current.current) dispose(current.current);
      current.current = null;
    };
  }, []);

  function dispose(job: Job) {
    clearTimeout(job.timer);
    job.abort.abort();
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
  async function finish(job: Job) {
    if (current.current !== job || job.phase !== "recording") return;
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
        method: "POST", credentials: "omit", redirect: "error", signal: job.abort.signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": PCM_TYPE, [SOURCE_HEADER]: "browser" }, body,
      });
      if (!response.ok) return stopJob(job, errors[response.status] ?? "Transcription failed. Try again.");
      const result = await response.json() as { transcript?: unknown };
      if (current.current !== job) return;
      if (typeof result.transcript !== "string") return stopJob(job, "Transcription failed. Try again.");
      const text = result.transcript.trim();
      if (!text) return stopJob(job, "No speech recognized.");
      editor.current.insert(text);
      editor.current.focus();
      stopJob(job);
    } catch {
      stopJob(job, "Couldn’t finish dictation. Try again.");
    }
  }

  async function press() {
    const active = current.current;
    if (active) {
      if (active.phase === "recording") void finish(active);
      else stopJob(active);
      return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setNotice("Open Roam over HTTPS to use this microphone.");
      return;
    }
    if (typeof AudioContext !== "function" || typeof AudioWorkletNode !== "function") {
      setNotice("This browser does not support microphone dictation.");
      return;
    }
    const job: Job = { phase: "permission", abort: new AbortController() };
    current.current = job;
    setNotice("");
    update(job, "permission");
    // A recording reaching its cap without an explicit Stop must never upload.
    const reachedLimit = () => {
      if (job.phase !== "working") stopJob(job, `Clip discarded. Stop within ${MAX_SECONDS} seconds to transcribe.`);
    };
    try {
      job.capture = capture(job.abort.signal, reachedLimit, () => stopJob(job, "Microphone disconnected."));
      await job.capture.ready;
      if (current.current !== job) return;
      update(job, "recording");
      job.timer = window.setTimeout(reachedLimit, MAX_SECONDS * 1000);
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      stopJob(job, name === "NotAllowedError" ? "Allow microphone access in your browser to dictate." :
        name === "NotFoundError" ? "No microphone found on this device." : "Couldn’t open this device’s microphone.");
    }
  }

  const label = phase === "idle" ? phases.idle : phase === "recording" ? "Stop recording and transcribe" : "Cancel dictation";
  const status = notice || (phase === "idle" ? "" : phases[phase]);
  return (
    <span className={styles.control}>
      <span className={styles.status} role="status" aria-live="polite">{status}</span>
      <IconButton aria-label={label} title={label} hierarchy="tertiary" type="button" data-dictate-phase={phase}
        className={phase === "recording" ? styles.recording : undefined} onClick={() => void press()}>
        <DictateIcon phase={phase} size={18} />
      </IconButton>
    </span>
  );
}

function DictateIcon({ phase = "idle", size = 24 }: { phase?: Phase; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {phase === "idle" ? <><rect x="9" y="2.5" width="6" height="12.5" rx="3" /><path d="M5.5 10.5v1.75a6.5 6.5 0 0 0 13 0V10.5M12 18.75v3m-3 0h6" /></>
        : phase === "recording" ? <rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" />
        : <path d="m7 7 10 10M17 7 7 17" />}
    </svg>
  );
}
