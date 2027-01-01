# Architecture

## Native Windows host

`src-tauri/src/main.rs` hosts the Vite output in WebView2, stores settings and encrypts the API key via DPAPI. `src/renderer/nativeBridge.ts` implements the same bridge contract as Electron. It loads the Live session manager on connection. Media stays in the WebView as typed arrays. The native dialog handles screen selection.

Bidi connections request a single-use token from Rust, including on reconnect. Duplex creates a non-stored interaction and receives an interaction-scoped token. `duplexAdapter.ts` streams 16 kHz PCM or 100 ms synthetic silence while muted, limits JPEG video to 1 FPS, and handles 24 kHz output and parallel transcript IDs. It finishes with `interaction.complete` and releases the socket. A lost Duplex session does not silently start a new billed call.

The sections below describe the Electron compatibility host and the shared session pipeline. Electron IPC, utility process, storage paths, and shutdown rules apply only to that host.

## Electron layers

The app is split into five runtime layers:

1. `main`
   Creates the Electron window, owns persistent storage, secure key storage, diagnostics export, display-media selection, IPC registration, worker lifecycle and shutdown semantics.
2. `preload`
   Exposes narrow bridges to the renderer for settings, live session control, media transport and diagnostics. It does not expose raw Electron or Node APIs.
3. `renderer`
   Renders the `CallPage`, `SettingsPage` and `DiagnosticsPage`, manages Zustand stores, owns browser media capture, dock-anchored previews, JPEG encoding, frame diffing, local audio playback, proactive hint orchestration, proactivity metrics aggregation, chat-style transcript presentation, and localized UI dictionaries with runtime language selection.
4. `worker`
   Owns the Gemini Live session, reconnect logic, session resumption, capability normalization, bootstrap generation, ordered client content and event mapping.
5. `shared`
   Contains cross-process types and Zod schemas. Shared contracts are the source of truth for IPC payloads, settings, diagnostics events and session snapshots.

## Invariants

- Saved plaintext API keys never leave the `main` or `worker` boundary.
- Voice preview generation for settings UI is executed in `main` and first resolves bundled local WAV samples from `assets/voice-previews/{en,ru}`; renderer receives only preview audio bytes.
- Voice preview IPC falls back to Gemini TTS only when a bundled sample is missing; fallback requests keep a bounded in-memory cache, run sequentially with per-request pacing, and retry quota-backoff (`RetryInfo`) responses before surfacing failure.
- The live session never runs in the renderer.
- Command IPC and streaming media transport are separate mechanisms.
- Worker commands are delivered only after an explicit worker-ready handshake from the utility process.
- In packaged builds the utility process is started from a real filesystem bootstrap entrypoint, which then requires the bundled worker code from the app archive.
- Streaming media transport uses binary payloads through message channels.
- Malformed media payloads from message channels are dropped and logged; they must not crash the worker.
- Screen and camera are represented as periodic JPEG frames with `latest-frame-wins`.
- Every connect attempt must pass capability normalization before the worker opens a session.
- Requested API version is derived from the selected live-model profile; feature-gated profiles can still upgrade to `v1alpha` when required by enabled capabilities.
- Runtime capability normalization, not the UI, is the final authority for effective live config.
- The seven choices are defined in `src/shared/types/liveModelProfile.ts`. New settings default to `gemini-live-1` and Aoede.
- Budget controls apply to 2.5. Live 1 and 4 Live use levels, 3.8 uses automatic reasoning, and Extended and Duplex require non-minimal reasoning.
- Interruption behavior is explicitly modeled as an app setting (`allowInterruption`) and mapped to Live API `realtimeInputConfig.activityHandling` (`START_OF_ACTIVITY_INTERRUPTS` or `NO_INTERRUPTION`) before worker connect.
- Manual VAD uses local speech boundaries and audio pre-roll for Bidi. Duplex always uses continuous input.
- Microphone pause events must trigger `audioStreamEnd` delivery while automatic activity detection is active to flush cached audio.
- Closing the last window on Windows must attempt a short graceful session disconnect, then tear down the worker process tree and terminate the app fully.
- Connect and control actions must terminate with an explicit success or failure outcome; a worker startup failure must not leave renderer controls stuck in a pending state.
- Renderer session controls must expose immediate inline UX feedback for pending, success and failure states independently of the Diagnostics page.
- Session teardown must support two explicit modes:
  - `pause`: close transport while preserving resumable state for reconnecting to the same live chat.
  - `terminate`: close transport and clear resumable state so the next connect starts a new live session; renderer transcript history is cleared immediately on successful terminate.
- User-initiated session teardown (`pause` or `terminate`) must immediately hard-stop renderer playback and local media capture before waiting for worker disconnect completion.
- Renderer route navigation must not implicitly stop active local media capture; mic/camera/screen are runtime session controls and change only through explicit toggles or terminal session-state teardown.
- Connect-time setup controls in the renderer are locked during active live session states (`connecting`, `connected`, `reconnecting`, `disconnecting`) and while paused session continuation is retained; realtime renderer tuning remains editable.
- Renderer language switching controls a connect-time speech-language override for the next connect when the selected model profile supports explicit language code; it must not force reconnect during an active session.
- Selected renderer locale is stored in browser localStorage and applied immediately across all routes; it is only turned into a speech-language override on the next connect.
- Bidi retains model transcript fragments until completion. IN_PROGRESS keeps background reasoning open across utterances. Duplex updates captions by transcript ID.
- Model transcript events may include API-native thought metadata (`thought`, optional `thoughtSignature`) derived from Gemini `Part.thought`/`Part.thoughtSignature` for collapsible thinking UI.

## Runtime Data Flow

### Settings And Key Storage

- The renderer edits settings through typed IPC.
- Renderer settings updates are autosaved after local edits; there is no manual save action in the Settings UI.
- `main` validates and persists settings in a versioned JSON file.
- Diagnostics settings include an optional `showLiveTimingPanel` renderer toggle that enables an in-call side panel fed from diagnostics checkpoint events.
- API version in settings is auto-derived from selected model profile and compatibility-gated features during normalization and save.
- Settings normalization applies model-profile compatibility guards (for example, selecting `gemini-3.1-flash-live-preview` forces `proactiveMode=off` and `enableAffectiveDialog=false`).
- Settings normalization performs a lightweight proactive-tuning migration for legacy defaults (`changeThreshold=0.22` -> `0.12`, `maxAutonomousCommentFrequencyMs=12000` -> `10000`) and applies default significant-frame streak gating for autonomous commentary.
- Settings normalization also applies legacy thinking migration so old persisted `thinkingBudget` values map into explicit thinking mode (`off`/`auto`/`custom`) without breaking existing installs.
- API keys are stored separately as an encrypted blob through `safeStorage`.
- The renderer can observe key presence and a masked label, but never the saved plaintext key.
- Voice preview requests (`Play` in voice selectors) are routed through main-process IPC, which first attempts bundled local WAV previews and then, only when missing, decrypts the saved key transiently and performs a short non-live Gemini TTS call with in-memory caching and quota-aware queued retry.

### Localization

- Renderer localization is implemented with in-process translation dictionaries (`en`, `ru`) under `src/renderer/i18n`.
- Selected locale is persisted in renderer local storage and applied immediately across routes and components.
- Renderer locale (`en`/`ru`) is applied as a connect-time override in live connect payloads only when the selected model profile allows explicit `speechConfig.languageCode`, without rewriting persisted settings.
- Runtime normalization may disable explicit `speechConfig.languageCode` for known incompatible model/language combinations to prevent reconnect loops caused by backend `Unsupported language code` closes.

### Connect Pipeline

1. Renderer requests connect.
2. Main loads persisted settings, decrypts the API key and derives the requested API version from selected model profile and effective capability settings.
3. Main forwards a connect command to the worker only after the worker-ready handshake has completed.
4. Worker runs `CapabilityNormalizer`.
5. If normalization fails, connect aborts before any live session is created.
6. If normalization succeeds, worker logs the normalization decisions and effective session snapshot, builds bootstrap context, then opens the Gemini Live session.
   For Gemini API compatibility, session resumption uses the resume handle only and does not send the Vertex-only `transparent` flag.
   Live transcription uses an empty `AudioTranscriptionConfig`; Gemini Developer API live connect does not accept `languageCodes`.
   Thinking configuration follows the selected model profile. Model default leaves the level unset.
   Realtime input activity handling is sent from connect-time settings and can disable model interruption when user activity starts.
   Text transport is model-profile aware: `gemini-3.1-flash-live-preview` uses realtime text input path, while legacy profiles keep mixed transport behavior.
   Manual VAD sends activityStart and activityEnd on the ordered audio path. Live 1 and 4 Live support mid-session instruction and Google Search changes.
   The Call page surfaces both the requested API version and the runtime effective version, plus inline error text for failed session actions.

### Media Pipeline

- The renderer captures microphone audio with Web Audio, resamples to 16kHz mono PCM and sends small binary chunks through a message channel.
- The renderer assigns a per-replica `turnId` at speech start (local RMS/VAD heuristic for telemetry) and tags outgoing microphone chunks while the turn is active.
- The renderer captures screen and camera locally, downsizes frames, encodes them to JPEG, and sends binary frame payloads through a message channel with `latest-frame-wins`; the worker forwards those frames via `sendRealtimeInput.video`.
- In proactive assistant modes (`pure`/`assisted`), while model speech playback is active, the renderer defers visual frame upload and skips proactive diff evaluation for deferred frames; frame upload resumes after a short cooldown once playback stops.
- In assisted proactive mode, screen-diff evaluation and hidden hint decisions are applied only after the corresponding frame send attempt completes, keeping proactive commentary aligned to the latest delivered frame.
- Worker forwards renderer proactive hidden hints via `sendRealtimeInput.text` so proactive trigger text follows the realtime media path.
- Worker buffers model transcription chunks and thought chunks separately, and emits final model chat messages only after turn completion. Thought messages are tagged with transcript metadata (`thought=true`).
- When microphone capture is paused or session teardown starts, the renderer emits a pause telemetry event and the worker sends `sendRealtimeInput({ audioStreamEnd: true })` to flush pending audio on the Live API side.
- If renderer media message ports detach, the renderer requests new media transport ports and retries one delivery before surfacing a transport error and stopping the affected media control.
- Renderer microphone capture listens for unexpected track-end and reports an explicit media failure path instead of leaving mic UI state stale.
- If a stored microphone device ID is unavailable, renderer microphone capture retries on the system default input device to avoid dead input paths.
- Renderer model-audio playback keeps PCM16 sample alignment across chunk boundaries (including odd-byte chunk splits), resets decoder carry state on turn boundaries, and keeps a short playback lead buffer to reduce underrun crackle.
- During manual `pause`/`terminate`, renderer playback queue is cleared immediately and worker drops late incoming model events so audio cannot continue after disconnect is initiated.
- The worker base64-encodes only at the final SDK boundary when building Gemini blobs.
- Renderer sends sparse voice telemetry markers (`mic_*`, `vad_*`, playback markers, `turn_aborted`) through command IPC; worker correlates them with chunk upload and server/model events.
- With Gemini Developer API automatic activity detection enabled, there is no explicit per-turn SDK commit call for microphone turns. `client_turn_commit_sent` is therefore a diagnostic name for the local renderer/worker handoff when VAD closes a turn, while `server_turn_ack_received` is inferred from the earliest correlatable server-side turn signal (voice-activity end, VAD EOS, waiting-for-input clear, or first model signal).

### Session And Diagnostics

- Worker emits structured events to main.
- Main keeps diagnostics in an in-memory session buffer, mirrors them to process console output and forwards them to the renderer.
- Renderer-originated diagnostics that are created locally (for proactive orchestration and metrics) are mirrored back into main through a dedicated diagnostics IPC channel so export includes a single merged timeline.
- Diagnostics are not persisted across app restarts; a file is created only when the user explicitly runs diagnostics export.
- Renderer sends an explicit disconnect mode through IPC (`pause` or `terminate`); worker state clearing differs by mode but both must end with terminal session status feedback.
- Diagnostics page shows the effective config even for failed connect attempts, plus worker lifecycle and timeout details.
- Diagnostics must include:
  - capability normalization decisions
  - effective session snapshot
  - worker launch, pid and handshake timing
  - connect start, finish or timeout timing
  - `GoAway`
  - `SessionResumptionUpdate`
  - `generationComplete`
  - `interrupted`
  - reconnect attempts
  - serialized connect and reconnect error details
  - proactive trigger and skip decisions
  - proactivity metrics (`proactivity_evaluation_count`, `proactivity_autonomous_start_count`, `proactivity_blocked_by_reason`, `ms_since_last_user_audio_at_proactivity_eval`, `ms_since_last_noise_turn_at_proactivity_eval`, `noise_turn_ratio`, `idle_eligible_ratio`, `proactivity_cooldown_active_ratio`, `proactivity_trigger_detected_count`, `response_start_type_count`, `proactivity_trigger_to_model_start_ms`, `proactivity_session_summary`)
  - per-turn latency checkpoints with `turnId` correlation (`mic_first_frame_captured`, `vad_speech_started`, `vad_speech_ended`, `client_turn_commit_sent`, `audio_stream_upload_started`, `audio_stream_upload_finished`, `server_turn_ack_received`, `server_turn_detected`, `model_response_started`, `first_model_audio_received`, `playback_started`)
  - per-turn aggregate `turn_latency_summary`, including mode context (`proactiveMode`, `proactiveAudioEnabled`, `apiVersion`, `customActivityDetectionEnabled`) and commit-to-ack latency
  - classified shutdown and abort events (`session_closed`, `turn_aborted`) with reason metadata

## Media Permissions

Screen capture is handled through a controlled flow:

1. Main enumerates desktop sources.
2. Renderer shows a picker.
3. Renderer arms a source in main.
4. Main resolves `getDisplayMedia` through `setDisplayMediaRequestHandler`.
5. Denied, cancelled and revoked states are propagated into diagnostics.

Camera and microphone use browser permission prompts and renderer-side error reporting.

## Worker Boundaries

The worker isolates:

- Gemini client creation
- live connect and disconnect
- ordered client content
- realtime input forwarding
- reconnect policy
- session resumption handles
- effective live setup

The worker does not own UI state or browser media capture.

## Module Boundaries

- `LiveSessionManager` owns session lifecycle and adapter binding.
- `LiveSessionManager` also owns per-turn latency context correlation between renderer telemetry, local implicit turn finalization, server ack/detection, model callbacks and playback completion, plus response start-type classification (`reactive_user_turn`, `autonomous_proactive`, `unknown`) and proactive trigger-to-model-start latency emission.
- `SessionControls` owns the fixed call dock, including the compact live camera/screen preview tiles shown when local capture is enabled and the dock-level quick AI settings drawer (model/voice/assistant-mode/thinking tuning).
- `ReconnectManager` owns retry timing and resume or fresh-session fallback.
- `CapabilityNormalizer` owns effective config derivation and hard gating.
- `BootstrapBuilder` owns startup and system-instruction composition.
- Live speech output language is configured at connect time through `speechConfig.languageCode` from persisted settings only when the selected model profile supports explicit language code, independent of bootstrap prompt text.
- `FrameDiffService` owns screen-difference scoring.
- `ProactiveOrchestrator` owns autonomous hint decisions only, including runtime-idle gating that accepts either server `waitingForInput` or local silence/playback state; local hinting is active for `pure` and `assisted` modes and disabled only when mode is `off`.
- Call-page proactive evaluation applies mode-aware effective threshold tuning before orchestration (`pure` lowers threshold more aggressively than `assisted`), while autonomous comment interval follows user-configured cooldown without mode-based reduction; diagnostics include effective and user-configured tuning values for traceability.
- Renderer `ProactivityMetricsTracker` owns proactivity metric counters, block-reason aggregation, idle/cooldown uptime accounting, and end-of-session proactivity summary emission.
- Shared live-model profile resolver owns model-specific capability policy (API version strategy, text transport policy, thinking policy, speech-language policy, and feature support flags).
- Renderer i18n module owns translation dictionaries and current locale state.
- `src/main/app.ts` wires app bootstrap, lifecycle and shutdown.
- `src/main/settingsRepository.ts` owns versioned settings persistence and normalization entry points.
- `src/main/security/secureStorage.ts` owns encrypted API-key storage.
- `src/main/ipc/*.ts` expose settings, live, diagnostics and display-media IPC.
- `src/main/ipc/live.ipc.ts` also owns non-live voice preview generation (`live:preview-voice`), including bundled preview asset resolution, Gemini TTS fallback, bounded in-memory preview caching, sequential fallback scheduling, and quota-backoff retry handling before returning preview audio blobs to the renderer.
- `src/main/workers/liveWorkerLauncher.ts` owns the utility-process handshake, command queueing, connect watchdog and process-tree shutdown.
- `src/preload/bridges/*.ts` expose the minimal renderer bridge surface.
- `src/renderer/app/routes.tsx` owns top-level navigation.
- `src/renderer/components/layout/Sidebar.tsx` owns the left navigation rail and pinned bottom locale switcher UI (`en`/`ru`).
- `src/renderer/pages/*` compose page-level UI only.
- `src/renderer/components/TranscriptPanel.tsx` renders the chat-style transcript feed, and `src/renderer/components/SessionControls.tsx` owns the bottom dock plus compact preview tiles.
- `src/renderer/components/LiveLatencyPanel.tsx` derives per-turn latency checkpoints from diagnostics events, renders per-turn latency breakdown metrics, and shows a separate network ping estimate (current and rolling median/p95) from a periodic main-process TCP probe to `generativelanguage.googleapis.com:443` exposed through live IPC.
- `src/renderer/services/audio/*` owns local capture and playback control.
- `src/renderer/services/media/*` owns screen and camera capture plus frame encoding.
- `src/renderer/services/live/*` owns renderer-side live orchestration and proactivity tracking.
- `src/renderer/state/*` owns the Zustand session, settings, diagnostics and transcript stores.
- `src/worker/liveWorker.ts` is the utility-process entrypoint.
- `src/worker/live/*` owns connect normalization, bootstrap assembly, session management and reconnect policy.
- `src/shared/*` owns wire schemas, shared types and shared utilities; these are the source of truth for process boundaries.

## Refactoring Guidance

- Keep Electron-only modules out of `shared` and `renderer`.
- Keep business rules out of React components.
- If a feature changes wire contracts, update `src/shared/types`, `src/shared/schema`, `README.md` and this file together.
- If a change impacts architecture, boundaries, lifecycle or invariants, update this document in the same change.
- If setup, workflow or other high-level project usage changes, update `README.md` in the same change.
