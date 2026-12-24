import { BROWSER_RATE } from "./shared.ts";

/**
 * Continuous mono box resampler. Integer ticks avoid accumulated phase error:
 * each input sample spans BROWSER_RATE ticks and each output spans inputRate.
 * Carry each partially accumulated output across worklet messages. A final
 * incomplete interval is discarded, so N input samples yield floor(N*24k/rate).
 */
export function resampler(inputRate: number): (samples: Float32Array) => Float32Array {
  if (inputRate === BROWSER_RATE) return (samples) => samples;
  let used = 0;
  let sum = 0;
  return (samples) => {
    const output = new Float32Array(Math.floor((used + samples.length * BROWSER_RATE) / inputRate));
    let offset = 0;
    for (const sample of samples) {
      let left = BROWSER_RATE;
      while (left > 0) {
        const ticks = Math.min(left, inputRate - used);
        sum += sample * ticks;
        used += ticks;
        left -= ticks;
        if (used === inputRate) {
          output[offset++] = sum / inputRate;
          used = 0;
          sum = 0;
        }
      }
    }
    return output;
  };
}
