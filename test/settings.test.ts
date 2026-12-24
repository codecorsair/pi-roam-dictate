import assert from "node:assert/strict";
import { test } from "node:test";
import { removeCredential } from "../credential-removal.ts";
import { isLanguage } from "../preferences.ts";

test("failed removal persists a retryable disabled selection across reload", async () => {
  let persisted = { token: "opaque", removing: false, backend: "openai" };
  let stored = true;
  const save = async (selection: typeof persisted) => { persisted = selection; };
  await assert.rejects(removeCredential(persisted, save, async () => { throw Error("vault unavailable"); }));
  assert.deepEqual(persisted, { token: "opaque", removing: true, backend: "openai" });
  assert(stored);
  const retried = await removeCredential({ ...persisted }, save, async () => { stored = false; });
  assert.deepEqual(retried, { token: "", removing: false, backend: "openai" });
  assert.deepEqual(persisted, retried);
  assert(!stored);
});

test("language accepts assigned lowercase ISO 639-1 codes or automatic detection", () => {
  for (const language of ["", "en", "fr", "zh", "zu"]) assert(isLanguage(language));
  for (const language of ["EN", "zz", "bh", "iw", "eN", "en-US", "en\n"]) assert(!isLanguage(language));
});
