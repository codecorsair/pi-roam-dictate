# Dictate

Use the microphone beside Send. Click once to start recording, then click the stop square to transcribe. Review the inserted text in the draft and send it yourself. Click Stop within 60 seconds: if the limit is reached without a Stop press, the clip is discarded without uploading. During transcription, the × discards the result. Leaving the composer cancels the current operation; backgrounding the page during recording discards the clip.

## Setup

1. Run Pi Roam and the browser-enabled version of this repository's `pi-dictate` service on the same Linux host, under the same user. From the repository root, run `./services/dictate/install.sh install` to update an existing service without changing its configured backend. See the [Dictate installer instructions](../../extensions/dictate/README.md) for first-time setup. The socket must be at `$XDG_RUNTIME_DIR/pi-dictate.sock` (or `/run/user/<uid>/pi-dictate.sock`).
2. Install from the repository root with `pi-roam plugin install "$(pwd)/roam-plugins/dictate"`.
3. Sign in to Roam as its owner. On your phone, open your normal HTTPS Roam address. Loopback (`http://localhost` or `http://127.0.0.1`) also works on the host. Grant microphone access when prompted. The browser needs Web Audio with AudioWorklet support.

The browser records from the device you're using, not the host. On Stop, Roam uploads the clip over its existing same-origin connection and passes it to the Unix socket. The plugin and service keep audio in memory, not files. If the service is configured for local inference, audio stays between your browser and the Roam host; if configured for a cloud backend, the service sends the clip to that provider. The plugin doesn't hold provider credentials, select providers, or change the terminal microphone path. There is one active service job at a time across browser and terminal clients.

## Troubleshooting

After installing or enabling the plugin, reload any Roam tabs that were already open. A tab can pick up the new button before it receives the updated page security policy that allows the microphone's audio worklet to load. If the browser console says `capture.js` was blocked by Content Security Policy, reload the page and try again. Do not disable the browser's security policy.

To disable the button and endpoint, run `pi-roam plugin off jbcode.dictate`. The standard Pi extension still works without the Roam plugin.
