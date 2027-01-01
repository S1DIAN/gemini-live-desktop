import {
  ActivityHandling,
  MediaResolution,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  EndSensitivity,
  ThinkingLevel,
  TurnCoverage,
  VoiceActivityType,
  VadSignalType,
  type LiveCallbacks,
  type LiveConnectConfig,
  type LiveServerMessage,
  type Session
} from "@google/genai";
import type {
  DisconnectMode,
  EffectiveRuntimeConfig,
  LiveContextUpdate,
  MediaPortMessage,
  SessionStatePayload,
  VoiceTurnTelemetryEvent,
  WorkerConnectRequest,
  WorkerEvent,
  WorkerTextRequest
} from "../../shared/types/live";
import { toErrorDetails } from "../../shared/utils/errorDetails";
import { DuplexAdapter, type NativeCredentials } from "./duplexAdapter";
import { resolveLiveModelProfile } from "../../shared/types/liveModelProfile";
import { encodeMedia } from "./mediaCodec";
import { buildBootstrap } from "./bootstrapBuilder";
import { mapLiveServerMessage } from "./eventMapper";
import { ReconnectManager } from "./reconnectManager";

export interface SessionManagerCallbacks {
  credentials?: NativeCredentials;
  emit: (event: WorkerEvent) => void;
}

const LIVE_CONNECT_TIMEOUT_MS = 30000;
const AUDIO_UPLOAD_LOG_INTERVAL_MS = 500;
const AUDIO_UPLOAD_LOG_CHUNK_INTERVAL = 12;

interface TurnLatencyContext {
  turnId: string;
  micFirstFrameCapturedAt?: number;
  vadSpeechStartedAt?: number;
  vadSpeechEndedAt?: number;
  micLastFrameCapturedAt?: number;
  uploadStartedAt?: number;
  uploadFinishedAt?: number;
  clientTurnCommitSentAt?: number;
  serverTurnAckReceivedAt?: number;
  serverTurnDetectedAt?: number;
  modelResponseStartedAt?: number;
  firstModelTextAt?: number;
  firstModelAudioAt?: number;
  modelResponseCompletedAt?: number;
  playbackStartedAt?: number;
  playbackFirstSampleRenderedAt?: number;
  playbackCompletedAt?: number;
  chunksSent: number;
  bytesSent: number;
  audioDurationSentMs: number;
  lastUploadProgressLoggedAt?: number;
  lastUploadProgressLoggedChunks: number;
  completed: boolean;
}

type TextTransportMode = "send_realtime_input" | "send_client_content";

interface LiveAdapter {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendAudio(message: Extract<MediaPortMessage, { type: "audio-chunk" }>): void;
  sendFrame(message: Extract<MediaPortMessage, { type: "visual-frame" }>): void;
  sendText(request: WorkerTextRequest): TextTransportMode | null;
  signalAudioStreamEnd(): void;
  updateContext?(payload: LiveContextUpdate): void;
}

class GeminiLiveAdapter implements LiveAdapter {
  private readonly controller = new AbortController();
  private ready = false;
  private activeSpeechId?: string;
  private readonly preRoll: ArrayBuffer[] = [];
  private preRollBytes = 0;
  private session: Session | null = null;

  constructor(
    private readonly request: WorkerConnectRequest,
    private readonly effectiveConfig: EffectiveRuntimeConfig,
    private readonly reconnectHandle: string | null,
    private readonly callbacks: LiveCallbacks,
    private readonly credentials?: NativeCredentials
  ) {}

  async connect(): Promise<void> {
    const snapshot = this.effectiveConfig.snapshot;
    const profile = resolveLiveModelProfile(snapshot.model);
    const ai = new GoogleGenAI({
      apiKey: this.credentials ? await this.credentials.liveToken(snapshot.apiVersion) : this.request.apiKey,
      apiVersion: this.effectiveConfig.snapshot.apiVersion
    });

    const bootstrap = buildBootstrap(this.request, this.effectiveConfig);
    const controller = this.controller;
    controller.signal.throwIfAborted();
    const timeout = setTimeout(() => {
      controller.abort(new Error("Live connect timed out"));
    }, LIVE_CONNECT_TIMEOUT_MS);
    const thinkingConfig: LiveConnectConfig["thinkingConfig"] = {};
    if (snapshot.thinkingPolicy === "budget_primary") {
      thinkingConfig.thinkingBudget = snapshot.thinkingBudget;
    } else if (snapshot.thinkingPolicy === "level_primary") {
      thinkingConfig.thinkingLevel = toThinkingLevel(snapshot.thinkingLevel);
    }
    if (snapshot.thinkingIncludeThoughts) thinkingConfig.includeThoughts = true;
    const speechConfig: NonNullable<LiveConnectConfig["speechConfig"]> = {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: this.effectiveConfig.snapshot.voiceName
        }
      }
    };
    if (
      this.effectiveConfig.snapshot.speechLanguagePolicy ===
        "explicit_supported" &&
      this.effectiveConfig.snapshot.speechLanguageCode
    ) {
      const language = this.effectiveConfig.snapshot.speechLanguageCode;
      speechConfig.languageCode = profile.modern ? (language === "ru" ? "ru-RU" : "en-US") : language;
    }
    const config: LiveConnectConfig = {
      abortSignal: controller.signal,
      responseModalities: [Modality.AUDIO],
      systemInstruction: bootstrap.systemInstruction,
      thinkingConfig: Object.values(thinkingConfig).some(v => v !== undefined) ? thinkingConfig : undefined,
      tools: snapshot.googleSearch ? [{ googleSearch: {} }] : undefined,
      speechConfig,
      mediaResolution: toMediaResolution(
        this.effectiveConfig.snapshot.mediaResolution
      ),
      inputAudioTranscription: this.effectiveConfig.snapshot.inputTranscriptionEnabled
        ? {}
        : undefined,
      outputAudioTranscription: this.effectiveConfig.snapshot.outputTranscriptionEnabled
        ? {}
        : undefined,
      sessionResumption: {
        handle: this.reconnectHandle ?? undefined
      },
      contextWindowCompression: {
        triggerTokens: "8192",
        slidingWindow: { targetTokens: "4096" }
      },
      enableAffectiveDialog:
        this.effectiveConfig.snapshot.affectiveDialogEnabled || undefined,
      proactivity: profile.proactiveVideo && snapshot.proactiveMode === "pure"
        ? { proactiveVideo: true }
        : !profile.modern && snapshot.proactiveAudioEnabled ? { proactiveAudio: true } : undefined,
      realtimeInputConfig: {
        automaticActivityDetection: snapshot.manualVadEnabled ? { disabled: true } :
          snapshot.customActivityDetectionEnabled
            ? {
                disabled: false,
                startOfSpeechSensitivity: toStartSensitivity(
                  this.effectiveConfig.snapshot.vadSensitivity
                ),
                endOfSpeechSensitivity: toEndSensitivity(
                  this.effectiveConfig.snapshot.vadSensitivity
                ),
                prefixPaddingMs: this.effectiveConfig.snapshot.prefixPaddingMs,
                silenceDurationMs: this.effectiveConfig.snapshot.silenceDurationMs
              }
            : undefined,
        activityHandling: this.effectiveConfig.snapshot.allowInterruption
          ? ActivityHandling.START_OF_ACTIVITY_INTERRUPTS
          : ActivityHandling.NO_INTERRUPTION,
        turnCoverage: toTurnCoverage(
          this.effectiveConfig.snapshot.turnCoveragePolicy
        )
      }
    };

    try {
      const session = await ai.live.connect({
        model: this.effectiveConfig.snapshot.model,
        config,
        callbacks: {
          onmessage: message => {
            if (!controller.signal.aborted) this.callbacks.onmessage(message);
          },
          onerror: error => {
            if (this.ready) this.callbacks.onerror?.(error);
          },
          onclose: event => {
            if (!this.ready) return;
            this.ready = false;
            this.callbacks.onclose?.(event);
          }
        }
      });
      if (controller.signal.aborted) {
        session.close();
        controller.signal.throwIfAborted();
      }
      this.session = session;
      this.ready = true;
      this.callbacks.onopen?.();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(
          `Live connect timed out after ${LIVE_CONNECT_TIMEOUT_MS} ms`
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    if (bootstrap.startupTurn && !this.reconnectHandle) {
      this.sendText({
        text: bootstrap.startupTurn,
        hidden: true,
        source: "startup_instruction"
      });
    }
  }

  async disconnect(): Promise<void> {
    this.ready = false;
    this.controller.abort();
    this.session?.close();
    this.session = null;
  }

  sendAudio(message: Extract<MediaPortMessage, { type: "audio-chunk" }>): void {
    if (!this.session) return;
    if (this.effectiveConfig.snapshot.manualVadEnabled) {
      // The audio port preserves ordering even if telemetry IPC arrives late.
      if (this.activeSpeechId && message.turnId !== this.activeSpeechId) this.endSpeech();
      if (!message.turnId) {
        const maxBytes = this.effectiveConfig.snapshot.prefixPaddingMs * 32;
        this.preRoll.push(message.buffer);
        this.preRollBytes += message.buffer.byteLength;
        while (this.preRollBytes > maxBytes && this.preRoll.length) {
          this.preRollBytes -= this.preRoll.shift()!.byteLength;
        }
        return;
      }
      if (!this.activeSpeechId) {
        this.activeSpeechId = message.turnId;
        this.session.sendRealtimeInput({ activityStart: {} });
        for (const buffer of this.preRoll) this.uploadAudio(buffer);
        this.preRoll.length = this.preRollBytes = 0;
      }
    }
    this.uploadAudio(message.buffer);
  }

  updateContext(payload: LiveContextUpdate) {
    if (!this.session || !this.ready) return;
    const settings = { ...this.request.settings, ...payload };
    const changed = settings.systemPrompt !== this.request.settings.systemPrompt ||
      settings.proactiveCommentaryPolicy !== this.request.settings.proactiveCommentaryPolicy;
    const searchChanged = settings.googleSearch !== this.request.settings.googleSearch;
    if (!changed && !searchChanged) return;
    this.session.sendContextUpdate({
      systemInstruction: changed
        ? buildBootstrap({ ...this.request, settings }, this.effectiveConfig).systemInstruction
        : undefined,
      tools: searchChanged ? { tools: settings.googleSearch ? [{ googleSearch: {} }] : [] } : undefined
    });
    this.request.settings = settings;
    this.effectiveConfig.snapshot.googleSearch = settings.googleSearch;
    const decision = this.effectiveConfig.diagnostics.find(item => item.field === "tools.googleSearch");
    if (decision) decision.action = settings.googleSearch ? "kept" : "disabled";
  }

  private uploadAudio(buffer: ArrayBuffer) {
    this.session?.sendRealtimeInput({
      audio: { data: encodeMedia(buffer), mimeType: "audio/pcm;rate=16000" }
    });
  }

  private endSpeech() {
    if (this.activeSpeechId) this.session?.sendRealtimeInput({ activityEnd: {} });
    this.activeSpeechId = undefined;
  }

  sendFrame(message: Extract<MediaPortMessage, { type: "visual-frame" }>): void {
    this.session?.sendRealtimeInput({
      video: {
        data: encodeMedia(message.buffer),
        mimeType: message.mimeType
      }
    });
  }

  sendText(request: WorkerTextRequest): TextTransportMode | null {
    const text = request.hidden
      ? `[hidden-instruction]\n${request.text}\n[/hidden-instruction]`
      : request.text;

    const forceRealtimeInput =
      this.effectiveConfig.snapshot.textTransportPolicy === "realtime_only";
    if (forceRealtimeInput || request.source === "proactive_hidden_hint") {
      this.session?.sendRealtimeInput({ text });
      return "send_realtime_input";
    }

    this.session?.sendClientContent({
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete: true
    });
    return "send_client_content";
  }

  signalAudioStreamEnd(): void {
    if (this.effectiveConfig.snapshot.manualVadEnabled) {
      this.endSpeech();
      this.preRoll.length = this.preRollBytes = 0;
    } else {
      this.session?.sendRealtimeInput({ audioStreamEnd: true });
    }
  }
}

export class MockLiveAdapter implements LiveAdapter {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly effectiveConfig: EffectiveRuntimeConfig,
    private readonly callbacks: LiveCallbacks
  ) {}

  async connect(): Promise<void> {
    this.callbacks.onopen?.();
    this.timer = setTimeout(() => {
      const mockMessage = {
        serverContent: {
          outputTranscription: {
            text: "Mock live adapter connected.",
            finished: true
          },
          generationComplete: true,
          turnComplete: true
        }
      } as LiveServerMessage;
      this.callbacks.onmessage(mockMessage);
    }, 250);
  }

  async disconnect(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.callbacks.onclose?.(new CloseEvent("close"));
  }

  sendAudio(): void {}
  sendFrame(): void {}
  signalAudioStreamEnd(): void {}

  sendText(request: WorkerTextRequest): TextTransportMode {
    const transportMode =
      this.effectiveConfig.snapshot.textTransportPolicy === "realtime_only" ||
      request.source === "proactive_hidden_hint"
        ? "send_realtime_input"
        : "send_client_content";
    const degraded =
      this.effectiveConfig.snapshot.apiVersion === "v1beta" &&
      this.effectiveConfig.snapshot.proactiveAudioEnabled;

    this.callbacks.onmessage({
      serverContent: {
        outputTranscription: {
          text: degraded
            ? "Mock adapter simulated capability degradation."
            : `Mock echo: ${request.text}`,
          finished: true
        },
        generationComplete: true,
        turnComplete: true
      }
    } as LiveServerMessage);
    return transportMode;
  }
}

export class LiveSessionManager {
  private reconnectManager = new ReconnectManager();
  private adapter: LiveAdapter | null = null;
  private connectRequest: WorkerConnectRequest | null = null;
  private effectiveConfig: EffectiveRuntimeConfig | null = null;
  private sessionId: string | undefined;
  private reconnectHandle: string | null = null;
  private resumable = false;
  private connectConfigLocked = false;
  private waitingForInput = false;
  private manualDisconnect = false;
  private disconnectInProgress = false;
  private userSpeaking = false;
  private modelSpeaking = false;
  private userSpeechResetTimer: NodeJS.Timeout | null = null;
  private connectStartedAt = 0;
  private turnContexts = new Map<string, TurnLatencyContext>();
  private pendingTurnQueue: string[] = [];
  private activeModelTurnId: string | null = null;
  private pendingProactiveTriggers: number[] = [];
  private autonomousResponseActive = false;
  private modelTranscriptBuffers = new Map<string, string>();
  private modelThoughtBuffers = new Map<string, string>();
  private autonomousModelTranscriptBuffer = "";
  private autonomousModelThoughtBuffer = "";
  private responseStartTypeCounts: Record<
    "reactive_user_turn" | "autonomous_proactive" | "unknown",
    number
  > = {
    reactive_user_turn: 0,
    autonomous_proactive: 0,
    unknown: 0
  };

  constructor(private readonly callbacks: SessionManagerCallbacks) {}

  async connect(
    request: WorkerConnectRequest,
    effectiveConfig: EffectiveRuntimeConfig
  ): Promise<void> {
    this.manualDisconnect = false;
    this.disconnectInProgress = false;
    this.connectConfigLocked = true;
    this.connectRequest = request;
    this.effectiveConfig = effectiveConfig;
    this.connectStartedAt = Date.now();
    this.turnContexts.clear();
    this.pendingTurnQueue = [];
    this.activeModelTurnId = null;
    this.pendingProactiveTriggers = [];
    this.autonomousResponseActive = false;
    this.modelTranscriptBuffers.clear();
    this.modelThoughtBuffers.clear();
    this.autonomousModelTranscriptBuffer = "";
    this.autonomousModelThoughtBuffer = "";
    this.responseStartTypeCounts = {
      reactive_user_turn: 0,
      autonomous_proactive: 0,
      unknown: 0
    };
    this.emitState("connecting");
    this.reconnectManager.reset();

    const adapter = this.createAdapter(request, effectiveConfig);
    this.adapter = adapter;
    try {
      await adapter.connect();
      if (this.adapter !== adapter || this.manualDisconnect) throw new Error("Connection canceled");
      this.emit({
        type: "effective-config",
        payload: effectiveConfig
      });
    } catch (error) {
      if (this.adapter !== adapter || this.manualDisconnect) throw error;
      this.reconnectManager.reset();
      this.adapter = null;
      await adapter.disconnect().catch(() => undefined);
      this.clearSessionContinuationState();
      this.clearUserSpeechActivity();
      const message = error instanceof Error ? error.message : String(error);
      this.emitState("error", message);
      throw error;
    }
  }

  async disconnect(mode: DisconnectMode = "pause"): Promise<void> {
    if (this.disconnectInProgress) {
      return;
    }
    this.disconnectInProgress = true;
    this.manualDisconnect = true;
    this.reconnectManager.reset();
    const now = Date.now();
    for (const turn of this.turnContexts.values()) {
      if (!turn.completed) {
        this.emitTurnAborted(turn.turnId, now, "user_cancel", "upload");
      }
    }
    this.turnContexts.clear();
    this.pendingTurnQueue = [];
    this.activeModelTurnId = null;
    this.pendingProactiveTriggers = [];
    this.autonomousResponseActive = false;
    this.modelTranscriptBuffers.clear();
    this.modelThoughtBuffers.clear();
    this.autonomousModelTranscriptBuffer = "";
    this.autonomousModelThoughtBuffer = "";
    this.waitingForInput = false;
    this.modelSpeaking = false;
    this.clearUserSpeechActivity();
    this.emit({ type: "playback-clear" });
    this.emitState("disconnecting");
    const adapter = this.adapter;
    this.adapter = null;
    try {
      try {
        adapter?.signalAudioStreamEnd();
      } finally {
        await adapter?.disconnect();
      }
    } finally {
      if (mode === "terminate" || !this.effectiveConfig?.snapshot.sessionResumptionEnabled) {
        this.clearSessionContinuationState();
      }
      this.emitState("disconnected");
      this.disconnectInProgress = false;
    }
  }

  updateContext(payload: LiveContextUpdate) {
    const effective = this.effectiveConfig;
    if (!effective || !resolveLiveModelProfile(effective.snapshot.model).contextUpdates ||
        !this.adapter?.updateContext || this.manualDisconnect) return;
    try {
      this.adapter.updateContext(payload);
      this.emit({ type: "effective-config", payload: effective });
    } catch {
      this.emitLatencyDiagnostic("context_update_failed", { timestamp: Date.now() }, "warn", "session");
    }
  }

  sendText(request: WorkerTextRequest): void {
    if (this.manualDisconnect || this.disconnectInProgress) {
      return;
    }
    if (request.source === "proactive_hidden_hint") {
      this.pendingProactiveTriggers.push(Date.now());
    }
    const transport = this.adapter?.sendText(request) ?? null;
    if (!transport) {
      return;
    }
    this.emitLatencyDiagnostic(
      "text_transport_selected",
      {
        timestamp: Date.now(),
        source: request.source,
        transport,
        model: this.effectiveConfig?.snapshot.model,
        modelPreset: this.effectiveConfig?.snapshot.modelPreset
      },
      "debug",
      "capability"
    );
  }

  handleVoiceTurnEvent(event: VoiceTurnTelemetryEvent): void {
    if (this.manualDisconnect || this.effectiveConfig?.snapshot.modelPreset === "duplex_1") return;
    if (event.event === "mic_capture_started") {
      this.emitLatencyDiagnostic("mic_capture_started", {
        timestamp: event.timestamp,
        deviceId: event.deviceId,
        sampleRate: event.sampleRate,
        channelCount: event.channelCount,
        sessionId: this.sessionId
      });
      return;
    }

    if (event.event === "mic_stream_paused") {
      this.adapter?.signalAudioStreamEnd();
      this.emitLatencyDiagnostic("audio_stream_end_sent", {
        timestamp: event.timestamp,
        reason: event.reason,
        sessionId: this.sessionId
      });
      return;
    }

    const turn = this.ensureTurnContext(event.turnId);
    switch (event.event) {
      case "mic_first_frame_captured":
        turn.micFirstFrameCapturedAt = event.timestamp;
        this.emitLatencyDiagnostic("mic_first_frame_captured", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          frameIndex: event.frameIndex,
          volumeLevel: event.volumeLevel,
          sessionId: this.sessionId
        });
        return;
      case "vad_speech_started":
        turn.vadSpeechStartedAt = event.timestamp;
        this.emitLatencyDiagnostic("vad_speech_started", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          vadSensitivity: event.vadSensitivity,
          currentVolume: event.currentVolume,
          threshold: event.threshold,
          sessionId: this.sessionId
        });
        return;
      case "vad_speech_ended":
        turn.vadSpeechEndedAt = event.timestamp;
        this.emitLatencyDiagnostic("vad_speech_ended", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          silenceDurationMs: event.silenceDurationMs,
          speechDurationMs: event.speechDurationMs,
          sessionId: this.sessionId
        });
        return;
      case "mic_last_frame_captured":
        turn.micLastFrameCapturedAt = event.timestamp;
        this.emitLatencyDiagnostic("mic_last_frame_captured", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          frameIndex: event.frameIndex,
          sessionId: this.sessionId
        });
        return;
      case "user_turn_input_completed":
        turn.uploadFinishedAt = event.timestamp;
        turn.clientTurnCommitSentAt = event.timestamp;
        if (!this.pendingTurnQueue.includes(turn.turnId)) {
          this.pendingTurnQueue.push(turn.turnId);
        }
        this.emitLatencyDiagnostic("client_turn_commit_sent", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          commitMode: this.effectiveConfig?.snapshot.manualVadEnabled ? "explicit_activity" : "implicit_auto_activity_detection",
          explicitCommitSent: false,
          frameIndex: event.frameIndex,
          speechDurationMs: event.speechDurationMs,
          silenceDurationMs: event.silenceDurationMs,
          ...this.getTurnModeDetails(),
          sessionId: this.sessionId
        });
        this.emitLatencyDiagnostic("audio_stream_upload_finished", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          totalChunksSent: turn.chunksSent,
          totalBytesSent: turn.bytesSent,
          totalAudioDurationMs: Math.round(turn.audioDurationSentMs),
          frameIndex: event.frameIndex,
          speechDurationMs: event.speechDurationMs,
          silenceDurationMs: event.silenceDurationMs,
          sessionId: this.sessionId
        });
        return;
      case "playback_started":
        turn.playbackStartedAt = event.timestamp;
        this.emitLatencyDiagnostic("playback_started", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          outputDevice: event.outputDevice,
          bufferedAudioMs: event.bufferedAudioMs,
          sessionId: this.sessionId
        });
        return;
      case "playback_first_sample_rendered":
        turn.playbackFirstSampleRenderedAt = event.timestamp;
        this.emitLatencyDiagnostic("playback_first_sample_rendered", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          outputDevice: event.outputDevice,
          bufferedAudioMs: event.bufferedAudioMs,
          sessionId: this.sessionId
        });
        return;
      case "playback_completed":
        turn.playbackCompletedAt = event.timestamp;
        this.emitLatencyDiagnostic("playback_completed", {
          turnId: turn.turnId,
          timestamp: event.timestamp,
          playbackDurationMs: event.playbackDurationMs,
          sessionId: this.sessionId
        });
        this.emitTurnLatencySummary(turn.turnId);
        return;
      case "turn_aborted":
        this.emitTurnAborted(
          turn.turnId,
          event.timestamp,
          event.reasonCode,
          event.stage,
          event.reasonDetails
        );
    }
  }

  handleMediaMessage(message: unknown): void {
    if (this.manualDisconnect || this.disconnectInProgress) {
      return;
    }
    if (!this.adapter) {
      return;
    }

    if (!isMediaPortMessage(message)) {
      this.emit({
        type: "diagnostics",
        payload: {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          level: "warn",
          category: "media",
          message: "Dropped malformed media payload",
          details: {
            payloadType:
              message === null
                ? "null"
                : Array.isArray(message)
                  ? "array"
                  : typeof message
          }
        }
      });
      return;
    }

    if (message.type === "audio-chunk") {
      if (this.effectiveConfig?.snapshot.modelPreset === "duplex_1") {
        this.adapter.sendAudio(message);
        return;
      }
      if (message.turnId || message.volumeLevel === undefined) {
        const started = !this.userSpeaking;
        this.userSpeaking = true;
        this.scheduleUserSpeechReset();
        if (started) this.emitState("connected");
      }
      this.handleAudioChunk(message);
      return;
    }

    this.adapter.sendFrame(message);
  }

  private readonly liveCallbacks: LiveCallbacks = {
    onopen: () => {
      this.reconnectManager.reset();
      this.emit({
        type: "diagnostics",
        payload: {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          level: "info",
          category: "session",
          message: "Live session socket opened",
          details: {
            connectElapsedMs: this.connectStartedAt
              ? Date.now() - this.connectStartedAt
              : null
          }
        }
      });
      this.emitState("connected");
    },
    onmessage: (message) => {
      if (this.manualDisconnect || this.disconnectInProgress) {
        return;
      }
      const receivedAt = Date.now();
      if (message.setupComplete?.sessionId) {
        this.sessionId = message.setupComplete.sessionId;
      }

      if (message.sessionResumptionUpdate) {
        this.reconnectHandle = message.sessionResumptionUpdate.newHandle ?? null;
        this.resumable = message.sessionResumptionUpdate.resumable ?? false;
      }

      const serverContent = message.serverContent;
      const previousWaitingForInput = this.waitingForInput;
      const nextWaitingForInput = serverContent?.waitingForInput ?? previousWaitingForInput;
      const wasSpeaking = this.modelSpeaking;
      const wasUserSpeaking = this.userSpeaking;
      const processing = serverContent?.interactionStatus === "IN_PROGRESS";
      const finished = !processing && (serverContent?.interactionStatus === "IDLE" ||
        serverContent?.turnComplete || serverContent?.generationComplete);
      const voiceActivityType = message.voiceActivity?.voiceActivityType;
      const vadSignalType = message.voiceActivityDetectionSignal?.vadSignalType;
      if (voiceActivityType) {
        this.emitLatencyDiagnostic(
          "voice_activity_signal",
          {
            timestamp: receivedAt,
            voiceActivityType,
            sessionId: this.sessionId
          },
          "debug",
          "audio"
        );
      }
      if (vadSignalType) {
        this.emitLatencyDiagnostic(
          "vad_signal_received",
          {
            timestamp: receivedAt,
            vadSignalType,
            sessionId: this.sessionId
          },
          "debug",
          "audio"
        );
      }
      const hasModelAudio = Boolean(
        serverContent?.modelTurn?.parts?.some((part) => part.inlineData?.data)
      );
      const hasModelText = Boolean(
        serverContent?.outputTranscription?.text ||
          serverContent?.modelTurn?.parts?.some((part) => Boolean(part.text))
      );
      const hasModelSignal = hasModelAudio || hasModelText;
      let responseTurnId = this.activeModelTurnId;
      if (!responseTurnId && voiceActivityType === VoiceActivityType.ACTIVITY_END) {
        responseTurnId = this.claimNextModelTurn(receivedAt, "voice_activity_end");
      }
      if (
        !responseTurnId &&
        vadSignalType === VadSignalType.VAD_SIGNAL_TYPE_EOS
      ) {
        responseTurnId = this.claimNextModelTurn(receivedAt, "vad_signal_eos");
      }
      if (!responseTurnId && previousWaitingForInput && !nextWaitingForInput) {
        responseTurnId = this.claimNextModelTurn(
          receivedAt,
          "waiting_for_input_cleared"
        );
      }
      if (!responseTurnId && hasModelSignal) {
        responseTurnId = this.claimNextModelTurn(
          receivedAt,
          "server_content_model_signal"
        );
      }
      const responseModality = hasModelAudio
        ? hasModelText
          ? "multimodal"
          : "audio"
        : "text";
      const modelTextChunk = extractModelTextChunk(serverContent);
      const modelThoughtChunk = extractModelThoughtChunk(serverContent);
      if (modelTextChunk) {
        if (responseTurnId) {
          this.appendModelTranscriptChunk(responseTurnId, modelTextChunk);
        } else {
          this.autonomousModelTranscriptBuffer = mergeTranscriptChunk(
            this.autonomousModelTranscriptBuffer,
            modelTextChunk
          );
        }
      }
      if (modelThoughtChunk) {
        if (responseTurnId) {
          this.appendModelThoughtChunk(responseTurnId, modelThoughtChunk);
        } else {
          this.autonomousModelThoughtBuffer = mergeTranscriptChunk(
            this.autonomousModelThoughtBuffer,
            modelThoughtChunk
          );
        }
      }

      if (responseTurnId) {
        const turn = this.ensureTurnContext(responseTurnId);
        if (!turn.modelResponseStartedAt && hasModelSignal) {
          turn.modelResponseStartedAt = receivedAt;
          this.emitLatencyDiagnostic("model_response_started", {
            turnId: responseTurnId,
            timestamp: receivedAt,
            responseModality,
            startType: "reactive_user_turn",
            model: this.effectiveConfig?.snapshot.model ?? null,
            sessionId: this.sessionId
          });
          this.emitResponseStartTypeCount("reactive_user_turn", receivedAt);
        }
        if (hasModelText && !turn.firstModelTextAt) {
          turn.firstModelTextAt = receivedAt;
          const textSoFar =
            serverContent?.outputTranscription?.text ??
            serverContent?.modelTurn?.parts
              ?.map((part) => part.text ?? "")
              .join(" ")
              .trim() ??
            "";
          this.emitLatencyDiagnostic("first_model_text_received", {
            turnId: responseTurnId,
            timestamp: receivedAt,
            tokenCountSoFar: estimateTokenCount(textSoFar),
            sessionId: this.sessionId
          });
        }
        if (hasModelAudio && !turn.firstModelAudioAt) {
          turn.firstModelAudioAt = receivedAt;
          const firstAudioPart = serverContent?.modelTurn?.parts?.find((part) =>
            Boolean(part.inlineData?.data)
          );
          const audioData = firstAudioPart?.inlineData?.data ?? "";
          this.emitLatencyDiagnostic("first_model_audio_received", {
            turnId: responseTurnId,
            timestamp: receivedAt,
            chunkSize: Math.floor(audioData.replace(/=+$/, "").length * 0.75),
            audioFormat:
              firstAudioPart?.inlineData?.mimeType ?? "audio/pcm;rate=24000",
            sessionId: this.sessionId
          });
        }
      }
      if (!responseTurnId && hasModelSignal && !this.autonomousResponseActive) {
        const proactiveTriggerAt = this.pendingProactiveTriggers.shift();
        const startType = proactiveTriggerAt ? "autonomous_proactive" : "unknown";
        this.autonomousResponseActive = true;
        this.emitLatencyDiagnostic("model_response_started", {
          timestamp: receivedAt,
          responseModality,
          startType,
          model: this.effectiveConfig?.snapshot.model ?? null,
          sessionId: this.sessionId
        });
        this.emitResponseStartTypeCount(startType, receivedAt);
        if (startType === "autonomous_proactive" && proactiveTriggerAt !== undefined) {
          this.emitProactivityAutonomousStartCount(receivedAt);
          this.emitLatencyDiagnostic(
            "proactivity_trigger_to_model_start_ms",
            {
              timestamp: receivedAt,
              sessionId: this.sessionId,
              latencyMs: Math.max(0, receivedAt - proactiveTriggerAt)
            },
            "info",
            "proactive"
          );
        }
      }

      const mapped = mapLiveServerMessage(message, responseTurnId ?? undefined);
      for (const event of mapped) {
        if (event.type === "audio-output") {
          this.modelSpeaking = true;
        }
        if (event.type === "playback-clear") {
          this.modelSpeaking = false;
        }
        this.emit(event);
      }

      this.waitingForInput = nextWaitingForInput;
      if (serverContent?.interrupted && responseTurnId) {
        this.emitTurnAborted(
          responseTurnId,
          receivedAt,
          "user_cancel",
          "model",
          "Model generation interrupted"
        );
      }

      if (finished && responseTurnId) {
        this.flushTurnModelThought(responseTurnId, receivedAt);
        this.flushTurnModelTranscript(responseTurnId, receivedAt);
        const turn = this.ensureTurnContext(responseTurnId);
        if (!turn.modelResponseCompletedAt) {
          turn.modelResponseCompletedAt = receivedAt;
          this.emitLatencyDiagnostic("model_response_completed", {
            turnId: responseTurnId,
            timestamp: receivedAt,
            durationMs:
              turn.modelResponseStartedAt !== undefined
                ? Math.max(0, receivedAt - turn.modelResponseStartedAt)
                : null,
            completionReason: serverContent?.interrupted
              ? "interrupted"
              : serverContent?.generationComplete
                ? "generation_complete"
                : "turn_complete",
            sessionId: this.sessionId
          });
        }
        if (!turn.firstModelAudioAt) {
          this.emitTurnLatencySummary(responseTurnId);
        }
        this.activeModelTurnId = null;
      }
      if (
        finished &&
        !responseTurnId
      ) {
        this.flushAutonomousModelThought(receivedAt);
        this.flushAutonomousModelTranscript(receivedAt);
        this.autonomousResponseActive = false;
      }

      if (finished) {
        this.modelSpeaking = false;
      }
      if (serverContent?.inputTranscription?.finished) {
        this.clearUserSpeechActivity();
      }

      if (message.setupComplete || message.sessionResumptionUpdate || finished ||
          wasSpeaking !== this.modelSpeaking || wasUserSpeaking !== this.userSpeaking ||
          previousWaitingForInput !== nextWaitingForInput) {
        this.emitState("connected");
      }
    },
    onerror: (error) => {
      const timestamp = Date.now();
      this.emitLatencyDiagnostic("session_error", {
        timestamp,
        sessionId: this.sessionId,
        error: toErrorDetails(error)
      }, "error", "session");
      for (const turn of this.turnContexts.values()) {
        if (!turn.completed) {
          this.emitTurnAborted(
            turn.turnId,
            timestamp,
            "api_sdk_error",
            "server",
            error.message
          );
        }
      }
      this.emitState("error", error.message);
    },
    onclose: (event) => {
      const timestamp = Date.now();
      const wasExpected = this.manualDisconnect;
      this.emitLatencyDiagnostic(
        "session_closed",
        {
          timestamp,
          sessionId: this.sessionId,
          closeCode: event.code,
          closeReason: event.reason,
          wasExpected
        },
        wasExpected ? "info" : "warn",
        "session"
      );

      if (this.manualDisconnect || !this.connectRequest || !this.effectiveConfig) {
        this.adapter = null;
        this.clearUserSpeechActivity();
        this.emitState("disconnected");
        this.turnContexts.clear();
        this.pendingTurnQueue = [];
        this.activeModelTurnId = null;
        this.pendingProactiveTriggers = [];
        this.autonomousResponseActive = false;
        this.modelTranscriptBuffers.clear();
        this.modelThoughtBuffers.clear();
        this.autonomousModelTranscriptBuffer = "";
        this.autonomousModelThoughtBuffer = "";
        return;
      }

      for (const turn of this.turnContexts.values()) {
        if (!turn.completed) {
          this.emitTurnAborted(
            turn.turnId,
            timestamp,
            "network_issue",
            "server",
            event.reason
          );
        }
      }

      this.adapter = null;
      this.clearUserSpeechActivity();
      if (isPermanentFailure(event.reason) || event.code === 1008) {
        this.clearSessionContinuationState();
        this.emitState("error", event.reason || "Live setup rejected");
        return;
      }
      this.emitState("reconnecting");
      this.scheduleReconnect();
    }
  };

  private createAdapter(
    request: WorkerConnectRequest,
    effectiveConfig: EffectiveRuntimeConfig
  ): LiveAdapter {
    if (request.useMock) return new MockLiveAdapter(effectiveConfig, this.liveCallbacks);
    if (effectiveConfig.snapshot.modelPreset === "duplex_1") {
      return new DuplexAdapter(request, effectiveConfig, this.callbacks.emit,
        () => this.liveCallbacks.onopen?.(),
        (source, active) => {
          const field = source === "model" ? "modelSpeaking" : "userSpeaking";
          if (this[field] !== active) {
            this[field] = active;
            this.emitState("connected");
          }
        },
        (reason) => {
          this.clearUserSpeechActivity();
          this.adapter = null;
          this.clearSessionContinuationState();
          this.emit({ type: "playback-clear" });
          this.emitState("error", reason);
        }, this.callbacks.credentials);
    }
    return new GeminiLiveAdapter(request, effectiveConfig, this.reconnectHandle,
      this.liveCallbacks, this.callbacks.credentials);
  }

  private scheduleReconnect(lastError?: string): void {
    const delay = this.reconnectManager.schedule(async () => {
      if (!this.connectRequest || !this.effectiveConfig || this.manualDisconnect) {
        return;
      }

      const adapter = this.createAdapter(this.connectRequest, this.effectiveConfig);
      this.adapter = adapter;
      try {
        await adapter.connect();
      } catch (error) {
        if (this.manualDisconnect || this.adapter !== adapter) return;
        this.adapter = null;
        await adapter.disconnect().catch(() => undefined);
        const message = error instanceof Error ? error.message : String(error);
        this.emit({
          type: "diagnostics",
          payload: {
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            level: "error",
            category: "session",
            message: "Reconnect attempt failed",
            details: {
              error: toErrorDetails(error),
              reconnectCount: this.reconnectManager.reconnectCount
            }
          }
        });
        if (isPermanentFailure(message) || this.reconnectManager.reconnectCount >= 5) {
          this.clearSessionContinuationState();
          this.emitState("error", message);
          return;
        }
        this.emitState("reconnecting", message);
        this.scheduleReconnect(message);
      }
    });

    this.emit({
      type: "diagnostics",
      payload: {
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        level: "info",
        category: "session",
        message: "Reconnect scheduled",
        details: {
          delay,
          reconnectCount: this.reconnectManager.reconnectCount,
          lastError
        }
      }
    });
  }

  private handleAudioChunk(
    message: Extract<MediaPortMessage, { type: "audio-chunk" }>
  ): void {
    if (message.turnId) {
      const turn = this.ensureTurnContext(message.turnId);
      if (!turn.uploadStartedAt) {
        turn.uploadStartedAt = Date.now();
        this.emitLatencyDiagnostic("audio_stream_upload_started", {
          turnId: turn.turnId,
          timestamp: turn.uploadStartedAt,
          sessionId: this.sessionId,
          transportState: "connected"
        });
      }

      turn.chunksSent += 1;
      turn.bytesSent += message.buffer.byteLength;
      turn.audioDurationSentMs += (message.buffer.byteLength / 2 / 16000) * 1000;
      const now = Date.now();
      const elapsedSinceLastLog = turn.lastUploadProgressLoggedAt
        ? now - turn.lastUploadProgressLoggedAt
        : Number.POSITIVE_INFINITY;
      const loggedChunkGap =
        turn.chunksSent - turn.lastUploadProgressLoggedChunks;
      const shouldLog =
        turn.lastUploadProgressLoggedAt === undefined ||
        elapsedSinceLastLog >= AUDIO_UPLOAD_LOG_INTERVAL_MS ||
        loggedChunkGap >= AUDIO_UPLOAD_LOG_CHUNK_INTERVAL;

      if (shouldLog) {
        turn.lastUploadProgressLoggedAt = now;
        turn.lastUploadProgressLoggedChunks = turn.chunksSent;
        this.emitLatencyDiagnostic("audio_chunk_sent", {
          turnId: turn.turnId,
          timestamp: now,
          chunksSent: turn.chunksSent,
          bytesSent: turn.bytesSent,
          audioDurationSentMs: Math.round(turn.audioDurationSentMs),
          sessionId: this.sessionId
        }, "debug");
      }
    }

    this.adapter?.sendAudio(message);
  }

  private ensureTurnContext(turnId: string): TurnLatencyContext {
    const existing = this.turnContexts.get(turnId);
    if (existing) {
      return existing;
    }

    const created: TurnLatencyContext = {
      turnId,
      chunksSent: 0,
      bytesSent: 0,
      audioDurationSentMs: 0,
      lastUploadProgressLoggedChunks: 0,
      completed: false
    };
    this.turnContexts.set(turnId, created);
    return created;
  }

  private claimNextModelTurn(
    timestamp: number,
    sourceEventName: string
  ): string | null {
    const queuedTurnId = this.pendingTurnQueue.shift();
    const fallbackTurnId =
      queuedTurnId ??
      Array.from(this.turnContexts.values())
        .find((turn) => !turn.completed && turn.uploadFinishedAt !== undefined)
        ?.turnId ??
      null;
    if (!fallbackTurnId) {
      return null;
    }

    this.activeModelTurnId = fallbackTurnId;
    const turn = this.ensureTurnContext(fallbackTurnId);
    if (!turn.serverTurnAckReceivedAt) {
      turn.serverTurnAckReceivedAt = timestamp;
      this.emitLatencyDiagnostic("server_turn_ack_received", {
        turnId: turn.turnId,
        timestamp,
        sourceEventName,
        ...this.getTurnModeDetails(),
        sessionId: this.sessionId
      });
    }
    if (!turn.serverTurnDetectedAt) {
      turn.serverTurnDetectedAt = timestamp;
      this.emitLatencyDiagnostic("server_turn_detected", {
        turnId: turn.turnId,
        timestamp,
        sourceEventName,
        sessionId: this.sessionId
      });
    }
    return fallbackTurnId;
  }

  private emitTurnLatencySummary(turnId: string): void {
    const turn = this.turnContexts.get(turnId);
    if (!turn || turn.completed) {
      return;
    }

    this.emitLatencyDiagnostic("turn_latency_summary", {
      turnId,
      timestamp: Date.now(),
      speechStartToVadStartMs: toLatency(
        turn.micFirstFrameCapturedAt,
        turn.vadSpeechStartedAt
      ),
      speechEndDetectionLagMs: toLatency(
        turn.micLastFrameCapturedAt,
        turn.vadSpeechEndedAt
      ),
      captureStartToUploadStartMs: toLatency(
        turn.micFirstFrameCapturedAt,
        turn.uploadStartedAt
      ),
      clientTurnCommitToServerAckMs: toLatency(
        turn.clientTurnCommitSentAt,
        turn.serverTurnAckReceivedAt
      ),
      lastAudioSentToServerTurnDetectedMs: toLatency(
        turn.uploadFinishedAt,
        turn.serverTurnDetectedAt
      ),
      serverTurnDetectedToModelStartMs: toLatency(
        turn.serverTurnDetectedAt,
        turn.modelResponseStartedAt
      ),
      modelStartToFirstTextMs: toLatency(
        turn.modelResponseStartedAt,
        turn.firstModelTextAt
      ),
      modelStartToFirstAudioMs: toLatency(
        turn.modelResponseStartedAt,
        turn.firstModelAudioAt
      ),
      firstAudioToPlaybackStartMs: toLatency(
        turn.firstModelAudioAt,
        turn.playbackStartedAt
      ),
      userSpeechEndToPlaybackStartMs: toLatency(
        turn.vadSpeechEndedAt ?? turn.uploadFinishedAt,
        turn.playbackStartedAt
      ),
      totalTurnDurationMs: toLatency(
        turn.micFirstFrameCapturedAt,
        turn.playbackCompletedAt ?? turn.modelResponseCompletedAt
      ),
      ...this.getTurnModeDetails(),
      sessionId: this.sessionId
    });
    turn.completed = true;
    this.turnContexts.delete(turnId);
    this.pendingTurnQueue = this.pendingTurnQueue.filter((id) => id !== turnId);
    if (this.activeModelTurnId === turnId) {
      this.activeModelTurnId = null;
    }
  }

  private emitTurnAborted(
    turnId: string,
    timestamp: number,
    reasonCode: NonNullable<Extract<VoiceTurnTelemetryEvent, { event: "turn_aborted" }>["reasonCode"]>,
    stage: NonNullable<Extract<VoiceTurnTelemetryEvent, { event: "turn_aborted" }>["stage"]>,
    reasonDetails?: string
  ): void {
    this.emitLatencyDiagnostic(
      "turn_aborted",
      {
        turnId,
        timestamp,
        reasonCode,
        reasonDetails,
        stage,
        sessionId: this.sessionId
      },
      reasonCode === "normal_completion" ? "info" : "warn",
      "session"
    );
    this.turnContexts.delete(turnId);
    this.pendingTurnQueue = this.pendingTurnQueue.filter((id) => id !== turnId);
    if (this.activeModelTurnId === turnId) {
      this.activeModelTurnId = null;
    }
  }

  private emitLatencyDiagnostic(
    eventName: string,
    payload: Record<string, unknown>,
    level: "debug" | "info" | "warn" | "error" = "info",
    category: "session" | "audio" | "media" | "worker" | "capability" | "proactive" | "storage" = "audio"
  ): void {
    const timestamp =
      typeof payload.timestamp === "number" ? payload.timestamp : Date.now();
    const turnId =
      typeof payload.turnId === "string" ? payload.turnId : undefined;
    const sessionId =
      typeof payload.sessionId === "string"
        ? payload.sessionId
        : this.sessionId;
    this.emit({
      type: "diagnostics",
      payload: {
        id: crypto.randomUUID(),
        timestamp,
        event: eventName,
        turnId,
        sessionId,
        level,
        category,
        message: eventName,
        details: payload
      }
    });
  }

  private getTurnModeDetails(): Record<string, unknown> {
    return {
      proactiveMode: this.effectiveConfig?.snapshot.proactiveMode ?? null,
      proactiveAudioEnabled:
        this.effectiveConfig?.snapshot.proactiveAudioEnabled ?? null,
      apiVersion: this.effectiveConfig?.snapshot.apiVersion ?? null,
      customActivityDetectionEnabled:
        this.effectiveConfig?.snapshot.customActivityDetectionEnabled ?? null
    };
  }

  private scheduleUserSpeechReset(): void {
    if (!this.connectRequest) {
      return;
    }

    if (this.userSpeechResetTimer) {
      clearTimeout(this.userSpeechResetTimer);
    }

    this.userSpeechResetTimer = setTimeout(() => {
      this.userSpeechResetTimer = null;
      this.userSpeaking = false;
      this.emitState("connected");
    }, this.connectRequest.settings.silenceDurationMs);
  }

  private clearUserSpeechActivity(): void {
    if (this.userSpeechResetTimer) {
      clearTimeout(this.userSpeechResetTimer);
      this.userSpeechResetTimer = null;
    }
    this.userSpeaking = false;
  }

  private clearSessionContinuationState(): void {
    this.connectConfigLocked = false;
    this.connectRequest = null;
    this.effectiveConfig = null;
    this.sessionId = undefined;
    this.reconnectHandle = null;
    this.resumable = false;
    this.waitingForInput = false;
    this.modelSpeaking = false;
    this.pendingProactiveTriggers = [];
    this.autonomousResponseActive = false;
    this.modelTranscriptBuffers.clear();
    this.modelThoughtBuffers.clear();
    this.autonomousModelTranscriptBuffer = "";
    this.autonomousModelThoughtBuffer = "";
  }

  private appendModelTranscriptChunk(turnId: string, chunk: string): void {
    const previous = this.modelTranscriptBuffers.get(turnId) ?? "";
    this.modelTranscriptBuffers.set(turnId, mergeTranscriptChunk(previous, chunk));
  }

  private appendModelThoughtChunk(turnId: string, chunk: string): void {
    const previous = this.modelThoughtBuffers.get(turnId) ?? "";
    this.modelThoughtBuffers.set(turnId, mergeTranscriptChunk(previous, chunk));
  }

  private flushTurnModelThought(turnId: string, timestamp: number): void {
    const text = (this.modelThoughtBuffers.get(turnId) ?? "").trim();
    this.modelThoughtBuffers.delete(turnId);
    if (!text) {
      return;
    }
    this.emit({
      type: "transcript",
      payload: {
        id: crypto.randomUUID(),
        speaker: "model",
        text,
        status: "final",
        createdAt: timestamp,
        thought: true
      }
    });
  }

  private flushTurnModelTranscript(turnId: string, timestamp: number): void {
    const text = (this.modelTranscriptBuffers.get(turnId) ?? "").trim();
    this.modelTranscriptBuffers.delete(turnId);
    if (!text) {
      return;
    }
    this.emit({
      type: "transcript",
      payload: {
        id: crypto.randomUUID(),
        speaker: "model",
        text,
        status: "final",
        createdAt: timestamp
      }
    });
  }

  private flushAutonomousModelTranscript(timestamp: number): void {
    const text = this.autonomousModelTranscriptBuffer.trim();
    this.autonomousModelTranscriptBuffer = "";
    if (!text) {
      return;
    }
    this.emit({
      type: "transcript",
      payload: {
        id: crypto.randomUUID(),
        speaker: "model",
        text,
        status: "final",
        createdAt: timestamp
      }
    });
  }

  private flushAutonomousModelThought(timestamp: number): void {
    const text = this.autonomousModelThoughtBuffer.trim();
    this.autonomousModelThoughtBuffer = "";
    if (!text) {
      return;
    }
    this.emit({
      type: "transcript",
      payload: {
        id: crypto.randomUUID(),
        speaker: "model",
        text,
        status: "final",
        createdAt: timestamp,
        thought: true
      }
    });
  }

  private emitResponseStartTypeCount(
    startType: "reactive_user_turn" | "autonomous_proactive" | "unknown",
    timestamp: number
  ): void {
    this.responseStartTypeCounts[startType] += 1;
    this.emitLatencyDiagnostic(
      "response_start_type_count",
      {
        timestamp,
        sessionId: this.sessionId,
        startType,
        count: this.responseStartTypeCounts[startType],
        windowMs: this.connectStartedAt ? Math.max(0, timestamp - this.connectStartedAt) : 0
      },
      "info",
      "proactive"
    );
  }

  private emitProactivityAutonomousStartCount(timestamp: number): void {
    this.emitLatencyDiagnostic(
      "proactivity_autonomous_start_count",
      {
        timestamp,
        sessionId: this.sessionId,
        count: this.responseStartTypeCounts.autonomous_proactive,
        windowMs: this.connectStartedAt ? Math.max(0, timestamp - this.connectStartedAt) : 0
      },
      "info",
      "proactive"
    );
  }

  private emitState(status: SessionStatePayload["status"], lastError?: string): void {
    this.emit({
      type: "session-state",
      payload: {
        status,
        sessionId: this.sessionId,
        reconnectCount: this.reconnectManager.reconnectCount,
        resumable: this.resumable,
        connectConfigLocked: this.connectConfigLocked,
        waitingForInput: this.waitingForInput,
        userSpeaking: this.userSpeaking,
        modelSpeaking: this.modelSpeaking,
        lastError,
        effectiveConfig: this.effectiveConfig?.snapshot
      }
    });
  }

  private emit(event: WorkerEvent): void {
    this.callbacks.emit(event);
  }
}

function isPermanentFailure(reason: string): boolean {
  return /quota|resource.exhausted|invalid.argument|permission.denied|api.key|not.found|HTTP (400|401|403|404|429)/i.test(reason);
}

function toStartSensitivity(value: number): StartSensitivity {
  return value >= 0.5
    ? StartSensitivity.START_SENSITIVITY_HIGH
    : StartSensitivity.START_SENSITIVITY_LOW;
}

function extractModelTextChunk(
  serverContent: LiveServerMessage["serverContent"] | undefined
): string {
  if (!serverContent) {
    return "";
  }
  const outputText = serverContent.outputTranscription?.text?.trim() ?? "";
  if (outputText) {
    return outputText;
  }
  return (
    serverContent.modelTurn?.parts
      ?.filter((part) => !part.thought)
      .map((part) => part.text?.trim() ?? "")
      .filter(Boolean)
      .join(" ")
      .trim() ?? ""
  );
}

function extractModelThoughtChunk(
  serverContent: LiveServerMessage["serverContent"] | undefined
): string {
  if (!serverContent) {
    return "";
  }
  return (
    serverContent.modelTurn?.parts
      ?.filter((part) => Boolean(part.thought))
      .map((part) => part.text?.trim() ?? "")
      .filter(Boolean)
      .join(" ")
      .trim() ?? ""
  );
}

function mergeTranscriptChunk(previous: string, next: string): string {
  const previousTrimmed = previous.trim();
  const nextTrimmed = next.trim();
  if (!previousTrimmed) {
    return nextTrimmed;
  }
  if (!nextTrimmed) {
    return previousTrimmed;
  }
  if (nextTrimmed.startsWith(previousTrimmed)) {
    return nextTrimmed;
  }
  if (previousTrimmed.startsWith(nextTrimmed)) {
    return previousTrimmed;
  }
  const overlapLength = findOverlapLength(previousTrimmed, nextTrimmed);
  if (overlapLength > 0) {
    return previousTrimmed + nextTrimmed.slice(overlapLength);
  }
  const needsSpace = !/[\s([{"'-]$/u.test(previousTrimmed) &&
    !/^[\s.,!?;:)\]}%"']/u.test(nextTrimmed);
  return `${previousTrimmed}${needsSpace ? " " : ""}${nextTrimmed}`;
}

function findOverlapLength(previous: string, next: string): number {
  const maxLength = Math.min(previous.length, next.length);
  for (let length = maxLength; length > 0; length -= 1) {
    if (previous.slice(-length) === next.slice(0, length)) {
      return length;
    }
  }
  return 0;
}

function toLatency(start?: number, end?: number): number | null {
  if (start === undefined || end === undefined) {
    return null;
  }
  return Math.max(0, end - start);
}

function estimateTokenCount(text: string): number {
  if (!text.trim()) {
    return 0;
  }
  return Math.max(1, Math.round(text.trim().split(/\s+/).length * 1.25));
}

function toEndSensitivity(value: number): EndSensitivity {
  return value >= 0.5
    ? EndSensitivity.END_SENSITIVITY_HIGH
    : EndSensitivity.END_SENSITIVITY_LOW;
}

function toMediaResolution(
  value: EffectiveRuntimeConfig["snapshot"]["mediaResolution"]
): MediaResolution {
  switch (value) {
    case "low":
      return MediaResolution.MEDIA_RESOLUTION_LOW;
    case "high":
      return MediaResolution.MEDIA_RESOLUTION_HIGH;
    case "medium":
    default:
      return MediaResolution.MEDIA_RESOLUTION_MEDIUM;
  }
}

function toTurnCoverage(
  value: EffectiveRuntimeConfig["snapshot"]["turnCoveragePolicy"]
): TurnCoverage {
  switch (value) {
    case "all_video":
      return TurnCoverage.TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO;
    case "turn_includes_only_activity":
    default:
      return TurnCoverage.TURN_INCLUDES_ONLY_ACTIVITY;
  }
}

function toThinkingLevel(
  value: EffectiveRuntimeConfig["snapshot"]["thinkingLevel"]
): ThinkingLevel | undefined {
  switch (value) {
    case "minimal":
      return ThinkingLevel.MINIMAL;
    case "low":
      return ThinkingLevel.LOW;
    case "medium":
      return ThinkingLevel.MEDIUM;
    case "high":
      return ThinkingLevel.HIGH;
    default:
      return undefined;
  }
}

function isMediaPortMessage(value: unknown): value is MediaPortMessage {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  if (candidate.type === "audio-chunk") {
    return (
      candidate.mimeType === "audio/pcm;rate=16000" &&
      candidate.source === "microphone" &&
      candidate.buffer instanceof ArrayBuffer &&
      typeof candidate.sequence === "number" &&
      typeof candidate.timestamp === "number"
    );
  }

  if (candidate.type === "visual-frame") {
    return (
      candidate.mimeType === "image/jpeg" &&
      (candidate.stream === "screen" || candidate.stream === "camera") &&
      candidate.buffer instanceof ArrayBuffer &&
      typeof candidate.sequence === "number" &&
      typeof candidate.timestamp === "number" &&
      typeof candidate.width === "number" &&
      typeof candidate.height === "number"
    );
  }

  return false;
}
