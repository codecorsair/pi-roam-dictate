import type { Backend } from "./preferences.ts";

export const BROWSER_RATE = 24_000;
export const MAX_SECONDS = 60;
export const OPENAI_CLIP_MAX_SECONDS = 300;
export const BUILTIN_MAX_SECONDS = 300; // live and clip alike

export function recordingSeconds(backend: Backend) {
  if (backend === "builtin") return BUILTIN_MAX_SECONDS;
  return backend === "openai" ? OPENAI_CLIP_MAX_SECONDS : MAX_SECONDS;
}

export function pcmBytes(seconds: number) {
  return BROWSER_RATE * 2 * seconds;
}
