import { Button, Input, Stack, Text } from "@earendil-works/elanor-react";
import { PAGE_SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { ErrorLine, RowHeading, RowNote } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { LANGUAGE_NAMES, PACKS } from "./languages.ts";
import styles from "./web.module.css";
import type { PackStatus } from "./model-store.ts";
import { PACKS_ROUTE, SOURCE_HEADER } from "./shared.ts";

const POLL_MS = 1_000;
const PAGE_SIZE = 8;
const megabytes = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
// A row is titled by its languages; dialects and scripts ("Arabic (Egyptian)") are counted below, and still searched.
const CATALOGUE = PACKS.map((pack) => {
  const names = pack.languages.map((code) => LANGUAGE_NAMES[code]!);
  const languages = [...new Set(names.map((name) => name.replace(/ \(.*\)$/, "")))];
  return { pack, title: languages.join(", "), variants: names.length > languages.length ? names.length : 0, names: names.join(", ") };
});

async function request(signal: AbortSignal | undefined, change?: { pack: string; action: "download" | "remove" }): Promise<PackStatus[]> {
  const response = await fetch(PACKS_ROUTE, {
    method: change ? "POST" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal: signal ?? null,
    headers: {
      Authorization: `Bearer ${sessionStorage.getItem(PAGE_SIGN_IN_STORAGE)}`, [SOURCE_HEADER]: "browser",
      ...(change ? { "Content-Type": "application/json" } : {}),
    },
    body: change ? JSON.stringify(change) : null,
  });
  const data = response.ok ? await response.json() as { packs?: PackStatus[] } : undefined;
  if (!data?.packs) throw new Error("Dictate request failed.");
  return data.packs;
}

/** The built-in backend's language models on this host: what is here, and fetching or deleting one. */
export function PackList({ readOnly }: { readOnly: boolean }) {
  const [status, setStatus] = useState<PackStatus[]>();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const downloading = status?.some((pack) => pack.state === "downloading") ?? false;

  useEffect(() => {
    const read = new AbortController();
    let timer: number | undefined;
    const refresh = () => request(read.signal).then((packs) => {
      if (read.signal.aborted) return;
      setStatus(packs);
      setError(undefined);
      if (packs.some((pack) => pack.state === "downloading")) timer = window.setTimeout(refresh, POLL_MS);
    }, () => {
      if (read.signal.aborted) return;
      setError("Couldn’t load the language models. Try again.");
      if (downloading) timer = window.setTimeout(refresh, POLL_MS);
    });
    void refresh();
    return () => {
      read.abort();
      clearTimeout(timer);
    };
  }, [attempt, downloading]);

  async function change(pack: string, action: "download" | "remove") {
    try {
      setStatus(await request(undefined, { pack, action }));
      setError(undefined);
    } catch {
      setError("Couldn’t change the language model. Try again.");
    }
  }

  const query = filter.trim().toLowerCase();
  const rows = CATALOGUE.map((row) => ({ ...row, current: status?.find((item) => item.id === row.pack.id) }));
  // Collapsed, the list keeps what is on the host or on its way. A search matches a language’s name or its code.
  const matches = rows.filter(({ pack, current, names }) => open
    ? !query || names.toLowerCase().includes(query) || pack.languages.some((code) => code.toLowerCase() === query)
    : current !== undefined && (current.state !== "missing" || current.failed));
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const at = Math.min(page, pages - 1);
  const shown = open ? matches.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE) : matches;

  return (
    <Stack align="stretch" gap="small" data-dictate-packs="">
      <RowHeading>Built-in language models</RowHeading>
      {open ? (
        <Input aria-label="Search languages" placeholder="Search languages" value={filter}
          onValueChange={(value) => { setFilter(value); setPage(0); }} autoComplete="off" spellCheck={false} />
      ) : null}
      {status && !shown.length ? <RowNote>{open ? `No language matches “${filter.trim()}”.` : "None downloaded yet."}</RowNote> : null}
      {status && shown.length ? (
        <ul className={styles.packs}>
          {shown.map(({ pack, current, title, variants }) => {
            const state = current?.state ?? "missing";
            const action = state === "missing" ? "Download" : state === "downloading" ? "Cancel" : "Remove";
            return (
              <li key={pack.id} className={styles.pack} data-dictate-pack={pack.id}>
                <div className={styles.packText}>
                  <span>{title}</span>
                  <span className={styles.packState} data-state={current?.failed ? "failed" : state}>
                    {state === "downloading" ? `Downloading ${Math.round(100 * (current?.received ?? 0) / pack.bytes)}% of ${megabytes(pack.bytes)}`
                      : state === "installed" ? `Downloaded · ${megabytes(pack.bytes)}`
                      : current?.failed ? `Download failed · ${megabytes(pack.bytes)}` : megabytes(pack.bytes)}
                    {variants ? ` · ${variants} variants` : ""}
                  </span>
                </div>
                {readOnly ? null : (
                  <Button type="button" hierarchy={state === "missing" ? "secondary" : "tertiary"}
                    aria-label={`${action === "Cancel" ? "Cancel download of" : action} ${title}`}
                    onClick={() => void change(pack.id, state === "missing" ? "download" : "remove")}>
                    {action}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {open && pages > 1 ? (
        <nav className={styles.pager} aria-label="Language pages">
          <Button type="button" hierarchy="tertiary" disabled={at === 0} onClick={() => setPage(at - 1)}>Previous</Button>
          <Text role="status">Page {at + 1} of {pages}</Text>
          <Button type="button" hierarchy="tertiary" disabled={at === pages - 1} onClick={() => setPage(at + 1)}>Next</Button>
        </nav>
      ) : null}
      <Stack align="start">
        <Button type="button" hierarchy="tertiary" aria-expanded={open}
          onClick={() => { setOpen(!open); setFilter(""); setPage(0); }}>
          {open ? "Show downloaded only" : "Show all languages"}
        </Button>
      </Stack>
      <ErrorLine text={error} />
      {error && !status ? <Button type="button" hierarchy="secondary" onClick={() => setAttempt(attempt + 1)}>Retry</Button> : null}
    </Stack>
  );
}
