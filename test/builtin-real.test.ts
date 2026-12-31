import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { builtinEngine, type Recording } from "../engine.ts";
import { PACKS, VAD } from "../languages.ts";

// The one test with the real runtime and model. DICTATE_MODELS names a folder holding the English pack and the voice
// detector, such as a Pi's cache after its first dictation (<cache>/jbcode.dictate/models).
const models = process.env.DICTATE_MODELS ?? "";
const model = join(models, PACKS[0]!.file), vad = join(models, VAD.file);
const skip = !(models && existsSync(model) && existsSync(vad)) && "set DICTATE_MODELS to the downloaded models";

test("loads the model and transcribes speech, as a clip and live", { skip, timeout: 60_000 }, async (t) => {
  const engine = builtinEngine({ script: {
    thread: fileURLToPath(new URL("../tinyasr/thread.js", import.meta.url)),
    wasm: fileURLToPath(new URL("../tinyasr/tinyasr-mt-relaxed.wasm", import.meta.url)),
  } });
  t.after(() => engine.dispose());
  // 11 s of John F. Kennedy's inaugural address (public domain), 16 kHz mono PCM16; brought to the browser's 24 kHz.
  const wav = await readFile(new URL("fixtures/jfk.wav", import.meta.url));
  const source = wav.subarray(wav.indexOf("data") + 8);
  const pcm = Buffer.alloc(Math.floor(source.length / 2 * 1.5) * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(source.readInt16LE(Math.floor(i / 1.5) * 2), i * 2);
  const recording: Recording = { model, vad, language: "en", context: "" };
  const signal = new AbortController().signal;
  const expected = /ask not what your country can do for you/i;

  assert.match(await engine.transcribe(recording, pcm, signal), expected);

  const previews: string[] = [];
  const turn = await engine.live(recording, signal, (text) => previews.push(text));
  for (let at = 0; at < pcm.length; at += 4_800) turn.append(pcm.subarray(at, at + 4_800));
  assert.match(await turn.finish(), expected);
  turn.close();
  assert.ok(previews.length > 1, "text arrived while the audio did");
});
