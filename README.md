# Gemini Live Desktop

**Talk to Gemini while you work. Share a window, ask a question out loud, and keep your hands on the keyboard.**

Gemini Live Desktop brings voice, screen sharing, camera input and a running transcript into one Windows app. Choose what Gemini can see, when it can speak up and how easily you can interrupt it.

**Windows x64** · Rust + Tauri · English and Russian interface · Bring your own Gemini API key

**[Download for Windows x64 (.exe)](https://github.com/S1DIAN/gemini-live-desktop/releases/latest/download/Gemini-Live-Desktop-Windows-x64.exe)** · [Portable ZIP](https://github.com/S1DIAN/gemini-live-desktop/releases/latest/download/Gemini-Live-Desktop-Windows-x64.zip) · [Releases](https://github.com/S1DIAN/gemini-live-desktop/releases) · [Quick start](#quick-start) · [Choose a model](#choose-a-model) · [Build from source](#build-and-test)

## Try it in a real conversation

| What you're doing | What to try |
| --- | --- |
| Debugging a build | Share your terminal and ask “Which line is the first actual error?” Run the fix and ask what changed. |
| Learning a new app | Share the app window and say “Guide me one step at a time. Wait until I finish each step.” |
| Practicing spoken English | Choose Duplex 1, put on headphones and rehearse an interview. Ask follow-up questions while Gemini is speaking, then review the captions. |
| Working away from the keyboard | Turn on the camera, point it at your project and ask Gemini to describe what it sees. |

## Quick start

1. [Download and run the portable EXE](https://github.com/S1DIAN/gemini-live-desktop/releases/latest/download/Gemini-Live-Desktop-Windows-x64.exe). No installation is required. The 0.2.0 build is unsigned.
2. For faster repeat launches, [extract the ZIP](https://github.com/S1DIAN/gemini-live-desktop/releases/latest/download/Gemini-Live-Desktop-Windows-x64.zip) once and run **Gemini Live Desktop.exe**. Keep **WebView2Loader.dll** beside it if included. Both options use the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/).
3. Create a [Gemini API key](https://aistudio.google.com/apikey) and paste it into **Settings → API**. Settings save automatically.
4. Start with **Gemini Live 1**. Open **Call**, connect and enable the microphone. Turn on screen sharing or the camera when you want visual help.
5. Use **Pause** to keep a supported session available, or **Disconnect** to end the conversation.

> [!IMPORTANT]
> Audio and shared visuals go to Google for processing. API usage may incur charges. Duplex sends silence to keep the connection active even with the microphone off. **Disconnect when finished.**

## Choose a model

| Model | Behavior |
| --- | --- |
| [Gemini Live 1](https://ai.google.dev/gemini-api/docs/models/gemini-live-1) | New default, multilingual voice, video, text, fast default reasoning, optional low/medium/high reasoning and native proactive video. |
| [Gemini Live Duplex 1](https://ai.google.dev/gemini-api/docs/live-api/duplex) | Simultaneous speech, rolling captions and one camera or screen feed at 1 FPS. Optimized for English. Low/medium/high reasoning. No discrete text, manual VAD, pause or cross-session resume. |
| Gemini 4 Live | Alternative with thought summaries, reasoning levels and native proactive video. |
| Gemini 3.8 Live / Extended Thinking | Automatic reasoning on the base model, low/medium/high on Extended. |
| Gemini 3.1 Flash Live Preview / Gemini 2.5 Flash Native Audio | Original compatibility profiles with realtime text or budget controls respectively. |

Availability and quotas depend on the Google project. The selector covers conversational models, excluding specialized translation, dictation and robotics endpoints.

[Google's release notes](https://ai.google.dev/gemini-api/docs/changelog#12-16-2026) cover the new models. Access and quotas depend on your Google project.

## Make it yours

- **Voice** — Search 2,150 voice IDs on Live 1 and 4 Live. Try `ru-ru` for Russian voices. The original 30 voices include offline previews in English and Russian.
- **Visual commentary** — Choose Off to ask questions yourself, Pure for native commentary on supported models, or Assisted for hints triggered by local frame changes.
- **Live controls** — On Live 1 and 4 Live, toggle Google Search or edit the system instruction and leave the field to apply it mid-call. Disconnect before changing other setup options.
- **Diagnostics** — Enable **Show Live Timing Panel** to see how long each turn takes. Review transcripts, reconnect events and optional reasoning summaries where supported.

## Privacy and session behavior

- The native host keeps the key encrypted with Windows DPAPI under `%APPDATA%/local.geminilive.desktop`. The WebView receives short-lived Google tokens. Each reconnect requests a new one. The separate Electron build uses Electron safeStorage.
- Automatic speech detection is the default. Manual VAD uses the app's local sensitivity, prefix buffer and silence interval to send explicit activity boundaries on Bidi sessions.
- Google Search is off by default. Enabling it allows external search queries and may add costs.
- Diagnostic exports can contain session metadata. Review them before sharing. Never commit keys or diagnostic exports.
- See [Live API capabilities](https://ai.google.dev/gemini-api/docs/live-api/capabilities), [sessions](https://ai.google.dev/gemini-api/docs/live-api/session-management) and [temporary credentials](https://ai.google.dev/gemini-api/docs/live-api/ephemeral-tokens).

## Under the hood

The portable app uses Rust and the system WebView2 runtime to avoid bundling a second browser engine. The Electron compatibility build shares the React interface, media controls and session logic. Each build has separate settings and key storage.

## Project Structure

```text
src-tauri/    Rust host, DPAPI key storage and token issuance
src/
  main/       Electron main process, storage, IPC, permissions, worker launch
  preload/    Narrow bridges exposed to the renderer
  renderer/   React UI, media capture/playback, state, i18n
  worker/     Gemini Live session, normalization, reconnect, bootstrap
  shared/     IPC contracts, schemas, shared types
test/         Vitest tests
scripts/      Dev/build helpers
docs/         Architecture and implementation notes
```

Architecture boundaries and invariants: [docs/architecture.md](docs/architecture.md).

## Build and test

Use Windows x64, Node.js 24+, npm 11+ and [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/) including stable Rust, the MSVC C++ tools and WebView2. For the portable app, Electron installation scripts can be skipped.

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:native
npm run dist:native
```

For a GNU build with a separate WebView2 loader, run `makensis scripts/portable-windows.nsi` after `npm run dist:native` to wrap both files in a portable EXE. This is how the 0.2.0 single-file download was packaged. MSVC builds with a static loader can ship the executable directly.

The native UI builds into `out/native`. Cargo embeds it into the executable. The unpacked result is under `artifacts/Gemini Live Desktop/`, with a ZIP alongside it. The tests run offline once dependencies are installed.

For the Electron build, install dependencies with Electron's postinstall enabled, then use `npm run dev`, `npm run build` or `npm run dist:win`. The Electron clean step clears the artifacts directory, so build the portable ZIP last.

Maintainers can refresh the voice ID catalog with `npm run update:voices` or recreate the original WAV examples with `npm run generate:voice-previews`. Both require `GEMINI_API_KEY` in the local environment. Neither is part of a normal build.

[Release workflow](.github/workflows/release.yml) builds the Windows installer and portable ZIP when a release tag is pushed.

## License

MIT. This is an independent client, unaffiliated with Google.
