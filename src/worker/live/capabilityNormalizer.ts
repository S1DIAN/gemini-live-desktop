import type {
  CapabilityNormalizationDecision,
  EffectiveRuntimeConfig,
  EffectiveSessionSnapshot,
  WorkerConnectRequest
} from "../../shared/types/live";
import {
  resolveLiveModelProfile
} from "../../shared/types/liveModelProfile";
import { THINKING_BUDGET_OFF } from "../../shared/types/settings";

export interface NormalizedConnectResult {
  ok: boolean;
  reason?: string;
  effectiveConfig?: EffectiveRuntimeConfig;
}

export function normalizeConnectRequest(
  request: WorkerConnectRequest,
  usesNativeCredentials = false
): NormalizedConnectResult {
  const decisions: CapabilityNormalizationDecision[] = [];
  const requested = request.settings;

  if (!request.apiKey.trim() && !usesNativeCredentials && !request.useMock) {
    return {
      ok: false,
      reason: "API key is missing"
    };
  }

  if (!requested.model.trim()) {
    return {
      ok: false,
      reason: "Model is required"
    };
  }

  const profile = resolveLiveModelProfile(requested.model);
  let apiVersion =
    profile.apiVersionPolicy === "fixed"
      ? profile.recommendedApiVersion
      : requested.apiVersion;
  let proactiveMode = requested.proactiveMode;
  let affectiveDialogEnabled = requested.enableAffectiveDialog;
  let proactiveAudioEnabled = proactiveMode !== "off";
  let explicitSpeechLanguageCode: WorkerConnectRequest["settings"]["speechLanguageCode"] | undefined;

  if (profile.modern) {
    proactiveAudioEnabled = true;
    decisions.push({
      field: "proactivity.proactiveAudio",
      action: "kept",
      reason: "Native listening is always on. Assistant mode controls instructions and visual commentary."
    });
  } else if (!profile.supportsProactiveAudio) {
    decisions.push({
      field: "proactivity.proactiveAudio",
      action: "disabled",
      reason: "This model does not support proactive audio."
    });
    proactiveMode = "off";
    proactiveAudioEnabled = false;
  } else if (
    profile.apiVersionPolicy === "feature_gated" &&
    proactiveAudioEnabled &&
    apiVersion === "v1beta"
  ) {
    apiVersion = "v1alpha";
    decisions.push({
      field: "proactivity.proactiveAudio",
      action: "upgraded_api_version",
      reason: "proactiveAudio is alpha-only and requires v1alpha"
    });
  } else {
    decisions.push({
      field: "proactivity.proactiveAudio",
      action: proactiveAudioEnabled ? "kept" : "disabled",
      reason: proactiveAudioEnabled
        ? "proactivity enabled for autonomous start behavior"
        : "proactivity disabled by settings"
    });
  }

  if (!profile.supportsAffectiveDialog) {
    decisions.push({
      field: "enableAffectiveDialog",
      action: "disabled",
      reason: "This model does not support affective dialog."
    });
    affectiveDialogEnabled = false;
  } else if (
    profile.apiVersionPolicy === "feature_gated" &&
    affectiveDialogEnabled &&
    apiVersion === "v1beta"
  ) {
    apiVersion = "v1alpha";
    decisions.push({
      field: "enableAffectiveDialog",
      action: "upgraded_api_version",
      reason: "enableAffectiveDialog is treated as alpha-only"
    });
  } else {
    decisions.push({
      field: "enableAffectiveDialog",
      action: affectiveDialogEnabled ? "kept" : "disabled",
      reason: affectiveDialogEnabled
        ? "affective dialog allowed in effective config"
        : "affective dialog disabled by settings"
    });
  }

  if (profile.apiVersionPolicy === "fixed") {
    decisions.push({
      field: "apiVersion",
      action: apiVersion === requested.apiVersion ? "kept" : "disabled",
      reason: `model ${requested.model} uses fixed API version ${apiVersion}`
    });
  }

  if (profile.speechLanguagePolicy === "omit_explicit") {
    explicitSpeechLanguageCode = undefined;
  } else {
    explicitSpeechLanguageCode = shouldDisableExplicitSpeechLanguageCode(
      requested.model,
      requested.speechLanguageCode
    )
      ? undefined
      : requested.speechLanguageCode;
  }

  const automatic = profile.thinkingPolicy === "automatic";
  const thinkingMode = profile.requiresThinking || automatic ? "auto" : requested.thinkingMode;
  const thinkingLevel = thinkingMode === "off" || automatic ||
    (profile.requiresThinking && requested.thinkingLevel === "minimal")
    ? "model_default" : requested.thinkingLevel;
  const snapshot: EffectiveSessionSnapshot = {
    model: requested.model,
    modelPreset: profile.preset,
    apiVersion,
    voiceName: requested.voiceName,
    allowInterruption: profile.duplex || requested.allowInterruption,
    googleSearch: requested.googleSearch ?? false,
    speechLanguageCode: explicitSpeechLanguageCode,
    speechLanguagePolicy: profile.speechLanguagePolicy,
    proactiveMode,
    thinkingMode,
    thinkingBudget: profile.thinkingPolicy === "budget_primary" ? requested.thinkingBudget : THINKING_BUDGET_OFF,
    thinkingIncludeThoughts: profile.supportsThoughts && requested.thinkingIncludeThoughts,
    thinkingLevel,
    thinkingPolicy: profile.thinkingPolicy,
    textTransportPolicy: profile.textTransportPolicy,
    mediaResolution: requested.mediaResolution,
    turnCoveragePolicy: profile.turnCoveragePolicy,
    proactiveAudioEnabled,
    affectiveDialogEnabled,
    contextWindowCompressionEnabled: !profile.duplex,
    sessionResumptionEnabled: !profile.duplex,
    customActivityDetectionEnabled: !profile.duplex && !requested.manualVadMode && requested.vadEnabled,
    manualVadEnabled: !profile.duplex && requested.manualVadMode,
    vadSensitivity: requested.vadSensitivity,
    silenceDurationMs: requested.silenceDurationMs,
    prefixPaddingMs: requested.prefixPaddingMs,
    inputTranscriptionEnabled: requested.inputTranscriptionEnabled,
    outputTranscriptionEnabled: requested.outputTranscriptionEnabled,
    allowCommentaryDuringSilenceOnly:
      requested.allowCommentaryDuringSilenceOnly,
    allowCommentaryWhileUserIdleOnly:
      requested.allowCommentaryWhileUserIdleOnly,
    verboseDiagnosticsEnabled: requested.enableVerboseLogging
  };

  const note = (field: string, enabled: boolean, reason: string) => {
    decisions.push({ field, action: enabled ? "kept" : "disabled", reason });
  };
  note("speechConfig.languageCode", !!explicitSpeechLanguageCode, explicitSpeechLanguageCode ?? "Language guided by instructions");
  note("thinkingConfig.thinkingBudget", profile.thinkingPolicy === "budget_primary", profile.thinkingPolicy);
  note("thinkingConfig.thinkingLevel", thinkingLevel !== "model_default", thinkingLevel);
  note("thinkingConfig.includeThoughts", snapshot.thinkingIncludeThoughts, "Thought summaries");
  note("textTransport", !profile.duplex, profile.textTransportPolicy);
  note("mediaResolution", !profile.duplex, snapshot.mediaResolution);
  note("realtimeInputConfig.turnCoverage", !profile.duplex, profile.turnCoveragePolicy);
  note("realtimeInputConfig.activityHandling", !profile.duplex, snapshot.allowInterruption ? "Barge-in" : "No interruption");
  note("realtimeInput.automaticActivityDetection", snapshot.customActivityDetectionEnabled,
    profile.duplex ? "Continuous input" : snapshot.manualVadEnabled ? "Explicit activityStart and activityEnd" : "Automatic server VAD");
  note("sessionResumption", snapshot.sessionResumptionEnabled, "Bidi session resumption");
  note("contextWindowCompression", snapshot.contextWindowCompressionEnabled, "Bidi sliding window");
  note("tools.googleSearch", !!snapshot.googleSearch, "Google Search grounding");
  note("proactivity.proactiveVideo", profile.proactiveVideo && proactiveMode === "pure", "Native visual commentary");

  return {
    ok: true,
    effectiveConfig: {
      snapshot,
      diagnostics: decisions
    }
  };
}

function shouldDisableExplicitSpeechLanguageCode(
  model: string,
  speechLanguageCode: WorkerConnectRequest["settings"]["speechLanguageCode"]
): boolean {
  return (
    model === "gemini-2.5-flash-native-audio-preview-12-2025" &&
    speechLanguageCode === "ru"
  );
}
