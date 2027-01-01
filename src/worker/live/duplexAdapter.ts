import { GoogleGenAI, type InteractionWebSocketConnection } from "@google/genai";
import type { AudioChunkMessage, VisualFrameMessage, WorkerEvent, EffectiveRuntimeConfig, WorkerConnectRequest } from "../../shared/types/live";
import type { TranscriptEntry } from "../../shared/types/transcript";
import { buildBootstrap } from "./bootstrapBuilder";
import { encodeMedia, decodeMedia } from "./mediaCodec";
import { GEMINI_DUPLEX_1 } from "../../shared/types/liveModelProfile";

export interface NativeCredentials {
  liveToken(version: "v1alpha" | "v1beta"): Promise<string>;
  duplex(config: ReturnType<typeof duplexConfig>): Promise<{ id: string; token: string }>;
}

export function duplexConfig(request: WorkerConnectRequest, effective: EffectiveRuntimeConfig) {
  const s = effective.snapshot;
  const level = s.thinkingLevel;
  return {
    model: GEMINI_DUPLEX_1,
    store: false,
    system_instruction: buildBootstrap(request, effective).systemInstruction,
    tools: s.googleSearch ? [{ type: "google_search" as const }] : undefined,
    generation_config: {
      thinking_level: level === "high" || level === "low" ? level : "medium" as const,
      speech_config: [{ voice: s.voiceName, language: s.speechLanguageCode === "ru" ? "ru-RU" : "en-US" }],
      audio_config: { input_stream: "audio/pcm;rate=16000" }
    }
  };
}

type ServerEvent = Awaited<ReturnType<InteractionWebSocketConnection["receive"]> extends AsyncGenerator<infer E> ? E : never>;

export class DuplexCaptions {
  private readonly streams = new Map<string, TranscriptEntry>();

  accept(event: ServerEvent): TranscriptEntry | undefined {
    if (!("transcript_id" in event) || !event.transcript_id) return;
    const id = event.transcript_id;
    if (event.event_type === "output.transcript.start") {
      if (event.source === "user" || event.source === "model") {
        this.streams.set(id, {
          id: crypto.randomUUID(), speaker: event.source === "user" ? "user" : "model", text: "", status: "partial", createdAt: Date.now()
        });
      }
      return;
    }
    const entry = this.streams.get(id);
    if (!entry) return;
    if (event.event_type === "output.transcript.delta") {
      if (event.transcription_type === "interim" || !event.text) return;
      entry.text += event.text;
      return { ...entry };
    }
    if (event.event_type === "output.transcript.stop") {
      this.streams.delete(id);
      if (entry.text.trim()) return { ...entry, status: "final" };
    }
  }
}

const silence = encodeMedia(new ArrayBuffer(3200));

export class DuplexAdapter {
  private session?: InteractionWebSocketConnection;
  private timer?: ReturnType<typeof setInterval>;
  private lastAudio = 0;
  private lastFrame = -Infinity;
  private stopped = false;
  private captions = new DuplexCaptions();

  constructor(
    private readonly request: WorkerConnectRequest,
    private readonly effective: EffectiveRuntimeConfig,
    private readonly emit: (event: WorkerEvent) => void,
    private readonly opened: () => void,
    private readonly speaking: (source: TranscriptEntry["speaker"], active: boolean) => void,
    private readonly failed: (reason: string) => void,
    private readonly credentials?: NativeCredentials
  ) {}

  async connect(): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.open(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Duplex connect timed out")), 30000);
        })
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async open(): Promise<void> {
    const config = duplexConfig(this.request, this.effective);
    let id: string;
    let apiKey = this.request.apiKey;
    if (this.credentials) {
      const result = await this.credentials.duplex(config);
      id = result.id;
      apiKey = result.token;
    } else {
      const ai = new GoogleGenAI({ apiKey, apiVersion: "v1beta" });
      const interaction = await ai.interactions.create({ ...config, api_version: "v1beta" });
      id = interaction.id;
    }
    if (this.stopped) throw new Error("Connection canceled");
    const ai = new GoogleGenAI({ apiKey, apiVersion: "v1beta" });
    const session = await ai.interactions.connect(id, { transport: "websocket", api_version: "v1beta" });
    if (this.stopped) {
      session.detach();
      throw new Error("Connection canceled");
    }
    this.session = session;
    const events = session.receive();
    const first = await events.next();
    if (first.value?.event_type !== "interaction.connected") {
      throw new Error(first.value?.error?.message ?? "Duplex connection rejected");
    }
    if (this.stopped) throw new Error("Connection canceled");
    this.opened();
    this.timer = setInterval(() => {
      // Duplex needs a running PCM clock even with a muted or absent microphone.
      if (performance.now() - this.lastAudio >= 95) this.sendAudioData(silence);
    }, 100);
    void this.receive(events).catch(error => this.fail(error));
  }

  private async receive(events: ReturnType<InteractionWebSocketConnection["receive"]>) {
    for await (const event of events) {
      if (this.stopped) return;
      if (event.event_type === "error") throw new Error(event.error?.message ?? "Duplex error");
      if (event.event_type === "output.audio.append" && event.data) {
        this.emit({ type: "audio-output", payload: {
          data: decodeMedia(event.data), mimeType: "audio/pcm;rate=24000"
        } });
      } else {
        const row = this.captions.accept(event);
        if (row) this.speaking(row.speaker, row.status === "partial");
        const s = this.effective.snapshot;
        if (row && (row.speaker === "model" ? s.outputTranscriptionEnabled : s.inputTranscriptionEnabled)) {
          this.emit({ type: "transcript", payload: row });
        }
      }
    }
    if (!this.stopped) this.fail(new Error("Duplex session ended"));
  }

  private fail(error: unknown) {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.session?.detach();
    this.session = undefined;
    this.failed(error instanceof Error ? error.message : "Duplex connection lost");
  }

  async disconnect() {
    this.stopped = true;
    clearInterval(this.timer);
    const session = this.session;
    this.session = undefined;
    if (session) {
      try {
        await session.complete();
      } finally {
        session.detach();
      }
    }
  }

  private sendAudioData(data: string) {
    this.lastAudio = performance.now();
    void this.session?.send({ event_type: "input.audio.append", data }).catch(error => this.fail(error));
  }

  sendAudio(message: AudioChunkMessage) {
    if (!this.stopped) this.sendAudioData(encodeMedia(message.buffer));
  }

  sendFrame(message: VisualFrameMessage) {
    const now = performance.now();
    if (this.stopped || now - this.lastFrame < 950) return;
    this.lastFrame = now;
    void this.session?.send({
      event_type: "input.video.append", data: encodeMedia(message.buffer), mime_type: "image/jpeg"
    }).catch(error => this.fail(error));
  }

  sendText() { return null; }
  signalAudioStreamEnd() {}
}
