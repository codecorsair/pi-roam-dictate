import { MAX_SECONDS, OPENAI_CLIP_MAX_SECONDS } from "./audio-limits.ts";
import { CAPTURE_NAME } from "./shared.ts";

// Runs in AudioWorkletGlobalScope, not the page bundle. Input is downmixed by Web Audio.
export const processor = `
class Capture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const seconds = options?.processorOptions?.maxSeconds === ${OPENAI_CLIP_MAX_SECONDS}
      ? ${OPENAI_CLIP_MAX_SECONDS} : ${MAX_SECONDS};
    this.left = Math.floor(seconds * sampleRate);
    this.buffer = new Float32Array(Math.floor(sampleRate / 10));
    this.used = 0;
    this.ended = false;
    this.port.onmessage = () => this.finish();
  }
  flush() {
    if (this.used === 0) return;
    const samples = this.buffer.slice(0, this.used);
    this.port.postMessage(samples, [samples.buffer]);
    this.used = 0;
  }
  finish() {
    if (this.ended) return;
    this.ended = true;
    this.flush();
    this.port.postMessage('end');
  }
  process(inputs) {
    if (this.ended) return false;
    const samples = inputs[0]?.[0];
    if (samples) {
      for (let i = 0; i < samples.length && this.left > 0; i++, this.left--) {
        this.buffer[this.used++] = samples[i];
        if (this.used === this.buffer.length) this.flush();
      }
    }
    if (this.left === 0) this.finish();
    return !this.ended;
  }
}
registerProcessor(${JSON.stringify(CAPTURE_NAME)}, Capture);
`;
