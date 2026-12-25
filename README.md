# Dictate

Use the microphone beside Send. Click once to start recording, then click the stop square to transcribe. Review the inserted text in the draft and send it yourself. Click Stop within 60 seconds: if the limit is reached without a Stop press, no transcript is inserted. Clip modes send no audio before Stop; the optional Realtime mode sends it during capture. During transcription, the × discards the result. Leaving the composer cancels the current operation; backgrounding the page during recording discards the clip.

## Setup

1. Install from the repository root: `pi-roam plugin install "$(pwd)/roam-plugins/dictate"`.
2. Sign in to Roam as its owner. In Coding, open **Settings → Things → Dictate** and choose a transcription backend below.
3. Reload existing Roam tabs and allow microphone access when prompted. Use your normal HTTPS Roam address on a phone or `http://localhost` / `http://127.0.0.1` on the host. Your browser needs Web Audio and AudioWorklet.

### OpenAI (clip upload)

Save a dedicated OpenAI API key, select **OpenAI**, and click **Save settings**. Dictate uses `gpt-transcribe` for clips; it replaces the retiring `gpt-4o-mini-transcribe`, `gpt-4o-transcribe`, and `whisper-1` choices without changing your backend, key, or transcription hints. Set an optional two-letter language hint and context for names or technical terms. The clip is sent to OpenAI only after you click Stop.

### OpenAI Realtime (opt-in)

Select **OpenAI Realtime** and click **Save settings** to use `gpt-live-transcribe`. Roam streams microphone audio to OpenAI while you record and asks for the final transcript when you press Stop. When OpenAI sends partial text, Dictate shows it below the composer as a live preview. It may change as you speak and is never written to your draft. Stop inserts only the final transcript. Cancel clears the preview, stops the stream, and discards the result, but cannot recall audio already sent. Switch back to **OpenAI** to send audio only after Stop.

Both OpenAI modes share the same dedicated key, stored in Roam’s vault and used only on the Roam server. Your chat model credentials are not reused. OpenAI billing and data policies apply. The key’s project must support the selected model. Roam does not save clips to disk or automatically fall back to another mode or provider.

### Meta (no host service or local model)

Save a dedicated Meta Model API key in the **Meta** section, then select **Meta** and click **Save settings**. The model is `muse-voice-transcribe-1.0`. The key is stored in Roam’s vault independently of the OpenAI key. OpenAI settings do not apply to Meta.

The browser does not send audio while recording. After you click Stop, Roam sends the clip to Meta’s public Voice API at roughly playback speed, so transcription may take about as long as the clip plus processing. Only the final transcript goes into the draft. Meta’s billing and data policies apply; there is no fallback to a different backend.

### Host service (default)

The **Host service** backend preserves the existing setup. Run Roam and the browser-enabled `pi-dictate` service on the same Linux host under the same user. To update an existing service without changing its configured backend, run `./services/dictate/install.sh install`. For first-time setup, see the [installer instructions](../../extensions/dictate/README.md). The socket must be at `$XDG_RUNTIME_DIR/pi-dictate.sock` (or `/run/user/<uid>/pi-dictate.sock`).

The plugin forwards the clip over the Unix socket. The service's own backend and credentials apply; the Roam keys, model, language, and hints do not. Local inference keeps audio on the browser and host, while cloud backends send it to their provider. In this mode the service allows one active job across browser and terminal clients. Roam settings do not change terminal dictation in either mode.

## Troubleshooting

Reload any Roam tabs that were open when you installed or enabled the plugin. A tab can pick up the new button before its page security policy allows the microphone's audio worklet to load. If the browser console says `capture.js` was blocked by Content Security Policy, reload the page and try again. Do not disable the browser's security policy.

To disable the button and endpoint, run `pi-roam plugin off jbcode.dictate`. The standard Pi extension still works without the Roam plugin. Remove both keys in Dictate settings first if you also want to delete the saved credentials.
