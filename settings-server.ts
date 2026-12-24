import { bool, type Context, type Ctx, type FacetHost, method, obj, oneOf, type PiRoamPrincipal, str, ThingId } from "@earendil-works/pi-roam/v1";
import { callerKey, type HttpRequest, type HttpResponse, OneThing, OwnerAccess, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { removeCredential } from "./credential-removal.ts";
import { isLanguage } from "./preferences.ts";
import { dictatePlugin } from "./plugin.ts";
import { DictateSettingsKind } from "./settings.ts";
import { KEY, MAX_KEY_LENGTH, MAX_PROMPT_LENGTH, SETTINGS, SOURCE_HEADER, type Settings } from "./shared.ts";

const fields = {
  backend: oneOf("host", "openai"), language: str({ max: 2 }), prompt: str({ max: MAX_PROMPT_LENGTH }), token: str(), removing: bool(),
};
const rows = dictatePlugin.table("settings", { version: 1, columns: { thing: ThingId, backend: str<Settings["backend"]>(), language: str(), prompt: str(), token: str(), removing: bool() }, key: ["thing"] });
const defaults = { backend: "host", language: "", prompt: "", token: "", removing: false } as const;
const Store = dictatePlugin.local("settings-store", {
  version: 1,
  params: {},
  members: {
    read: method(obj({ thing: ThingId }), obj(fields)),
    write: method(obj({ thing: ThingId, ...fields })),
  },
});

type Selection = Settings & { token: string; removing: boolean };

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

function status({ backend, language, prompt, token, removing }: Selection): HttpResponse {
  return { kind: "json", headers: noStore, value: { backend, language, prompt, hasKey: token !== "" || removing, removalPending: removing } };
}

function settingsOf(input: unknown): Settings | undefined {
  if (!input || typeof input !== "object" || !("backend" in input) || !("language" in input) || !("prompt" in input)) return;
  const { backend, language, prompt } = input;
  if (Object.keys(input).length !== 3 || (backend !== "openai" && backend !== "host") ||
      typeof language !== "string" || !isLanguage(language) ||
      typeof prompt !== "string" || prompt.length > MAX_PROMPT_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) return;
  return { backend, language, prompt };
}

export function serveSettings(host: FacetHost<PiRoamPrincipal>) {
  thingServer(host, DictateSettingsKind, { implement: () => ({}) });
  host.serve(Store, (_params, self) => {
    const table = self.table(rows);
    const read = async (thing: ThingId, ctx: Context): Promise<Selection> => {
      const row = await self.tx((tx) => tx.get(table, { thing }), ctx);
      return row ? { backend: row.backend, language: row.language, prompt: row.prompt, token: row.token, removing: row.removing } : defaults;
    };
    const active = self.get(OneThing, { kind: DictateSettingsKind.name });
    const secrets = self.get(Secrets, {});
    self.open(async (ctx) => {
      const thing = active.thing.value;
      if (!thing) return;
      const { token } = await read(thing, ctx);
      await secrets.keepOnly({ thing, tokens: token ? [token] : [] }, ctx);
    }, () => {});
    return {
      read: ({ thing }, ctx) => read(thing, ctx),
      write: async (row, ctx) => {
        await self.tx((tx) => { tx.put(table, row); }, ctx);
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
        const value = { ...settings, token: current.selected.token, removing: current.selected.removing };
        await current.store.write({ thing: current.thing, ...value }, ctx);
        return status(value);
      }
      if (request.method === "DELETE") {
        const current = await selection(ctx);
        if (!current) return codeResponse(503, "unavailable");
        const { thing, store, selected } = current;
        const secrets = await ctx.get(Secrets, {});
        if (!(await isOwner(ctx))) return codeResponse(403, "forbidden");
        return status(await removeCredential(selected,
          (value) => store.write({ thing, ...value }, ctx),
          () => secrets.keepOnly({ thing }, ctx)));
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
        if (!size || !bytes.every(isKeyByte)) return codeResponse(400, "invalid_key");
        const current = await selection(ctx);
        if (!current) return codeResponse(503, "unavailable");
        const { thing, store, selected } = current;
        const secrets = await ctx.get(Secrets, {});
        if (!(await isOwner(ctx))) return codeResponse(403, "forbidden");
        const token = await secrets.put({ thing, value: bytes }, ctx);
        const value = { ...selected, token, removing: false };
        await store.write({ thing, ...value }, ctx);
        await secrets.keepOnly({ thing, tokens: [token] }, ctx);
        return status(value);
      } finally {
        key.fill(0);
      }
    } finally {
      updating = false;
    }
  }
  return {
    [`GET ${SETTINGS}`]: { handler: handle },
    [`PUT ${SETTINGS}`]: { handler: handle },
    [`PUT ${KEY}`]: { handler: handle },
    [`DELETE ${KEY}`]: { handler: handle },
  };
}

function isKeyByte(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) ||
    (byte >= 48 && byte <= 57) || byte === 45 || byte === 95;
}
