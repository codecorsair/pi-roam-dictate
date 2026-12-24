import { Button, Field, Input, Separator, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { PAGE_SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { ErrorLine, PickRow, RowHeading, RowList, RowNote, useMe, type ThingSettingsProps } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { isLanguage } from "./preferences.ts";
import type { DictateSettingsKind } from "./settings.ts";
import { KEY, MAX_KEY_LENGTH, MAX_PROMPT_LENGTH, SETTINGS, SOURCE_HEADER, type Settings } from "./shared.ts";

type SettingsStatus = Settings & { hasKey: boolean; removalPending: boolean };
type Change = "preferences" | "saveKey" | "removeKey";
const backends = [
  { value: "host", label: "Host service" },
  { value: "openai", label: "OpenAI" },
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
  const response = await fetch(route, { ...init, headers, signal, credentials: "omit", redirect: "error", cache: "no-store" });
  if (response.status === 401) throw new SettingsRequestError("Sign in again to manage Dictate settings.");
  if (response.status === 403) throw new SettingsRequestError("Only the Pi owner can manage Dictate settings.");
  if (!response.ok) throw new Error("Dictate request failed.");
  const data: Partial<SettingsStatus> | null = await response.json();
  if (!data || (data.backend !== "host" && data.backend !== "openai") || typeof data.hasKey !== "boolean" ||
      typeof data.language !== "string" || typeof data.prompt !== "string" || typeof data.removalPending !== "boolean") {
    throw new Error("Unexpected Dictate status.");
  }
  // Keep only the documented status fields. Raw request and response errors may contain secret data.
  return { backend: data.backend, language: data.language, prompt: data.prompt, hasKey: data.hasKey, removalPending: data.removalPending };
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
  const keyInput = useRef<HTMLInputElement>(null);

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
      if (change === "preferences") setDraft({});
      setNotice(change === "preferences" ? "Dictate settings saved." : change === "saveKey" ? "OpenAI API key saved." : "OpenAI API key removed.");
    } catch (failure) {
      if (!controller.signal.aborted) {
        const fallback = change === "preferences" ? "Couldn’t save Dictate settings. Try again."
          : change === "saveKey" ? "Couldn’t save the OpenAI API key. Enter it again to retry."
          : "Couldn’t remove the OpenAI API key. Try again.";
        setError(errorText(failure, fallback));
        // A failed removal can have already disabled the key. Refresh the persisted status without clearing drafts.
        if (change === "removeKey") {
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

  const { backend, language, prompt } = { ...saved, ...draft };
  const dirty = backend !== saved.backend || language !== saved.language || prompt !== saved.prompt;
  const invalidLanguage = !isLanguage(language);
  const disabled = readOnly || pending !== undefined;

  function update(fields: Partial<Settings>) {
    setNotice("");
    setDraft((previous) => ({ ...previous, ...fields }));
  }
  function savePreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !dirty || invalidLanguage || prompt.length > MAX_PROMPT_LENGTH) return;
    void write("preferences", SETTINGS, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backend, language, prompt }),
    });
  }
  function saveKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = keyInput.current;
    if (disabled || !input || currentWrite.current) return;
    const key = input.value;
    input.value = "";
    if (key.length === 0 || key.length > MAX_KEY_LENGTH || /[^A-Za-z0-9_-]/.test(key)) {
      setNotice("");
      setError(`Enter an OpenAI API key of at most ${MAX_KEY_LENGTH} characters. Use letters, numbers, hyphens, and underscores only.`);
      input.focus();
      return;
    }
    void write("saveKey", KEY, {
      method: "PUT",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: new TextEncoder().encode(key),
    });
  }
  function removeKey() {
    if (disabled || !saved?.hasKey || currentWrite.current) return;
    if (keyInput.current) keyInput.current.value = "";
    void write("removeKey", KEY, { method: "DELETE" });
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
          <RowNote>
            Host service uses the Pi host’s pi-dictate configuration. OpenAI sends recordings to OpenAI and bills the account tied to your API key.
          </RowNote>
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
              <Button type="submit" pending={pending === "preferences"}
                disabled={!dirty || invalidLanguage || prompt.length > MAX_PROMPT_LENGTH || (pending !== undefined && pending !== "preferences")}>
                Save settings
              </Button>
            </Stack>
          )}
        </Stack>
      </form>
      <Separator />
      <Stack align="stretch" gap="small">
        <RowHeading>OpenAI API key</RowHeading>
        <RowNote>
          {saved.removalPending ? "Key removal is pending. Retry removal or save a replacement to use OpenAI again." :
            saved.hasKey ? "An OpenAI API key is saved." : "No OpenAI API key is saved. Dictation needs a key when you select OpenAI."}
        </RowNote>
        {readOnly ? null : (
          <form aria-label="OpenAI API key" autoComplete="off" onSubmit={saveKey}>
            <Stack align="stretch" gap="small">
              <Field.Root>
                <Field.Label>{saved.hasKey ? "New OpenAI API key" : "OpenAI API key"}</Field.Label>
                {/* Keep one extra character so an overlong paste fails rather than saving a truncated key. */}
                <Input ref={keyInput} type="password" maxLength={MAX_KEY_LENGTH + 1} readOnly={disabled} autoComplete="off"
                  autoCapitalize="none" spellCheck={false} />
                <Field.Description>Use a dedicated key for Dictate. You can set it while using the host service.</Field.Description>
              </Field.Root>
              <Stack direction="row" gap="small" wrap="wrap">
                <Button type="submit" hierarchy="secondary" pending={pending === "saveKey"}
                  disabled={pending !== undefined && pending !== "saveKey"}>{saved.hasKey ? "Replace key" : "Save key"}</Button>
                {saved.hasKey ? (
                  <Button type="button" hierarchy="tertiary" semantic="negative" onClick={removeKey}
                    pending={pending === "removeKey"} disabled={pending !== undefined && pending !== "removeKey"}>Remove key</Button>
                ) : null}
              </Stack>
            </Stack>
          </form>
        )}
      </Stack>
      <ErrorLine text={error} />
      <Text role="status">{notice}</Text>
    </Stack>
  );
}
