import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { processor } from "../processor.ts";

test("the real worklet captures five minutes only for OpenAI clips, then stops exactly at the sample cap", () => {
  for (const [limit, seconds] of [[300, 300], [60, 60], [600, 60]] as const) {
    const rate = 48_000;
    let frames = 0;
    let ends = 0;
    class Worklet {
      port = {
        postMessage(value: Float32Array | string) {
          if (value === "end") ends++;
          else {
            assert.ok(typeof value !== "string" && !ends);
            frames += value.length;
          }
        },
      };
    }
    const make = runInNewContext(`${processor}\nnew Capture({ processorOptions: { maxSeconds } });`, {
      sampleRate: rate, maxSeconds: limit, AudioWorkletProcessor: Worklet, registerProcessor() {},
    });
    const block = [[new Float32Array(128).fill(0.25)]];
    for (let sample = 0; sample < seconds * rate; sample += 128) {
      assert.equal(make.process(block), sample + 128 < seconds * rate);
    }
    assert.equal(frames, seconds * rate);
    assert.equal(ends, 1);
    assert.equal(make.process(block), false);
  }
});
