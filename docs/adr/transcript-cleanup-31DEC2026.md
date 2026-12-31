# Transcript cleanup with a chat model

## Context

Raw transcripts keep filler words, spoken corrections and misheard technical terms. The goal is text rewritten for clarity, as in Wispr Flow, on a plugin other people install.

## Decision

- After Stop, an optional step sends the transcript to an OpenAI-compatible Chat Completions API. Defaults: OpenAI, `gpt-6-luna`.
- A dedicated cleanup key turns it on, so an upgrade never starts sending text anywhere. Levels: Off, Light, Clarity (default).
- Changing the server URL removes the key.
- The context field is the one list of names and terms, for transcription and cleanup.
- Any failure, a 15 s timeout or an answer much longer than the transcript inserts the raw transcript. After an edit, a button beside the microphone copies the raw one.

## Rejected

- **Word-list rules:** can't apply spoken corrections.
- **A local model:** dictation-specific 0.6B models only clean and take no glossary. A general 2–4B model was estimated, not measured, at several seconds per dictation on a CPU. A local server can still be used through the URL.
- **Roam's configured chat models:** no supported way was found to call them from a plugin's server route.
- **Reusing the transcription key:** it would turn cleanup on for existing users.
