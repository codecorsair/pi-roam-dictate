import { Button, Field, Input, Separator, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { PAGE_SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { ErrorLine, PickRow, RowHeading, RowList, RowNote, useMe, type ThingSettingsProps } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { isLanguage, isOpenAIModel, OPENAI_MODELS } from "./preferences.ts";
import type { DictateSettingsKind } from "./settings.ts";
import { KEY, MAX_KEY_LENGTH, MAX_PROMPT_LENGTH, META_KEY, SETTINGS, SOURCE_HEADER, type Settings } from "./shared.ts";

type SettingsStatus = Settings & { hasKey: boolean; removalPending: boolean; metaHasKey: boolean; metaRemovalPending: boolean };
type Credential = "openai" | "meta";
type Change = { kind: "preferences" } | { kind: "saveKey" | "removeKey"; credential: Credential };
const credentials = {
  openai: { label: "OpenAI", route: KEY },
  meta: { label: "Meta", route: META_KEY },
} as const;
const backends = [
  { value: "host", label: "Host service" },
  { value: "openai", label: "OpenAI" },
  { value: "meta", label: "Meta" },
] as const;
const openAIModels = OPENAI_MODELS.map((model) => ({ value: model, label: model }));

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
  const response = await fetch(route, { ...init, headers, signal, credentials: "omit", redirect: "error", cache: "no-store" });
  if (response.status === 401) throw new SettingsRequestError("Sign in again to manage Dictate settings.");
  if (response.status === 403) throw new SettingsRequestError("Only the Pi owner can manage Dictate settings.");
  if (!response.ok) throw new Error("Dictate request failed.");
  const data: Partial<SettingsStatus> | null = await response.json();
  if (!data || (data.backend !== "host" && data.backend !== "openai" && data.backend !== "meta") ||
      typeof data.model !== "string" || !isOpenAIModel(data.model) ||
      typeof data.language !== "string" || typeof data.prompt !== "string" ||
      typeof data.hasKey !== "boolean" || typeof data.removalPending !== "boolean" ||
      typeof data.metaHasKey !== "boolean" || typeof data.metaRemovalPending !== "boolean") {
    throw new Error("Unexpected Dictate status.");
  }
  // Keep only the documented status fields. Raw request and response errors may contain secret data.
  const { backend, model, language, prompt, hasKey, removalPending, metaHasKey, metaRemovalPending } = data;
  return { backend, model, language, prompt, hasKey, removalPending, metaHasKey, metaRemovalPending };
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof SettingsRequestError ? error.message : fallback;
}

function SettingsForm({ readOnly }: { readOnly: boolean }) {
  const [saved, setSaved] = useState<SettingsStatus>();
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [attempt, retry] = useState(0);
  const [pending, setPending] = useState<Change>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState("");
  const currentWrite = useRef<AbortController | null>(null);
  const openAIKeyInput = useRef<HTMLInputElement>(null);
  const metaKeyInput = useRef<HTMLInputElement>(null);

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
        setDraft({});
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
      if (!controller.signal.aborted) setPending(undefined);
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

  const { backend, model, language, prompt } = { ...saved, ...draft };
  const dirty = backend !== saved.backend || model !== saved.model || language !== saved.language || prompt !== saved.prompt;
  const invalidLanguage = !isLanguage(language);
  const disabled = readOnly || pending !== undefined;

  function update(fields: Partial<Settings>) {
    setNotice("");
    setDraft((previous) => ({ ...previous, ...fields }));
  }
  function savePreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !dirty || invalidLanguage || prompt.length > MAX_PROMPT_LENGTH) return;
    void write({ kind: "preferences" }, SETTINGS, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backend, model, language, prompt }),
    });
  }

  function credentialForm(credential: Credential, hasKey: boolean, removalPending: boolean) {
    const { label, route } = credentials[credential];
    const keyInput = credential === "openai" ? openAIKeyInput : metaKeyInput;
    const savePending = pending?.kind === "saveKey" && pending.credential === credential;
    const removePending = pending?.kind === "removeKey" && pending.credential === credential;

    function saveKey(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const input = keyInput.current;
      if (disabled || !input || currentWrite.current) return;
      const key = input.value;
      input.value = "";
      // Meta uses RFC 6750 b64token; OpenAI retains its existing alphabet.
      const allowed = credential === "meta" ? /^[A-Za-z0-9._~+/-]+=*$/ : /^[A-Za-z0-9_-]+$/;
      if (key.length > MAX_KEY_LENGTH || !allowed.test(key)) {
        setNotice("");
        const detail = credential === "meta" ? "Use letters, numbers, or -._~+/ with optional trailing =."
          : "Use letters, numbers, hyphens, and underscores only.";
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
            hasKey ? `${label} API key saved.` : `No ${label} API key is saved. Dictation needs a key when you select ${label}.`}
        </RowNote>
        {readOnly ? null : (
          <form aria-label={`${label} API key`} autoComplete="off" onSubmit={saveKey}>
            <Stack align="stretch" gap="small">
              <Field.Root>
                <Field.Label>{hasKey ? `New ${label} API key` : `${label} API key`}</Field.Label>
                {/* Keep one extra character so an overlong paste fails rather than saving a truncated key. */}
                <Input ref={keyInput} type="password" maxLength={MAX_KEY_LENGTH + 1} readOnly={disabled} autoComplete="off"
                  autoCapitalize="none" spellCheck={false} />
                <Field.Description>Use a dedicated key for Dictate. You can set it before switching to {label}.</Field.Description>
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
      <form aria-label="Transcription settings" onSubmit={savePreferences}>
        <Stack align="stretch" gap="small">
          <RowList>
            <PickRow<Settings["backend"]>
              label="Transcription backend"
              options={backends}
              value={backend}
              presentation="dropdown"
              pending={pending !== undefined}
              {...(readOnly ? {} : { onPick: (value) => update({ backend: value }) })}
            />
          </RowList>
          <RowNote>Host service uses the Pi host’s pi-dictate configuration.</RowNote>
          <Separator />
          <RowHeading>OpenAI</RowHeading>
          <RowNote>When selected, recordings are sent to OpenAI and billed to the account tied to your API key.</RowNote>
          <RowList>
            <PickRow<Settings["model"]>
              label="OpenAI model"
              options={openAIModels}
              value={model}
              presentation="dropdown"
              pending={pending !== undefined}
              {...(readOnly ? {} : { onPick: (value) => update({ model: value }) })}
            />
          </RowList>
          <Field.Root invalid={invalidLanguage}>
            <Field.Label>OpenAI language (optional)</Field.Label>
            <Input value={language} onValueChange={(value) => update({ language: value })} readOnly={disabled}
              maxLength={2} autoCapitalize="none" autoComplete="off" spellCheck={false} />
            <Field.Description>Enter a two-letter lowercase code like en, or leave blank for automatic detection. Only applies to OpenAI.</Field.Description>
            {invalidLanguage ? <Field.Error match>Enter a valid ISO 639-1 code, like en or fr.</Field.Error> : null}
          </Field.Root>
          <Field.Root>
            <Field.Label>OpenAI vocabulary hints (optional)</Field.Label>
            <TextArea rows={3} value={prompt} onValueChange={(value) => update({ prompt: value })}
              readOnly={disabled} maxLength={MAX_PROMPT_LENGTH} />
            <Field.Description>Add names or technical terms OpenAI should expect, up to {MAX_PROMPT_LENGTH} characters. Only applies to OpenAI.</Field.Description>
          </Field.Root>
          {readOnly ? null : (
            <Stack align="start">
              <Button type="submit" pending={pending?.kind === "preferences"}
                disabled={!dirty || invalidLanguage || prompt.length > MAX_PROMPT_LENGTH || (pending !== undefined && pending.kind !== "preferences")}>
                Save settings
              </Button>
            </Stack>
          )}
        </Stack>
      </form>
      {credentialForm("openai", saved.hasKey, saved.removalPending)}
      <Separator />
      <Stack align="stretch" gap="small">
        <RowHeading>Meta</RowHeading>
        <RowNote>
          Meta uses muse-voice-transcribe-1.0. The recording is sent to Meta only after you press Stop. Transcription may take roughly the clip’s length, plus processing time.
        </RowNote>
        {credentialForm("meta", saved.metaHasKey, saved.metaRemovalPending)}
      </Stack>
      <ErrorLine text={error} />
      <Text role="status">{notice}</Text>
    </Stack>
  );
}
