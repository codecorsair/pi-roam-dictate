# Dictate for Pi Roam

Speak into the Roam composer instead of typing. Dictate transcribes your recording into the current draft; you can edit it before sending. It never submits a message for you.

![Roam’s composer with the Realtime stop control and a live transcript preview kept separate from the draft](https://cdn.jsdelivr.net/npm/@jbcode/pi-roam-dictate@0.2.1/media/dictate.png)

## Install and set up

Requires Pi Roam 1.10 or later in the 1.x series and a browser with Web Audio and AudioWorklet support. On the Roam host:

Tested with Pi Roam hosts on Linux, macOS (Apple silicon) and Windows. Pi Roam’s own Windows support is still in progress. The browser backends work on all three; only **Host service** is Linux-only. On Windows, Pi Roam’s key vault currently keeps its own key unencrypted, so saved API keys are protected only by your user profile’s permissions.

```sh
pi-roam plugin install npm:@jbcode/pi-roam-dictate
```

You can also paste `npm:@jbcode/pi-roam-dictate` into **Add plugin** on Roam’s Plugins page.

### Quick install with your agent

Paste into a Roam chat:

> Install `npm:@jbcode/pi-roam-dictate` on this Pi from the public npm registry and verify that `jbcode.dictate` is loaded. Report any permission, dependency, or restart requirement. Leave backend selection and API keys to the owner in Dictate settings.

For agents: use `pi__control__plugins__install` with `source: "npm:@jbcode/pi-roam-dictate"` if available. Otherwise, on the target Pi’s host, run `pi-roam plugin install npm:@jbcode/pi-roam-dictate --yes` after the user explicitly requests installation. Check the result with `pi__control__plugins__list` or `pi-roam plugin list --json`. If the install is blocked, report what needs attention rather than changing the Pi’s settings.

## Configure Dictate

1. Sign in as the Roam owner. Open **Settings → Things → Dictate** in Coding.
2. New setups default to **OpenAI** clip mode. Save a dedicated OpenAI API key, or choose a different [transcription backend](#choose-a-transcription-backend). Upgrades keep your saved backend.
3. Reload existing tabs and grant microphone access when prompted. Use your normal HTTPS Roam address, or `http://localhost` or `http://127.0.0.1` on the host itself.

## Record a draft

Click the microphone beside **Send**, speak, and click the stop square before the recording limit. **OpenAI** clip mode allows up to five minutes; **OpenAI Realtime**, **Meta**, and **Host service** allow up to one minute. Check the inserted text and send when ready. If time runs out without a Stop press, no transcript is inserted. Use **×** to discard a pending result. Leaving the composer cancels the operation, and backgrounding the page while recording discards the clip.

With **OpenAI Realtime**, interim text appears in a separate live preview, not in the draft. Stop inserts only the final transcript. Cancel discards the preview but can’t recall audio already sent to the provider.

## Choose a transcription backend

| Backend | What you need | When audio leaves the browser |
| --- | --- | --- |
| **OpenAI** (default) | A dedicated OpenAI API key with access to `gpt-transcribe`. Supports an optional two-letter language hint and context for names or technical terms. | After Stop. Roam uploads the clip to OpenAI. |
| **OpenAI Realtime** | The same OpenAI key, with access to `gpt-live-transcribe`. | During recording. Roam relays audio to OpenAI and shows interim text when available. |
| **Meta** | A dedicated Meta Model API key with access to `muse-voice-transcribe-1.0`. | After Stop. Roam forwards the clip to Meta at roughly playback speed. |
| **Host service** | A browser-enabled `pi-dictate` **service** on the same Linux host as Roam, running as the same user. | After Stop. Roam hands the clip to the service over a local Unix socket; that service determines whether transcription is local or cloud-based. |

Provider keys are stored in Roam’s vault and used only on the Roam server. Dictate does not reuse your chat model credentials or automatically fall back to another backend. Roam does not save clips to disk. Cloud transcription is subject to the chosen provider’s billing and data policies.

### Fully local transcription on Linux

Follow the [Pi Dictate host-service setup](https://www.npmjs.com/package/@jbcode/pi-dictate#quick-start-fully-local-on-linux) on the machine that runs Roam. Install it with `--backend local`, then select **Host service** in Roam's Dictate settings. You do not need the Pi terminal extension or a provider API key. The browser sends the clip to your Roam host only after Stop; the host transcribes it offline.

The host service runs as the same Linux user as Roam, uses PipeWire and a systemd user session, and needs an NVIDIA GPU with CUDA for the local model. If Roam can't connect, check for `$XDG_RUNTIME_DIR/pi-dictate.sock` (normally `/run/user/<uid>/pi-dictate.sock`). The service handles one transcription at a time.

## Troubleshooting

- **No microphone or recording won’t start:** Check browser permission and use HTTPS or a loopback address. Reload any tabs that were open when Dictate was enabled, especially if the console reports a Content Security Policy error loading `capture.js`. Don’t disable the browser’s security policy.
- **Host service unavailable:** Check that the socket exists and that Roam and the service are running as the same user, or select a direct provider in Dictate settings.
- **The provider rejects transcription:** Confirm the saved key’s project has access to the selected model. Switch from Realtime to OpenAI clip mode if your project only has access to `gpt-transcribe`.

To disable: `pi-roam plugin off jbcode.dictate`. Remove any saved keys in Dictate settings first if you want to delete them.

MIT license.
