# Dictate

Use the microphone beside Send. Click once to start recording, then click the stop square to transcribe. Review the inserted text in the draft and send it yourself. Click Stop within 60 seconds: if the limit is reached without a Stop press, the clip is discarded without uploading. During transcription, the × discards the result. Leaving the composer cancels the current operation; backgrounding the page during recording discards the clip.

## Setup

1. Install from the repository root: `pi-roam plugin install "$(pwd)/roam-plugins/dictate"`.
2. Sign in to Roam as its owner. In Coding, open **Settings → Things → Dictate** and choose a transcription backend below.
3. Reload existing Roam tabs and allow microphone access when prompted. Use your normal HTTPS Roam address on a phone or `http://localhost` / `http://127.0.0.1` on the host. Your browser needs Web Audio and AudioWorklet.

### OpenAI (no host service or local model)

In Dictate settings, save a dedicated OpenAI API key, select **OpenAI**, and click **Save settings**. Optionally set a two-letter language code (blank detects the language) and vocabulary hints such as names or technical terms. You can replace or remove the key without changing the backend. OpenAI mode never falls back to the host service.

Roam encrypts the key through its active vault and uses it on the server only. Dictate does not reuse Roam's chat model credentials. When you click Stop, the server sends the clip and any configured vocabulary hints to OpenAI's Audio Transcriptions API using `gpt-4o-mini-transcribe`. OpenAI's billing and data policies apply. Dictate does not write a recording to disk. If you remove the key, OpenAI dictation stops working until you save a new one or explicitly switch backends.

### Host service (default)

The **Host service** backend preserves the existing setup. Run Roam and the browser-enabled `pi-dictate` service on the same Linux host under the same user. To update an existing service without changing its configured backend, run `./services/dictate/install.sh install`. For first-time setup, see the [installer instructions](../../extensions/dictate/README.md). The socket must be at `$XDG_RUNTIME_DIR/pi-dictate.sock` (or `/run/user/<uid>/pi-dictate.sock`).

The plugin forwards the clip over the Unix socket. The service's own backend and credentials apply; the Roam key, language, and hints do not. Local inference keeps audio on the browser and host, while cloud backends send it to their provider. In this mode the service allows one active job across browser and terminal clients. Roam settings do not change terminal dictation in either mode.

## Troubleshooting

Reload any Roam tabs that were open when you installed or enabled the plugin. A tab can pick up the new button before its page security policy allows the microphone's audio worklet to load. If the browser console says `capture.js` was blocked by Content Security Policy, reload the page and try again. Do not disable the browser's security policy.

To disable the button and endpoint, run `pi-roam plugin off jbcode.dictate`. The standard Pi extension still works without the Roam plugin. Remove the key in Dictate settings first if you also want to delete the saved credential.
