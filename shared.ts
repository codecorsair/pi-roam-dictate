import type { Backend, BuiltinMode, CleanupLevel, DEFAULT_OPENAI_MODEL } from "./preferences.ts";
import { MAX_SECONDS, pcmBytes } from "./audio-limits.ts";
import { dictatePlugin } from "./plugin.ts";
export const TRANSCRIBE = dictatePlugin.route("transcribe");
export const REALTIME_TICKET = dictatePlugin.route("realtime-ticket");
export const REALTIME_SOCKET = dictatePlugin.route("realtime");
export const REALTIME_FRAME_BYTES = 16 * 1024;
export const CAPTURE_PROCESSOR = dictatePlugin.route("capture.js");
export const CAPTURE_NAME = "jbcode-dictate-capture";
export { BROWSER_RATE, MAX_SECONDS } from "./audio-limits.ts";
export const MAX_BYTES = pcmBytes(MAX_SECONDS);
export const PCM_TYPE = "application/octet-stream";
export const SOURCE_HEADER = "x-dictate-source";

export const SETTINGS = dictatePlugin.route("settings");
export const KEY = dictatePlugin.route("key");
export const META_KEY = dictatePlugin.route("meta-key");
export const CLEANUP = dictatePlugin.route("cleanup");
export const CLEANUP_KEY = dictatePlugin.route("cleanup-key");
export const PACKS_ROUTE = dictatePlugin.route("packs");
export const MAX_KEY_LENGTH = 512;
export { MAX_PROMPT_LENGTH } from "./preferences.ts";
export type Settings = {
  backend: Backend; model: typeof DEFAULT_OPENAI_MODEL; language: string; prompt: string;
  builtinMode: BuiltinMode; builtinLanguage: string;
  cleanupLevel: CleanupLevel; cleanupUrl: string; cleanupModel: string;
};
