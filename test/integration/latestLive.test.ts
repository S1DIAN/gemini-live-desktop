import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mapSettingsToWorkerRequest } from "../../src/shared/mapSettings";
import { normalizeSettingsRecord } from "../../src/shared/schema/settingsSchema";
import { sessionStateSchema } from "../../src/shared/schema/liveEventSchema";
import { GEMINI_LIVE_1, GEMINI_DUPLEX_1, GEMINI_3_8_EXTENDED, GEMINI_3_8_LIVE, LIVE_MODELS } from "../../src/shared/types/liveModelProfile";
import { normalizeConnectRequest } from "../../src/worker/live/capabilityNormalizer";
import { LiveSessionManager } from "../../src/worker/live/liveSessionManager";
import { DuplexCaptions } from "../../src/worker/live/duplexAdapter";
import type { WorkerEvent } from "../../src/shared/types/live";

const sdk = vi.hoisted(() => ({
  connect: vi.fn(), duplex: vi.fn(), send: vi.fn(), context: vi.fn(), close: vi.fn(), text: vi.fn()
}));
vi.mock("@google/genai", async importOriginal => ({
  ...await importOriginal<typeof import("@google/genai")>(),
  GoogleGenAI: class {
    live = { connect: sdk.connect };
    interactions = { connect: sdk.duplex };
  }
}));

function setup(model = GEMINI_LIVE_1, overrides = {}) {
  const saved = normalizeSettingsRecord({ api: { model, ...overrides } });
  const request = mapSettingsToWorkerRequest(saved, "", false, "ru");
  const events: WorkerEvent[] = [];
  const effective = () => normalizeConnectRequest(request, true).effectiveConfig!;
  const credentials = {
    liveToken: vi.fn(async () => "auth_tokens/test"),
    duplex: vi.fn(async () => ({ id: "test", token: "auth_tokens/duplex" }))
  };
  const manager = new LiveSessionManager({ credentials, emit: event => events.push(event) });
  return { request, effective, manager, credentials, events, connect: () => manager.connect(request, effective()) };
}

beforeEach(() => {
  vi.useFakeTimers();
  sdk.connect.mockResolvedValue({
    sendContextUpdate: sdk.context, sendRealtimeInput: sdk.send, sendClientContent: sdk.text, close: sdk.close
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("Live model compatibility", () => {
  it.each(LIVE_MODELS)("round-trips $label through settings and IPC", ({ value, preset }) => {
    const { effective } = setup(value);
    expect(effective().snapshot.modelPreset).toBe(preset);
    expect(sessionStateSchema.parse({
      status: "connected", reconnectCount: 0, resumable: false, connectConfigLocked: true,
      waitingForInput: false, userSpeaking: false, modelSpeaking: false, effectiveConfig: effective().snapshot
    }).effectiveConfig?.model).toBe(value);
  });

  it("defaults to Live 1 without a rejected budget or proactiveAudio flag", async () => {
    expect(normalizeSettingsRecord(undefined).api.model).toBe(GEMINI_LIVE_1);
    const app = setup();
    await app.connect();
    const { config } = sdk.connect.mock.calls[0]![0];
    expect(config.thinkingConfig).toBeUndefined();
    expect(config.proactivity).toBeUndefined();
    expect(config.tools).toBeUndefined();
    expect(config.speechConfig.languageCode).toBe("ru-RU");
    expect(config.realtimeInputConfig.turnCoverage).toBe("TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO");
    await app.manager.disconnect("terminate");
  });

  it("enables native vision, search and background reasoning only when selected", async () => {
    const app = setup(GEMINI_LIVE_1, {
      proactiveMode: "pure", googleSearch: true, thinkingMode: "auto", thinkingLevel: "high",
      thinkingIncludeThoughts: true, enableAffectiveDialog: true
    });
    await app.connect();
    const { config, callbacks } = sdk.connect.mock.calls[0]![0];
    expect(config.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
    expect(config.enableAffectiveDialog).toBeUndefined();
    expect(config.proactivity).toEqual({ proactiveVideo: true });
    expect(config.tools).toEqual([{ googleSearch: {} }]);
    callbacks.onmessage({ serverContent: {
      interactionStatus: "IN_PROGRESS", turnComplete: true, outputTranscription: { text: "Проверяю." },
      modelTurn: { parts: [{ inlineData: { data: "AQI=" } }, { inlineData: { data: "AwQ=" } }] }
    } });
    expect(app.events.filter(e => e.type === "audio-output")).toHaveLength(2);
    expect(app.events.some(e => e.type === "transcript")).toBe(false);
    callbacks.onmessage({ serverContent: { interactionStatus: "IDLE", outputTranscription: { text: "Готово." } } });
    expect(app.events.find(e => e.type === "transcript")?.payload.text).toBe("Проверяю. Готово.");
    await app.manager.disconnect("terminate");
  });

  it("changes instructions and search without a new socket or repeated preamble", async () => {
    const app = setup();
    await app.connect();
    app.manager.updateContext({ systemPrompt: "Use short sentences." });
    app.manager.updateContext({ systemPrompt: "Use short sentences." });
    app.manager.updateContext({ googleSearch: true });
    app.manager.updateContext({ googleSearch: false });
    expect(sdk.connect).toHaveBeenCalledTimes(1);
    expect(sdk.context).toHaveBeenCalledTimes(3);
    expect(sdk.context.mock.calls[0]![0].systemInstruction).toContain("Use short sentences.");
    expect(sdk.context.mock.calls[1]![0].tools).toEqual({ tools: [{ googleSearch: {} }] });
    expect(sdk.context.mock.calls[2]![0].tools).toEqual({ tools: [] });
    await app.manager.disconnect("terminate");
  });

  it("does not pass a thinking level to 3.8 or minimal to Extended", () => {
    for (const model of [GEMINI_3_8_LIVE, GEMINI_3_8_EXTENDED]) {
      const { snapshot } = setup(model, { thinkingMode: "auto", thinkingLevel: "minimal" }).effective();
      expect(snapshot.thinkingLevel).toBe("model_default");
      expect(snapshot.apiVersion).toBe("v1beta");
    }
  });

  it("orders local VAD and short audio pre-roll on the media stream", async () => {
    const app = setup();
    app.request.settings.manualVadMode = true;
    await app.connect();
    expect(sdk.connect.mock.calls[0]![0].config.realtimeInputConfig.automaticActivityDetection).toEqual({ disabled: true });
    for (const [sequence, turnId] of [undefined, "a", "a", undefined].entries()) {
      app.manager.handleMediaMessage({
        type: "audio-chunk", sequence, turnId, timestamp: sequence, source: "microphone",
        mimeType: "audio/pcm;rate=16000", buffer: new ArrayBuffer(1000)
      });
    }
    expect(sdk.send.mock.calls.map(([v]) => Object.keys(v)[0])).toEqual([
      "activityStart", "audio", "audio", "audio", "activityEnd"
    ]);
    await app.manager.disconnect("terminate");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses a fresh token on resume, does not log the resume handle and resets on disconnect", async () => {
    const app = setup();
    await app.connect();
    const first = sdk.connect.mock.calls[0]![0];
    first.callbacks.onmessage({ sessionResumptionUpdate: { resumable: true, newHandle: "private-handle" } });
    expect(JSON.stringify(app.events)).not.toContain("private-handle");
    await app.manager.disconnect("pause");
    await app.connect();
    expect(sdk.connect.mock.calls[1]![0].config.sessionResumption.handle).toBe("private-handle");
    expect(app.credentials.liveToken).toHaveBeenCalledTimes(2);
    first.callbacks.onclose({ code: 1000, reason: "" });
    expect(vi.getTimerCount()).toBe(0);
    await app.manager.disconnect("terminate");
    await app.connect();
    expect(sdk.connect.mock.calls[2]![0].config.sessionResumption.handle).toBeUndefined();
    await app.manager.disconnect("terminate");
  });

  it("leaves settings unlocked after a quota rejection and does not retry", async () => {
    const app = setup();
    sdk.connect.mockImplementationOnce(async ({ callbacks }) => {
      callbacks.onclose({ code: 1011, reason: "quota" });
      throw new Error("quota");
    });
    await expect(app.connect()).rejects.toThrow("quota");
    expect(app.events.at(-1)).toMatchObject({ type: "session-state", payload: { status: "error", connectConfigLocked: false } });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Duplex 1", () => {
  it("keeps overlapping captions separate and ignores interim hypotheses", () => {
    const streams = new DuplexCaptions();
    const delta = (id: string, text: string) => streams.accept({ event_type: "output.transcript.delta", transcript_id: id, text });
    streams.accept({ event_type: "output.transcript.start", source: "user", transcript_id: "a" });
    streams.accept({ event_type: "output.transcript.start", source: "model", transcript_id: "b" });
    streams.accept({ event_type: "output.transcript.delta", transcript_id: "a", transcription_type: "interim", text: "bad" });
    const a = delta("a", "не");
    expect(delta("b", "да")).toMatchObject({ speaker: "model", text: "да" });
    expect(delta("a", "т")).toMatchObject({ speaker: "user", text: "нет", id: a?.id });
    expect(streams.accept({ event_type: "output.transcript.stop", transcript_id: "a" })).toMatchObject({ status: "final", text: "нет" });
    expect(delta("a", "late")).toBeUndefined();
  });

  it("sends silence while muted, limits video and stops the clock on disconnect", async () => {
    const app = setup(GEMINI_DUPLEX_1, { googleSearch: true });
    const complete = vi.fn(), detach = vi.fn();
    let end!: () => void;
    const wait = new Promise<void>(resolve => { end = resolve; });
    sdk.duplex.mockResolvedValue({
      async *receive() { yield { event_type: "interaction.connected" }; await wait; },
      send: sdk.send.mockResolvedValue(undefined), complete, detach
    });
    await app.connect();
    expect(app.credentials.duplex).toHaveBeenCalledWith(expect.objectContaining({
      model: GEMINI_DUPLEX_1, store: false, tools: [{ type: "google_search" }],
      generation_config: expect.objectContaining({ thinking_level: "medium" })
    }));
    expect(sdk.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(sdk.send).toHaveBeenCalledTimes(2);
    expect(Buffer.from(sdk.send.mock.calls[0]![0].data, "base64")).toEqual(Buffer.alloc(3200));
    const frame = { type: "visual-frame", buffer: new ArrayBuffer(16), mimeType: "image/jpeg",
      sequence: 0, width: 320, height: 180, timestamp: 5, stream: "screen" };
    app.manager.handleMediaMessage(frame);
    app.manager.handleMediaMessage(frame);
    expect(sdk.send).toHaveBeenCalledTimes(3);
    await app.manager.disconnect("pause");
    end();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(app.events.at(-1)).toMatchObject({ payload: { connectConfigLocked: false } });
  });
});
