export const DEFAULT_OPENAI_MODEL = "gpt-transcribe";
export const OPENAI_REALTIME_MODEL = "gpt-live-transcribe";
export const MAX_REALTIME_PREVIEW_CHARS = 4096;
export const BACKENDS = ["builtin", "host", "openai", "openai-realtime", "meta"] as const;
export type Backend = (typeof BACKENDS)[number];

export function isBackend(value: unknown): value is Backend {
  return BACKENDS.some((backend) => backend === value);
}

export const BUILTIN_MODES = ["realtime", "clip"] as const;
export type BuiltinMode = (typeof BUILTIN_MODES)[number];

export function isBuiltinMode(value: unknown): value is BuiltinMode {
  return BUILTIN_MODES.some((mode) => mode === value);
}

export const MAX_PROMPT_LENGTH = 500;

/** Kept in this browser, not on the host: it depends on the device's microphone and speakers. */
export const PROCESSING_KEY = "jbcode.dictate.audio-processing";

export const CLEANUP_LEVELS = ["off", "light", "clarity"] as const;
export type CleanupLevel = (typeof CLEANUP_LEVELS)[number];
export const DEFAULT_CLEANUP_URL = "https://api.openai.com/v1";
export const DEFAULT_CLEANUP_MODEL = "gpt-6-luna";
export const MAX_CLEANUP_URL_LENGTH = 200;
export const MAX_CLEANUP_MODEL_LENGTH = 100;

export function isCleanupLevel(value: unknown): value is CleanupLevel {
  return CLEANUP_LEVELS.some((level) => level === value);
}

/** A server's base URL: `http` is for servers on your own machine or network. */
export function isCleanupUrl(value: unknown): value is string {
  // Spaces, `?` and `#` would end up inside the request path. `URL.canParse`, as older browsers lack `URL.parse`.
  if (typeof value !== "string" || value.length > MAX_CLEANUP_URL_LENGTH || /[\s?#]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
}

export function isCleanupModel(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_CLEANUP_MODEL_LENGTH && /^[\x21-\x7e]+$/.test(value);
}

// Assigned ISO 639-1 codes; blank requests automatic language detection.
const languages = new Set((
  "aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy " +
  "da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz " +
  "ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv " +
  "mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu " +
  "rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty " +
  "ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
).split(" "));

export function isLanguage(value: string): boolean {
  return value === "" || languages.has(value);
}
