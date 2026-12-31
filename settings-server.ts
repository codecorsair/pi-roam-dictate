import { bool, type Context, type Ctx, type FacetHost, method, obj, oneOf, type PiRoamPrincipal, str, ThingId } from "@earendil-works/pi-roam/v1";
import { callerKey, type HttpRequest, type HttpResponse, OneThing, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { removeCredential } from "./credential-removal.ts";
import { DEFAULT_BUILTIN_LANGUAGE, packFor, PACKS } from "./languages.ts";
import type { ModelStore } from "./model-store.ts";
import {
  BACKENDS, BUILTIN_MODES, CLEANUP_LEVELS, DEFAULT_CLEANUP_MODEL, DEFAULT_CLEANUP_URL, DEFAULT_OPENAI_MODEL, isBackend,
  isBuiltinMode, isCleanupLevel, isCleanupModel, isCleanupUrl, isLanguage, MAX_CLEANUP_MODEL_LENGTH, MAX_CLEANUP_URL_LENGTH,
} from "./preferences.ts";
import { dictatePlugin } from "./plugin.ts";
import { DictateSettingsKind } from "./settings.ts";
import { CLEANUP_KEY, KEY, MAX_KEY_LENGTH, MAX_PROMPT_LENGTH, META_KEY, PACKS_ROUTE, SETTINGS, SOURCE_HEADER, type Settings } from "./shared.ts";

const fields = {
  backend: oneOf(...BACKENDS), model: oneOf(DEFAULT_OPENAI_MODEL),
  language: str({ max: 2 }), prompt: str({ max: MAX_PROMPT_LENGTH }),
  token: str(), removing: bool(), metaToken: str(), metaRemoving: bool(),
  builtinMode: oneOf(...BUILTIN_MODES), builtinLanguage: str({ max: 32 }),
  cleanupLevel: oneOf(...CLEANUP_LEVELS), cleanupUrl: str({ max: MAX_CLEANUP_URL_LENGTH }),
  cleanupModel: str({ max: MAX_CLEANUP_MODEL_LENGTH }), cleanupToken: str(), cleanupRemoving: bool(),
};
const rows = dictatePlugin.table("settings", { version: 1, columns: { thing: ThingId, backend: str<Settings["backend"]>(), language: str(), prompt: str(), token: str(), removing: bool() }, key: ["thing"] });
// Leave the installed v1 table intact; old stored clip model IDs are deliberately replaced on read.
const providers = dictatePlugin.table("provider-settings", { version: 1, columns: { thing: ThingId, model: str(), metaToken: str(), metaRemoving: bool() }, key: ["thing"] });
const builtins = dictatePlugin.table("builtin-settings", { version: 1, columns: { thing: ThingId, mode: str<Settings["builtinMode"]>(), language: str() }, key: ["thing"] });
const cleanups = dictatePlugin.table("cleanup-settings", { version: 1, columns: { thing: ThingId, level: str<Settings["cleanupLevel"]>(), url: str(), model: str(), token: str(), removing: bool() }, key: ["thing"] });
const Store = dictatePlugin.local("settings-store", {
  version: 1,
  params: {},
  members: {
    read: method(obj({ thing: ThingId }), obj(fields)),
    write: method(obj({ thing: ThingId, ...fields })),
  },
});

type Credential = { token: string; removing: boolean };
type Selection = Settings & Credential & {
  metaToken: string; metaRemoving: boolean; cleanupToken: string; cleanupRemoving: boolean;
};
type CredentialName = "openai" | "meta" | "cleanup";
const credentialRoutes: Record<string, CredentialName> = { [KEY]: "openai", [META_KEY]: "meta", [CLEANUP_KEY]: "cleanup" };

function credentialFor(selected: Selection, name: CredentialName): Credential {
  if (name === "meta") return { token: selected.metaToken, removing: selected.metaRemoving };
  if (name === "cleanup") return { token: selected.cleanupToken, removing: selected.cleanupRemoving };
  return { token: selected.token, removing: selected.removing };
}

function withCredential(selected: Selection, name: CredentialName, { token, removing }: Credential): Selection {
  if (name === "meta") return { ...selected, metaToken: token, metaRemoving: removing };
  if (name === "cleanup") return { ...selected, cleanupToken: token, cleanupRemoving: removing };
  return { ...selected, token, removing };
}

function retainedTokens(selected: Selection): string[] {
  return [selected.token, selected.metaToken, selected.cleanupToken].filter(Boolean);
}

export async function selection(ctx: Ctx) {
  const thing = (await ctx.get(OneThing, { kind: DictateSettingsKind.name })).thing.value;
  if (!thing) return undefined;
  const store = await ctx.get(Store, {});
  return { thing, store, selected: await store.read({ thing }, ctx) };
}

export async function isOwner(ctx: Ctx): Promise<boolean> {
  const caller = ctx.principal as PiRoamPrincipal | undefined;
  return caller?.kind === "person" && (await ctx.get(OwnerAccess, { callerKey: callerKey(caller) })).owner.value;
}

export function browserSource(request: HttpRequest): boolean {
  return request.headers.get(SOURCE_HEADER) === "browser" && !request.headers.has("content-encoding");
}

const noStore = { "Cache-Control": "no-store" };
export function codeResponse(status: number, code: string): HttpResponse {
  return { kind: "json", status, headers: noStore, value: { code } };
}

function status(selected: Selection): HttpResponse {
  const { token, removing, metaToken, metaRemoving, cleanupToken, cleanupRemoving, ...settings } = selected;
  return { kind: "json", headers: noStore, value: {
    ...settings, hasKey: token !== "" || removing, removalPending: removing,
    metaHasKey: metaToken !== "" || metaRemoving, metaRemovalPending: metaRemoving,
    cleanupHasKey: cleanupToken !== "" || cleanupRemoving, cleanupRemovalPending: cleanupRemoving,
  } };
}

function settingsOf(input: unknown): Settings | undefined {
  if (!input || typeof input !== "object" || !("backend" in input) || !("language" in input) || !("prompt" in input) || !("model" in input) ||
      !("builtinMode" in input) || !("builtinLanguage" in input) ||
      !("cleanupLevel" in input) || !("cleanupUrl" in input) || !("cleanupModel" in input)) return;
  const { backend, model, language, prompt, builtinMode, builtinLanguage, cleanupLevel, cleanupUrl, cleanupModel } = input;
  if (Object.keys(input).length !== 9 || !isBackend(backend) || !isBuiltinMode(builtinMode) ||
      typeof builtinLanguage !== "string" || !packFor(builtinLanguage) ||
      !isCleanupLevel(cleanupLevel) || !isCleanupUrl(cleanupUrl) || !isCleanupModel(cleanupModel) ||
      model !== DEFAULT_OPENAI_MODEL || typeof language !== "string" || !isLanguage(language) ||
      typeof prompt !== "string" || prompt.length > MAX_PROMPT_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) return;
  return { backend, model, language, prompt, builtinMode, builtinLanguage, cleanupLevel, cleanupUrl, cleanupModel };
}

export function serveSettings(
  host: FacetHost<PiRoamPrincipal>, invalidateRealtime: (code: "mode_changed" | "openai_key_unavailable") => void,
  models: () => ModelStore,
) {
  thingServer(host, DictateSettingsKind, { implement: () => ({}) });
  host.serve(Store, (_params, self) => {
    const cleanupTable = self.table(cleanups);
    const table = self.table(rows);
    const providerTable = self.table(providers);
    const builtinTable = self.table(builtins);
    const read = async (thing: ThingId, ctx: Context): Promise<Selection> => self.tx(async (tx) => {
      const row = await tx.get(table, { thing });
      const provider = await tx.get(providerTable, { thing });
      const builtin = await tx.get(builtinTable, { thing });
      const cleanup = await tx.get(cleanupTable, { thing });
      return {
        // Any saved choice or key wrote a row, so only a setup nobody configured starts on the built-in backend.
        backend: row?.backend ?? "builtin", language: row?.language ?? "", prompt: row?.prompt ?? "",
        token: row?.token ?? "", removing: row?.removing ?? false,
        model: DEFAULT_OPENAI_MODEL, metaToken: provider?.metaToken ?? "", metaRemoving: provider?.metaRemoving ?? false,
        builtinMode: builtin?.mode ?? "realtime", builtinLanguage: builtin?.language ?? DEFAULT_BUILTIN_LANGUAGE,
        // Nothing is sent without a key, so saving one is what turns cleanup on.
        cleanupLevel: cleanup?.level ?? "clarity", cleanupUrl: cleanup?.url ?? DEFAULT_CLEANUP_URL,
        cleanupModel: cleanup?.model ?? DEFAULT_CLEANUP_MODEL,
        cleanupToken: cleanup?.token ?? "", cleanupRemoving: cleanup?.removing ?? false,
      };
    }, ctx);
    const active = self.get(OneThing, { kind: DictateSettingsKind.name });
    const secrets = self.get(Secrets, {});
    self.open(async (ctx) => {
      const thing = active.thing.value;
      if (!thing) return;
      await secrets.keepOnly({ thing, tokens: retainedTokens(await read(thing, ctx)) }, ctx);
    }, () => {});
    return {
      read: ({ thing }, ctx) => read(thing, ctx),
      write: async ({
        thing, model, metaToken, metaRemoving, builtinMode, builtinLanguage,
        cleanupLevel, cleanupUrl, cleanupModel, cleanupToken, cleanupRemoving, ...row
      }, ctx) => {
        await self.tx(async (tx) => {
          await tx.put(table, { thing, ...row });
          await tx.put(providerTable, { thing, model, metaToken, metaRemoving });
          await tx.put(builtinTable, { thing, mode: builtinMode, language: builtinLanguage });
          await tx.put(cleanupTable, {
            thing, level: cleanupLevel, url: cleanupUrl, model: cleanupModel, token: cleanupToken, removing: cleanupRemoving,
          });
        }, ctx);
        return null;
      },
    };
  });

  // No Chord remote method takes the key. It enters directly through this bounded owner-only HTTP body.
  let updating = false;
  async function handle(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
    const write = request.method !== "GET";
    if (!browserSource(request) || (write && request.headers.get("origin") !== request.origin) || !(await isOwner(ctx))) {
      return codeResponse(403, "forbidden");
    }
    if (!write) {
      const current = await selection(ctx);
      return current ? status(current.selected) : codeResponse(503, "unavailable");
    }
    if (updating) return codeResponse(409, "busy");
    updating = true;
    try {
      if (request.path === SETTINGS) {
        if (request.headers.get("content-type") !== "application/json") return codeResponse(415, "unsupported_media_type");
        const settings = settingsOf(await request.json(4096));
        if (!settings) return codeResponse(400, "invalid_settings");
        const current = await selection(ctx);
        if (!current) return codeResponse(503, "unavailable");
        if (!(await isOwner(ctx))) return codeResponse(403, "forbidden");
        const value = { ...current.selected, ...settings };
        // A saved key is for the server it was saved with: it never follows a changed URL elsewhere.
        const moved = value.cleanupUrl !== current.selected.cleanupUrl && value.cleanupToken !== "";
        if (moved) Object.assign(value, { cleanupToken: "", cleanupRemoving: false });
        await current.store.write({ thing: current.thing, ...value }, ctx);
        if (moved) await (await ctx.get(Secrets, {})).keepOnly({ thing: current.thing, tokens: retainedTokens(value) }, ctx);
        const before = current.selected;
        // A change of what a live recording is being recognized with ends it.
        if ((before.backend === "openai-realtime" && value.backend !== "openai-realtime") ||
            (before.backend === "builtin" && (value.backend !== "builtin" || value.builtinMode !== "realtime" ||
              value.builtinLanguage !== before.builtinLanguage))) invalidateRealtime("mode_changed");
        return status(value);
      }
      const name = credentialRoutes[request.path]!;
      if (request.method === "DELETE") {
        const current = await selection(ctx);
        if (!current) return codeResponse(503, "unavailable");
        const { thing, store, selected } = current;
        const secrets = await ctx.get(Secrets, {});
        if (!(await isOwner(ctx))) return codeResponse(403, "forbidden");
        const removed = withCredential(selected, name, { token: "", removing: false });
        await removeCredential(credentialFor(selected, name),
          async (value) => {
            await store.write({ thing, ...withCredential(selected, name, value) }, ctx);
            if (name === "openai") invalidateRealtime("openai_key_unavailable");
          },
          () => secrets.keepOnly({ thing, tokens: retainedTokens(removed) }, ctx));
        return status(removed);
      }
      if (request.headers.get("content-type") !== "text/plain; charset=utf-8") return codeResponse(415, "unsupported_media_type");
      const key = new Uint8Array(MAX_KEY_LENGTH);
      let size = 0;
      try {
        for await (const part of request.body(MAX_KEY_LENGTH)) {
          key.set(part, size);
          size += part.byteLength;
        }
        const bytes = key.subarray(0, size);
        if (!size || !keyChecks[name](bytes)) return codeResponse(400, "invalid_key");
        const current = await selection(ctx);
        if (!current) return codeResponse(503, "unavailable");
        const { thing, store, selected } = current;
        const secrets = await ctx.get(Secrets, {});
        if (!(await isOwner(ctx))) return codeResponse(403, "forbidden");
        const token = await secrets.put({ thing, value: bytes }, ctx);
        const value = withCredential(selected, name, { token, removing: false });
        await store.write({ thing, ...value }, ctx);
        if (name === "openai") invalidateRealtime("openai_key_unavailable");
        await secrets.keepOnly({ thing, tokens: retainedTokens(value) }, ctx);
        return status(value);
      } finally {
        key.fill(0);
      }
    } finally {
      updating = false;
    }
  }
  // Model packs: owner-only too, and writes same-origin, as they spend the host's disk and network.
  async function packs(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
    const write = request.method !== "GET";
    if (!browserSource(request) || (write && request.headers.get("origin") !== request.origin) || !(await isOwner(ctx))) {
      return codeResponse(403, "forbidden");
    }
    const store = models();
    if (write) {
      if (request.headers.get("content-type") !== "application/json") return codeResponse(415, "unsupported_media_type");
      const input = await request.json(256) as { pack?: unknown; action?: unknown } | null;
      const id = PACKS.find((pack) => pack.id === input?.pack)?.id;
      if (!id || (input?.action !== "download" && input?.action !== "remove")) return codeResponse(400, "invalid_pack");
      if (!(await isOwner(ctx))) return codeResponse(403, "forbidden");
      if (input.action === "download") void store.download(id).catch(() => {});
      else await store.remove(id);
    }
    return { kind: "json", headers: noStore, value: { packs: store.status() } };
  }

  return {
    [`GET ${PACKS_ROUTE}`]: { handler: packs },
    [`POST ${PACKS_ROUTE}`]: { handler: packs },
    [`GET ${SETTINGS}`]: { handler: handle },
    [`PUT ${SETTINGS}`]: { handler: handle },
    [`PUT ${KEY}`]: { handler: handle },
    [`DELETE ${KEY}`]: { handler: handle },
    [`PUT ${META_KEY}`]: { handler: handle },
    [`DELETE ${META_KEY}`]: { handler: handle },
    [`PUT ${CLEANUP_KEY}`]: { handler: handle },
    [`DELETE ${CLEANUP_KEY}`]: { handler: handle },
  };
}

function isKeyByte(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) ||
    (byte >= 48 && byte <= 57) || byte === 45 || byte === 95;
}

const keyChecks: Record<CredentialName, (bytes: Uint8Array) => boolean> = {
  openai: (bytes) => bytes.every(isKeyByte),
  meta: isMetaKey,
  // Any compatible server's key: printable ASCII without spaces.
  cleanup: (bytes) => bytes.every((byte) => byte >= 0x21 && byte <= 0x7e),
};

// RFC 6750 b64token, checked in-place so the wipe also covers validation.
function isMetaKey(bytes: Uint8Array): boolean {
  let core = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte === 61) continue; // '=' padding must follow the core.
    if (i !== core || !(isKeyByte(byte) || byte === 46 || byte === 126 || byte === 43 || byte === 47)) return false;
    core++;
  }
  return core > 0;
}
