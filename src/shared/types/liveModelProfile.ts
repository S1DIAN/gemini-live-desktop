export const GEMINI_LIVE_1 = "gemini-live-1";
export const GEMINI_DUPLEX_1 = "gemini-live-duplex-1";
export const GEMINI_4_LIVE = "gemini-4-live";
export const GEMINI_3_8_LIVE = "gemini-3.8-live";
export const GEMINI_3_8_EXTENDED = "gemini-3.8-live-extended-thinking";
export const GEMINI_3_1_FLASH_LIVE_PREVIEW_MODEL = "gemini-3.1-flash-live-preview";
export const GEMINI_2_5_FLASH_NATIVE_AUDIO_MODEL =
  "gemini-2.5-flash-native-audio-preview-12-2025";

export const LIVE_MODELS = [
  { value: GEMINI_LIVE_1, label: "Gemini Live 1", preset: "live_1" },
  { value: GEMINI_DUPLEX_1, label: "Gemini Live Duplex 1", preset: "duplex_1" },
  { value: GEMINI_4_LIVE, label: "Gemini 4 Live", preset: "gemini_4" },
  { value: GEMINI_3_8_LIVE, label: "Gemini 3.8 Live", preset: "gemini_3_8" },
  { value: GEMINI_3_8_EXTENDED, label: "Gemini 3.8 Live Extended Thinking", preset: "gemini_3_8_extended" },
  { value: GEMINI_3_1_FLASH_LIVE_PREVIEW_MODEL, label: "Gemini 3.1 Flash Live Preview", preset: "gemini_3_1" },
  { value: GEMINI_2_5_FLASH_NATIVE_AUDIO_MODEL, label: "Gemini 2.5 Flash Native Audio", preset: "gemini_2_5" }
] as const;

export type LiveModelPreset = (typeof LIVE_MODELS)[number]["preset"] | "custom";
export type LiveTextTransportPolicy = "legacy_mixed" | "realtime_only" | "audio_only";
export type LiveThinkingPolicy = "budget_primary" | "level_primary" | "automatic";
export type LiveSpeechLanguagePolicy = "explicit_supported" | "omit_explicit";
export type LiveTurnCoveragePolicy = "turn_includes_only_activity" | "all_video" | "continuous";
export type LiveApiVersionPolicy = "feature_gated" | "fixed";

export function resolveLiveModelPreset(model: string): LiveModelPreset {
  return LIVE_MODELS.find(option => option.value === model)?.preset ?? "custom";
}

export function resolveLiveModelProfile(model: string) {
  const preset = resolveLiveModelPreset(model);
  const legacy = preset === "gemini_2_5" || preset === "custom";
  const duplex = model === GEMINI_DUPLEX_1;
  const modern = !legacy && preset !== "gemini_3_1";
  const proactiveVideo = model === GEMINI_LIVE_1 || model === GEMINI_4_LIVE;
  return {
    preset, model, duplex, modern, proactiveVideo,
    contextUpdates: model === GEMINI_LIVE_1 || model === GEMINI_4_LIVE,
    extendedVoices: model === GEMINI_LIVE_1 || model === GEMINI_4_LIVE,
    supportsProactiveAudio: preset !== "gemini_3_1" && !duplex,
    supportsAffectiveDialog: legacy,
    supportsThoughts: model !== GEMINI_LIVE_1 && model !== GEMINI_3_8_LIVE && !duplex,
    requiresThinking: duplex || model === GEMINI_3_8_EXTENDED,
    textTransportPolicy: duplex ? "audio_only" : preset === "gemini_3_1" ? "realtime_only" : "legacy_mixed",
    thinkingPolicy: legacy ? "budget_primary" : model === GEMINI_3_8_LIVE ? "automatic" : "level_primary",
    speechLanguagePolicy: legacy || modern ? "explicit_supported" : "omit_explicit",
    turnCoveragePolicy: duplex ? "continuous" : modern ? "all_video" : "turn_includes_only_activity",
    apiVersionPolicy: legacy ? "feature_gated" : "fixed",
    recommendedApiVersion: "v1beta"
  } as const;
}

export type LiveModelProfile = ReturnType<typeof resolveLiveModelProfile>;
