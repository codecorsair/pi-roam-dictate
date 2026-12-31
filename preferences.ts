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
