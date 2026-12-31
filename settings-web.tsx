import { Button, Field, Input, Separator, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { PAGE_SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { ErrorLine, PickRow, RowList, RowNote, useMe, type ThingSettingsProps } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { PackList } from "./packs-web.tsx";
import { Slider } from "./slider-web.tsx";
import { LANGUAGE_NAMES, packFor } from "./languages.ts";
import {
  DEFAULT_OPENAI_MODEL, isBackend, isBuiltinMode, isCleanupLevel, isCleanupModel, isCleanupUrl, isLanguage,
  MAX_CLEANUP_MODEL_LENGTH, MAX_CLEANUP_URL_LENGTH, OPENAI_REALTIME_MODEL, PROCESSING_KEY,
} from "./preferences.ts";
import type { DictateSettingsKind } from "./settings.ts";
import { CLEANUP_KEY, KEY, MAX_KEY_LENGTH, MAX_PROMPT_LENGTH, META_KEY, SETTINGS, SOURCE_HEADER, type Settings } from "./shared.ts";

type SettingsStatus = Settings & {
  hasKey: boolean; removalPending: boolean; metaHasKey: boolean; metaRemovalPending: boolean;
  cleanupHasKey: boolean; cleanupRemovalPending: boolean;
};
type Credential = "openai" | "meta" | "cleanup";
type Change = { kind: "preferences" } | { kind: "saveKey" | "removeKey"; credential: Credential };
/** What the chosen backend does with a recording, shown under the picker. */
const descriptions: Record<Settings["backend"], string> = {
  builtin: "TinyASR runs on the Roam host’s processor. No key is needed and audio goes nowhere else. A language’s model (30–40 MB) is downloaded the first time you use it.",
  host: "Host service: uses the pi-dictate service on the Roam host, with that service’s configuration.",
  openai: `Uses ${DEFAULT_OPENAI_MODEL}. Audio is sent to OpenAI only after you press Stop.`,
  "openai-realtime": `Uses ${OPENAI_REALTIME_MODEL}. Audio is sent to OpenAI as you speak; Cancel can’t recall what was already sent.`,
  meta: "Uses muse-voice-transcribe-1.0. The recording is sent to Meta after you press Stop. Transcription may take about as long as the clip.",
};
const credentials = {
  openai: { label: "OpenAI", route: KEY },
  meta: { label: "Meta", route: META_KEY },
  cleanup: { label: "Cleanup", route: CLEANUP_KEY },
} as const;
const modes = [
  { value: "realtime", label: "Realtime" },
  { value: "clip", label: "Clip" },
] as const;
const builtinLanguages = Object.entries(LANGUAGE_NAMES).map(([value, label]) => ({ value, label }))
  .sort((a, b) => a.label.localeCompare(b.label));
const cleanupLevels = [
  { value: "off", label: "Off" },
  { value: "light", label: "Light" },
  { value: "clarity", label: "Clarity" },
] as const;
// OpenAI's two backends are one provider here, told apart by its mode.
const providers = [
  { value: "builtin", label: "Built-in" },
  { value: "host", label: "Host" },
  { value: "openai", label: "OpenAI" },
  { value: "meta", label: "Meta" },
] as const;

export function DictateSettings({ thing, readOnly }: ThingSettingsProps<typeof DictateSettingsKind>) {
  const me = useMe();
  return me?.kind === "person" && me.owner
    ? <SettingsForm key={JSON.stringify([me.person, thing, readOnly])} readOnly={readOnly} />
    : null;
}

class SettingsRequestError extends Error {}

async function request(route: string, signal: AbortSignal, init: RequestInit = {}): Promise<SettingsStatus> {
  const token = sessionStorage.getItem(PAGE_SIGN_IN_STORAGE);
  if (!token) throw new SettingsRequestError("Sign in again to manage Dictate settings.");
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set(SOURCE_HEADER, "browser");
  const response = await fetch(route, { ...init, headers, signal, credentials: "same-origin", redirect: "error", cache: "no-store" });
  if (response.status === 401) throw new SettingsRequestError("Sign in again to manage Dictate settings.");
  if (response.status === 403) throw new SettingsRequestError("Only the Pi owner can manage Dictate settings.");
  if (!response.ok) throw new Error("Dictate request failed.");
  const data: Partial<SettingsStatus> | null = await response.json();
  if (!data || !isBackend(data.backend) || data.model !== DEFAULT_OPENAI_MODEL ||
      typeof data.language !== "string" || typeof data.prompt !== "string" ||
      !isBuiltinMode(data.builtinMode) || typeof data.builtinLanguage !== "string" || !packFor(data.builtinLanguage) ||
      typeof data.hasKey !== "boolean" || typeof data.removalPending !== "boolean" ||
      typeof data.metaHasKey !== "boolean" || typeof data.metaRemovalPending !== "boolean" ||
      !isCleanupLevel(data.cleanupLevel) || !isCleanupUrl(data.cleanupUrl) || !isCleanupModel(data.cleanupModel) ||
      typeof data.cleanupHasKey !== "boolean" || typeof data.cleanupRemovalPending !== "boolean") {
    throw new Error("Unexpected Dictate status.");
  }
  // Keep only the documented status fields. Raw request and response errors may contain secret data.
  const {
    backend, model, language, prompt, builtinMode, builtinLanguage, hasKey, removalPending, metaHasKey, metaRemovalPending,
    cleanupLevel, cleanupUrl, cleanupModel, cleanupHasKey, cleanupRemovalPending,
  } = data;
  return {
    backend, model, language, prompt, builtinMode, builtinLanguage, hasKey, removalPending, metaHasKey, metaRemovalPending,
    cleanupLevel, cleanupUrl, cleanupModel, cleanupHasKey, cleanupRemovalPending,
  };
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof SettingsRequestError ? error.message : fallback;
}

const processingOptions = [
  { value: "off", label: "Off" },
  { value: "on", label: "On" },
] as const;

/** Saves in this browser at once, apart from the host settings. */
function AudioProcessing() {
  const [value, setValue] = useState<"off" | "on">(() => localStorage.getItem(PROCESSING_KEY) === "on" ? "on" : "off");
  return (
    <Stack align="stretch" gap="small">
      <Slider label="Browser audio processing" options={processingOptions} value={value} readOnly={false}
        onPick={(next) => { localStorage.setItem(PROCESSING_KEY, next); setValue(next); }} />
      <RowNote>Echo cancellation, noise suppression and automatic volume, for this browser only. Try On with speakers or in a noisy room.</RowNote>
    </Stack>
  );
}

function SettingsForm({ readOnly }: { readOnly: boolean }) {
  const [saved, setSaved] = useState<SettingsStatus>();
  const [draft, setDraft] = useState<Partial<Settings>>({});
  // What was just picked, shown while it saves so the toggle moves at once.
  const [picked, setPicked] = useState<Partial<Settings>>({});
  const [attempt, retry] = useState(0);
  const [pending, setPending] = useState<Change>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState("");
  const currentWrite = useRef<AbortController | null>(null);
  const openAIKeyInput = useRef<HTMLInputElement>(null);
  const metaKeyInput = useRef<HTMLInputElement>(null);
  const cleanupKeyInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const read = new AbortController();
    void request(SETTINGS, read.signal).then(
      (status) => { if (!read.signal.aborted) setSaved(status); },
      (failure: unknown) => {
        if (!read.signal.aborted) setError(errorText(failure, "Couldn’t load Dictate settings. Try again."));
      },
    );
    return () => read.abort();
  }, [attempt]);
  useEffect(() => () => currentWrite.current?.abort(), []);

  async function write(change: Change, route: string, init: RequestInit) {
    if (readOnly || currentWrite.current) return;
    const controller = new AbortController();
    currentWrite.current = controller;
    setPending(change);
    setError(undefined);
    setNotice("");
    try {
      const status = await request(route, controller.signal, init);
      if (controller.signal.aborted) return;
      setSaved(status);
      if (change.kind === "preferences") {
        // A picked option saves by itself; text still being edited stays in its field.
        setDraft((previous) => Object.fromEntries(Object.entries(previous).filter(([name, value]) => value !== status[name as keyof Settings])));
        setNotice("Dictate settings saved.");
      } else {
        setNotice(`${credentials[change.credential].label} API key ${change.kind === "saveKey" ? "saved" : "removed"}.`);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        const fallback = change.kind === "preferences" ? "Couldn’t save Dictate settings. Try again."
          : change.kind === "saveKey" ? `Couldn’t confirm the ${credentials[change.credential].label} API key update. Check its status before retrying.`
          : `Couldn’t remove the ${credentials[change.credential].label} API key. Try again.`;
        setError(errorText(failure, fallback));
        // A vault cleanup failure can follow a committed write. Refresh without clearing drafts.
        if (change.kind !== "preferences") {
          await request(SETTINGS, controller.signal).then(
            (status) => { if (!controller.signal.aborted) setSaved(status); },
            () => {},
          );
        }
      }
    } finally {
      currentWrite.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        setPicked({});
      }
    }
  }

  if (!saved) {
    return error ? (
      <Stack align="start" gap="small">
        <ErrorLine text={error} />
        <Button hierarchy="secondary" type="button" onClick={() => { setError(undefined); retry(attempt + 1); }}>Retry</Button>
      </Stack>
    ) : <Text role="status">Loading Dictate settings…</Text>;
  }

  const { backend, model, builtinMode, builtinLanguage, cleanupLevel } = { ...saved, ...picked };
  const { language, prompt, cleanupUrl, cleanupModel } = { ...saved, ...draft };
  const serverDirty = cleanupUrl !== saved.cleanupUrl || cleanupModel !== saved.cleanupModel;
  const invalidUrl = !isCleanupUrl(cleanupUrl);
  const invalidModel = !isCleanupModel(cleanupModel);
  const dirty = language !== saved.language || prompt !== saved.prompt;
  const invalidLanguage = !isLanguage(language);
  const invalid = invalidLanguage || prompt.length > MAX_PROMPT_LENGTH;
  const disabled = readOnly || pending !== undefined;
  const openAI = backend === "openai" || backend === "openai-realtime";

  function pick(changes: Partial<Settings>) {
    if (disabled || currentWrite.current) return;
    setPicked(changes);
    save(changes);
  }
  function update(fields: Partial<Settings>) {
    setNotice("");
    setDraft((previous) => ({ ...previous, ...fields }));
  }
  function save(changes: Partial<Settings>) {
    if (disabled) return;
    void write({ kind: "preferences" }, SETTINGS, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backend, model, builtinMode, builtinLanguage, cleanupLevel,
        language: saved!.language, prompt: saved!.prompt, cleanupUrl: saved!.cleanupUrl, cleanupModel: saved!.cleanupModel,
        ...changes }),
    });
  }
  function discard(...fields: (keyof Settings)[]) {
    setDraft((previous) => Object.fromEntries(Object.entries(previous).filter(([name]) => !fields.includes(name as keyof Settings))));
  }
  function saveServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (serverDirty && !invalidUrl && !invalidModel) save({ cleanupUrl, cleanupModel });
  }
  function saveText(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (dirty && !invalid) save({ language, prompt });
  }

  function credentialForm(credential: Credential, hasKey: boolean, removalPending: boolean) {
    const { label, route } = credentials[credential];
    const keyInput = { openai: openAIKeyInput, meta: metaKeyInput, cleanup: cleanupKeyInput }[credential];
    const savePending = pending?.kind === "saveKey" && pending.credential === credential;
    const removePending = pending?.kind === "removeKey" && pending.credential === credential;

    function saveKey(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const input = keyInput.current;
      if (disabled || !input || currentWrite.current) return;
      if (credential === "cleanup" && serverDirty) {
        // The key would be saved for the old server, and could be sent there.
        setNotice("");
        setError("Save or discard the server change first.");
        return;
      }
      const key = input.value;
      input.value = "";
      // Meta uses RFC 6750 b64token; OpenAI retains its existing alphabet; cleanup servers set their own.
      const allowed = { openai: /^[A-Za-z0-9_-]+$/, meta: /^[A-Za-z0-9._~+/-]+=*$/, cleanup: /^[\x21-\x7e]+$/ }[credential];
      if (key.length > MAX_KEY_LENGTH || !allowed.test(key)) {
        setNotice("");
        const detail = {
          openai: "Use letters, numbers, hyphens, and underscores only.",
          meta: "Use letters, numbers, or -._~+/ with optional trailing =.",
          cleanup: "It can’t contain spaces.",
        }[credential];
        setError(`Enter ${credential === "openai" ? "an" : "a"} ${label} API key of at most ${MAX_KEY_LENGTH} characters. ${detail}`);
        input.focus();
        return;
      }
      void write({ kind: "saveKey", credential }, route, {
        method: "PUT",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: new TextEncoder().encode(key),
      });
    }

    function removeKey() {
      if (disabled || (!hasKey && !removalPending) || currentWrite.current) return;
      if (keyInput.current) keyInput.current.value = "";
      void write({ kind: "removeKey", credential }, route, { method: "DELETE" });
    }

    return (
      <Stack align="stretch" gap="small">
        <RowNote>
          {removalPending ? `Key removal is pending. Retry removal or save a replacement to use ${label} again.` :
            hasKey ? `${label} API key saved.` :
            credential === "cleanup" ? "Save an API key to clean up transcripts." : `Dictation needs ${credential === "openai" ? "an" : "a"} ${label} API key.`}
        </RowNote>
        {readOnly ? null : (
          <form aria-label={`${label} API key`} autoComplete="off" onSubmit={saveKey}>
            <Stack align="stretch" gap="small">
              <Field.Root>
                <Field.Label>{hasKey ? `New ${label} API key` : `${label} API key`}</Field.Label>
                {/* Keep one extra character so an overlong paste fails rather than saving a truncated key. */}
                <Input ref={keyInput} type="password" maxLength={MAX_KEY_LENGTH + 1} readOnly={disabled} autoComplete="off"
                  autoCapitalize="none" spellCheck={false} />
                <Field.Description>Use a dedicated key for Dictate.</Field.Description>
              </Field.Root>
              <Stack direction="row" gap="small" wrap="wrap">
                <Button type="submit" hierarchy="secondary" pending={savePending}
                  disabled={pending !== undefined && !savePending}>{hasKey ? "Replace key" : "Save key"}</Button>
                {hasKey || removalPending ? (
                  <Button type="button" hierarchy="tertiary" semantic="negative" onClick={removeKey}
                    pending={removePending} disabled={pending !== undefined && !removePending}>Remove key</Button>
                ) : null}
              </Stack>
            </Stack>
          </form>
        )}
      </Stack>
    );
  }

  return (
    <Stack align="stretch" gap="medium" data-dictate-settings="">
      <Stack align="stretch" gap="small">
        <Slider label="Provider" options={providers} value={openAI ? "openai" : backend} readOnly={readOnly}
          onPick={(value) => pick({ backend: value })} />
        {backend === "builtin" ? (
          <Slider label="Mode" options={modes} value={builtinMode} readOnly={readOnly}
            onPick={(value) => pick({ builtinMode: value })} />
        ) : null}
        {openAI ? (
          <Slider label="Mode" options={modes} value={backend === "openai" ? "clip" : "realtime"} readOnly={readOnly}
            onPick={(value) => pick({ backend: value === "clip" ? "openai" : "openai-realtime" })} />
        ) : null}
        {backend === "builtin" ? (
          <RowList>
            <PickRow<string>
              label="Language"
              options={builtinLanguages}
              value={builtinLanguage}
              presentation="dropdown"
              pending={pending !== undefined}
              {...(readOnly ? {} : { onPick: (value) => pick({ builtinLanguage: value }) })}
            />
          </RowList>
        ) : null}
        <RowNote>{descriptions[backend]}</RowNote>
      </Stack>
      <AudioProcessing />

      {backend === "builtin" || openAI || saved.cleanupHasKey ? (
        <form aria-label="Transcription settings" onSubmit={saveText}>
          <Stack align="stretch" gap="small">
            {openAI ? (
              <Field.Root invalid={invalidLanguage}>
                <Field.Label>Language (optional)</Field.Label>
                <Input value={language} onValueChange={(value) => update({ language: value })} readOnly={disabled}
                  maxLength={2} autoCapitalize="none" autoComplete="off" spellCheck={false} />
                <Field.Description>A two-letter code like en. Leave blank to detect it.</Field.Description>
                {invalidLanguage ? <Field.Error match>Enter a valid ISO 639-1 code, like en or fr.</Field.Error> : null}
              </Field.Root>
            ) : null}
            <Field.Root>
              <Field.Label>Context (optional)</Field.Label>
              <TextArea rows={3} value={prompt} onValueChange={(value) => update({ prompt: value })}
                readOnly={disabled} maxLength={MAX_PROMPT_LENGTH} />
              <Field.Description>
                {openAI ? "Describe the recording or list names and terms" :
                  backend === "builtin" ? "Names and terms, separated by commas or new lines (the first 32 are used)" :
                  "Names and terms"}, up to {MAX_PROMPT_LENGTH} characters.
                {saved.cleanupHasKey ? " Cleanup uses it too." : null}
              </Field.Description>
            </Field.Root>
            {readOnly || !dirty ? null : (
              <Stack direction="row" gap="small">
                <Button type="submit" pending={pending?.kind === "preferences"}
                  disabled={invalid || (pending !== undefined && pending.kind !== "preferences")}>Save</Button>
                <Button type="button" hierarchy="tertiary" disabled={disabled} onClick={() => discard("language", "prompt")}>Discard</Button>
              </Stack>
            )}
          </Stack>
        </form>
      ) : null}

      {openAI ? credentialForm("openai", saved.hasKey, saved.removalPending) : null}
      {backend === "meta" ? credentialForm("meta", saved.metaHasKey, saved.metaRemovalPending) : null}
      <Separator />
      <Stack align="stretch" gap="small" data-dictate-cleanup="">
        {saved.cleanupHasKey ? (
          <Slider label="Cleanup" options={cleanupLevels} value={cleanupLevel} readOnly={readOnly}
            onPick={(value) => pick({ cleanupLevel: value })} />
        ) : <Text>Cleanup</Text>}
        <RowNote>Removes fillers, applies your corrections and fixes misheard terms. The transcript and context are sent to the server below.</RowNote>
        {credentialForm("cleanup", saved.cleanupHasKey, saved.cleanupRemovalPending)}
        <details>
          <summary>Server and model</summary>
          <form aria-label="Cleanup server" onSubmit={saveServer}>
            <Stack align="stretch" gap="small">
              <Field.Root invalid={invalidUrl}>
                <Field.Label>Server URL</Field.Label>
                <Input value={cleanupUrl} onValueChange={(value) => update({ cleanupUrl: value })} readOnly={disabled}
                  maxLength={MAX_CLEANUP_URL_LENGTH} inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false} />
                <Field.Description>Any OpenAI-compatible API. Changing it removes the saved cleanup key.</Field.Description>
                {invalidUrl ? <Field.Error match>Enter an http or https URL.</Field.Error> : null}
              </Field.Root>
              <Field.Root invalid={invalidModel}>
                <Field.Label>Model</Field.Label>
                <Input value={cleanupModel} onValueChange={(value) => update({ cleanupModel: value })} readOnly={disabled}
                  maxLength={MAX_CLEANUP_MODEL_LENGTH} autoCapitalize="none" autoComplete="off" spellCheck={false} />
                {invalidModel ? <Field.Error match>Enter a model name without spaces.</Field.Error> : null}
              </Field.Root>
              {readOnly || !serverDirty ? null : (
                <Stack direction="row" gap="small">
                  <Button type="submit" pending={pending?.kind === "preferences"}
                    disabled={invalidUrl || invalidModel || (pending !== undefined && pending.kind !== "preferences")}>Save</Button>
                  <Button type="button" hierarchy="tertiary" disabled={disabled}
                    onClick={() => discard("cleanupUrl", "cleanupModel")}>Discard</Button>
                </Stack>
              )}
            </Stack>
          </form>
        </details>
      </Stack>
      {backend === "builtin" ? (
        <>
          <Separator />
          <PackList readOnly={readOnly} />
        </>
      ) : null}
      <ErrorLine text={error} />
      <Text role="status">{notice}</Text>
    </Stack>
  );
}
