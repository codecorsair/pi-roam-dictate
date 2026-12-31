# TinyASR attribution

Dictate's **Built-in** backend runs Telegram's TinyASR on the Roam host.

- **Source:** <https://github.com/dkaraush/tinyasr>, revision `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`
- **Shipped in this package:** `tinyasr-mt-relaxed.wasm`, upstream's prebuilt `web/` binary (SHA-256 `a129bb4e1eb5beabd3bdf544fc0491c7d3231d2f01aad5d1273eeb960dc4923f`), and `thread.js`, whose glue follows upstream's `web/index.html`
- **Downloaded on demand:** the model packs and `silero_vad.onnx` from <https://github.com/codecorsair/tinyasr> at the same revision, checked against SHA-256 checksums in `languages.ts`
- **License:** Apache License 2.0, for the runtime and the models (see `LICENSE`)
- **Training data:** primarily [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (CC BY 3.0); see the dataset card for per-source attribution. The Uzbek model was trained in collaboration with [kotib.ai](https://kotib.ai/).
- **Voice activity detection:** [Silero VAD](https://github.com/snakers4/silero-vad) (MIT)
