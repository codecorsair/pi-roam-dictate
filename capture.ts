import { BROWSER_RATE, CAPTURE_NAME, CAPTURE_PROCESSOR, MAX_SECONDS } from "./shared.ts";

export function pcm16(samples: Float32Array): ArrayBuffer {
  const result = new ArrayBuffer(samples.length * 2);
  const view = new DataView(result);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(i * 2, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true);
  }
  return result;
}

export type Capture = {
  readonly ready: Promise<void>;
  readonly finish: () => Promise<ArrayBuffer>;
};

/** Must start inside the click: iOS needs activation to resume Web Audio. */
export function capture(signal: AbortSignal, full: () => void, lost: () => void): Capture {
  const audio = new AudioContext();
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let samples: Float32Array[] = [];
  let count = 0;
  const limit = Math.floor(audio.sampleRate * MAX_SECONDS);
  let ended = false;
  let stopping = false;
  let flush: (() => void) | undefined;

  function release() {
    if (node) {
      node.port.onmessage = null;
      node.port.close();
      node.disconnect();
    }
    source?.disconnect();
    stream?.getTracks().forEach((track) => track.stop());
    if (audio.state !== "closed") void audio.close().catch(() => undefined);
  }
  function abort() {
    release();
    samples = [];
    flush?.();
  }
  signal.addEventListener("abort", abort, { once: true });

  const mic = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false }).then((obtained) => {
    stream = obtained;
    if (signal.aborted) release(); // Cancelling the UI cannot dismiss a browser permission prompt.
    signal.throwIfAborted();
  });
  const ready = Promise.all([audio.resume(), mic]).then(async () => {
    signal.throwIfAborted();
    await audio.audioWorklet.addModule(CAPTURE_PROCESSOR);
    signal.throwIfAborted();
    source = audio.createMediaStreamSource(stream!);
    node = new AudioWorkletNode(audio, CAPTURE_NAME, { channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (data === "end") {
        ended = true;
        flush?.();
        if (!stopping) full();
      } else if (data instanceof Float32Array && count + data.length <= limit) {
        samples.push(data);
        count += data.length;
      }
    };
    node.onprocessorerror = lost;
    for (const track of stream!.getAudioTracks()) track.addEventListener("ended", lost, { once: true });
    // The processor never writes into its output buffer: no live microphone playback.
    source.connect(node).connect(audio.destination);
  });

  return {
    ready,
    finish: async () => {
      await ready;
      signal.throwIfAborted();
      stopping = true;
      if (!ended) {
        // Stop the physical mic immediately; flush the processor's already captured tail.
        stream?.getTracks().forEach((track) => track.stop());
        await new Promise<void>((resolve, reject) => {
          const wait = window.setTimeout(() => reject(new Error("Microphone stopped responding.")), 1000);
          flush = () => {
            clearTimeout(wait);
            resolve();
          };
          node!.port.postMessage("stop");
        });
      }
      release();
      signal.throwIfAborted();
      if (count === 0) return new ArrayBuffer(0);
      const input = new AudioBuffer({ numberOfChannels: 1, length: count, sampleRate: audio.sampleRate });
      const mono = input.getChannelData(0);
      let offset = 0;
      for (const chunk of samples) {
        mono.set(chunk, offset);
        offset += chunk.length;
      }
      samples = [];
      if (audio.sampleRate === BROWSER_RATE) return pcm16(mono);
      const length = Math.floor(count * BROWSER_RATE / audio.sampleRate);
      if (length === 0) return new ArrayBuffer(0);
      const offline = new OfflineAudioContext(1, length, BROWSER_RATE);
      const resample = offline.createBufferSource();
      resample.buffer = input;
      resample.connect(offline.destination);
      resample.start();
      return pcm16((await offline.startRendering()).getChannelData(0));
    },
  };
}
