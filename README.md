# Dictate for Pi Roam

Speak into the Roam composer instead of typing. Dictate transcribes your recording into the current draft, on your own Roam host by default, and can optionally [clean it up](#transcript-cleanup) with a chat model; you can edit it before sending. It never submits a message for you.

![Roam’s composer with the Realtime stop control and a live transcript preview kept separate from the draft](https://cdn.jsdelivr.net/npm/@jbcode/pi-roam-dictate@0.4.1/media/dictate.png)

## Install and set up

Requires Pi Roam 1.10 or later in the 1.x series and a browser with Web Audio and AudioWorklet support. On the Roam host:

Tested with Pi Roam hosts on Linux, macOS (Apple silicon) and Windows; the **Built-in** backend has only been tested on Linux (x86-64) so far. Pi Roam’s own Windows support is still in progress. **Host service** is Linux-only. On Windows, Pi Roam’s key vault currently keeps its own key unencrypted, so saved API keys are protected only by your user profile’s permissions.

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
2. New setups default to the [**Built-in**](#built-in-transcription) backend, which needs no key. Or choose a different [transcription backend](#choose-a-transcription-backend). Upgrades keep your saved backend.
3. Optionally, set up [transcript cleanup](#transcript-cleanup).
4. Reload existing tabs and grant microphone access when prompted. Use your normal HTTPS Roam address, or `http://localhost` or `http://127.0.0.1` on the host itself.

## Record a draft

Click the microphone beside **Send**, speak, and click the stop square before the recording limit. With [cleanup](#transcript-cleanup) on, the status reads **Cleaning up…** for a moment before the text appears. **Built-in** and **OpenAI** clip mode allow up to five minutes; **OpenAI Realtime**, **Meta**, and **Host service** allow up to one minute. Check the inserted text and send when ready. If time runs out without a Stop press, no transcript is inserted. Use **×** to discard a pending result. Leaving the composer cancels the operation, and backgrounding the page while recording discards the clip.

With **Built-in** realtime mode or **OpenAI Realtime**, interim text appears in a separate live preview, not in the draft. It can still change. Stop inserts only the final transcript. Cancel discards the preview; with OpenAI Realtime it can’t recall audio already sent to the provider.

### Browser audio processing

From 0.4.1, echo cancellation, noise suppression and automatic volume are off by default, because they can garble speech while the same computer plays music. Turn **Browser audio processing** on in Dictate settings if you use speakers or record in a noisy room. It's saved in that browser only and applies to the next recording.

## Choose a transcription backend

Pick the provider in Dictate settings; it saves at once, and the page shows that provider’s options. **OpenAI** and **OpenAI Realtime** below are OpenAI’s *Clip* and *Realtime* modes. Choosing OpenAI starts in Clip mode.

| Backend | What you need | When audio leaves the browser |
| --- | --- | --- |
| **Built-in** (default) | Nothing: no key, GPU or service. One model download per language pack. | During recording (realtime) or after Stop (clip), to your Roam host only. |
| **OpenAI** | A dedicated OpenAI API key with access to `gpt-transcribe`. Supports an optional two-letter language hint and context for names or technical terms. | After Stop. Roam uploads the clip to OpenAI. |
| **OpenAI Realtime** | The same OpenAI key, with access to `gpt-live-transcribe`. | During recording. Roam relays audio to OpenAI and shows interim text when available. |
| **Meta** | A dedicated Meta Model API key with access to `muse-voice-transcribe-1.0`. | After Stop. Roam forwards the clip to Meta at roughly playback speed. |
| **Host service** | A browser-enabled `pi-dictate` **service** on the same Linux host as Roam, running as the same user. | After Stop. Roam hands the clip to the service over a local Unix socket; that service determines whether transcription is local or cloud-based. |

Provider keys are stored in Roam’s vault and used only on the Roam server. Dictate does not reuse your chat model credentials or automatically fall back to another backend. Roam does not save clips to disk. [Transcript cleanup](#transcript-cleanup), if you turn it on, also sends the transcript to its server. Cloud transcription is subject to the chosen provider’s billing and data policies.

## Transcript cleanup

Cleanup rewrites what you said into what you meant to write. It is optional, and off until you save a cleanup API key. It works with every transcription backend.

![Dictate’s Cleanup settings: the Off, Light and Clarity levels, the API key, and the server URL and model](https://cdn.jsdelivr.net/npm/@jbcode/pi-roam-dictate@0.4.1/media/cleanup-settings.png)

### Turn it on

1. Open **Settings → Things → Dictate** and find **Cleanup**.
2. Paste an API key and click **Save key**. The default server is OpenAI and the default model `gpt-6-luna`, so an OpenAI key with access to it is enough.
3. Add the names and technical terms you use to **Context**, separated by commas or new lines, and save.

### Levels

| Level | What you get |
| --- | --- |
| **Clarity** (default) | Light’s fixes, plus rambling speech rewritten for clarity, with paragraphs or a list where that helps. |
| **Light** | Filler words and false starts removed, spoken corrections applied ("Friday, no wait, Thursday"), punctuation and misheard terms fixed. Your wording stays. |
| **Off** | The raw transcript. The key stays saved. |

### What happens after Stop

The live preview shows the speech recognizer revising which words it heard; it is never cleaned up. After Stop, the finished transcript makes one request to the cleanup server, usually adding a moment before the text appears. If the request fails or takes more than 15 seconds, the raw transcript is inserted.

A cleanup model can’t hear the audio and can get things wrong, so check the draft. When cleanup changed your text, a copy button beside the microphone gives you the raw transcript until your next recording.

![The composer with the copy-raw-transcript button beside the microphone](https://cdn.jsdelivr.net/npm/@jbcode/pi-roam-dictate@0.4.1/media/cleanup-composer.png)

### Another server or model

Open **Server and model** to use any OpenAI-compatible Chat Completions API, including one on your own machine (a server that needs no key still needs some value saved). Changing the URL removes the saved key, so it is never sent to another server: save the URL first, then the key.

The transcript and the **Context** field are sent to that server. The cleanup key is separate from the transcription keys.

## Built-in transcription

[TinyASR](https://github.com/dkaraush/tinyasr) runs as WebAssembly on the Roam host’s processor, using up to four threads. There is nothing else to install.

- **Mode:** *Realtime* (default) shows text while you speak; *Clip* transcribes after Stop.
- **Language:** one per recording. Pick it in Dictate settings; it is not detected. The packs cover 94 language and script variants.
- **Models:** a language pack is 30–40 MB (some hold several languages; English, Russian and Ukrainian share one). The first recording in a language starts its download and asks you to try again shortly. You can also download and remove packs under **Built-in language models**. These options show while **Built-in** is selected. They come from a [fork of TinyASR](https://github.com/codecorsair/tinyasr) on GitHub at a pinned commit, are checked against SHA-256 checksums, and are kept in the Pi’s cache directory across plugin updates. After that, transcription works offline.
- **Context:** the first 32 names or terms in the context field, separated by commas or new lines, bias recognition. [Cleanup](#transcript-cleanup) reads the whole field.
- **Resources:** about 150–300 MB of memory while a model is loaded; it is unloaded after ten idle minutes. A slow or single-core host takes noticeably longer.

See [attribution and licenses](tinyasr/ATTRIBUTION.md).

## Host service

**Host service** hands the clip to [`pi-dictate`](https://www.npmjs.com/package/@jbcode/pi-dictate) on the Roam host. It runs as the same Linux user as Roam, needs a systemd user session, and listens on `$XDG_RUNTIME_DIR/pi-dictate.sock` (normally `/run/user/<uid>/pi-dictate.sock`). It handles one transcription at a time. You do not need its terminal extension. Uploads are limited to one minute, and there is no live text in this mode.

Follow the [Pi Dictate host-service setup](https://www.npmjs.com/package/@jbcode/pi-dictate#quick-start-fully-local-on-linux) on the machine that runs Roam, then select **Host** in Roam’s Dictate settings.

From `pi-dictate` 0.5.0 the default local engine is TinyASR on the CPU: no GPU is needed, nor PipeWire when only Roam uses the service. Installing it needs `git` and Rust 1.85 or newer. Each clip is recognized in the host’s default language (English unless you change it with the installer’s `language default` command). An existing installation keeps its engine; NVIDIA Parakeet, which needs a GPU, remains available.

## Troubleshooting

- **No microphone or recording won’t start:** Check browser permission and use HTTPS or a loopback address. Reload any tabs that were open when Dictate was enabled, especially if the console reports a Content Security Policy error loading `capture.js`. Don’t disable the browser’s security policy.
- **Host service unavailable:** Check that the socket exists and that Roam and the service are running as the same user, or select a direct provider in Dictate settings.
- **“Cleanup failed. Inserted the raw transcript.”:** check that the cleanup key has access to the model, and the URL and model under **Server and model**.
- **Wrong or missing words while music plays:** keep [Browser audio processing](#browser-audio-processing) off, or pause the music.
- **Roam behind a sign-in proxy** (such as Pangolin): from 0.3.0 Dictate’s requests carry the proxy’s session cookie. Earlier versions failed there with “Couldn’t load Dictate settings”.
- **The built-in model won’t download:** The Roam host needs to reach `raw.githubusercontent.com`. Retry from **Built-in language models** in Dictate settings.
- **The provider rejects transcription:** Confirm the saved key’s project has access to the selected model. Switch from Realtime to OpenAI clip mode if your project only has access to `gpt-transcribe`.

To disable: `pi-roam plugin off jbcode.dictate`. Remove any saved keys in Dictate settings first if you want to delete them.

MIT license.
