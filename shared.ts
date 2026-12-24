import type { OpenAIModel } from "./preferences.ts";
import { dictatePlugin } from "./plugin.ts";
export const TRANSCRIBE = dictatePlugin.route("transcribe");
export const CAPTURE_PROCESSOR = dictatePlugin.route("capture.js");
export const CAPTURE_NAME = "jbcode-dictate-capture";
export const BROWSER_RATE = 24_000;
export const MAX_SECONDS = 60;
export const MAX_BYTES = BROWSER_RATE * MAX_SECONDS * 2;
export const PCM_TYPE = "application/octet-stream";
export const SOURCE_HEADER = "x-dictate-source";

export const SETTINGS = dictatePlugin.route("settings");
export const KEY = dictatePlugin.route("key");
export const META_KEY = dictatePlugin.route("meta-key");
export const MAX_KEY_LENGTH = 512;
export { MAX_PROMPT_LENGTH } from "./preferences.ts";
export type Settings = { backend: "host" | "openai" | "meta"; model: OpenAIModel; language: string; prompt: string };
