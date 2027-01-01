import {
  getAutoApiVersion,
  resolveThinkingBudget,
  type AppSettings
} from "./types/settings";
import type { WorkerConnectRequest } from "./types/live";

export function mapSettingsToWorkerRequest(
  settings: AppSettings,
  apiKey: string,
  useMock = false,
  speechLanguageCodeOverride?: "en" | "ru"
): WorkerConnectRequest {
  return {
    apiKey,
    useMock,
    settings: {
      model: settings.api.model,
      apiVersion: getAutoApiVersion(
        settings.api.model,
        settings.api.proactiveMode,
        settings.api.enableAffectiveDialog
      ),
      voiceName: settings.api.voiceName,
      googleSearch: settings.api.googleSearch,
      allowInterruption: settings.api.allowInterruption,
      speechLanguageCode:
        speechLanguageCodeOverride ?? settings.api.speechLanguageCode,
      proactiveMode: settings.api.proactiveMode,
      thinkingMode: settings.api.thinkingMode,
      thinkingBudget: resolveThinkingBudget(
        settings.api.thinkingMode,
        settings.api.thinkingBudget
      ),
      thinkingIncludeThoughts: settings.api.thinkingIncludeThoughts,
      thinkingLevel: settings.api.thinkingLevel,
      mediaResolution: settings.visual.mediaResolution,
      enableAffectiveDialog: settings.api.enableAffectiveDialog,
      inputTranscriptionEnabled: settings.api.inputTranscriptionEnabled,
      outputTranscriptionEnabled: settings.api.outputTranscriptionEnabled,
      systemPrompt: settings.behavior.systemPrompt,
      proactiveCommentaryPolicy: settings.behavior.proactiveCommentaryPolicy,
      commentLengthPreset: settings.behavior.commentLengthPreset,
      maxAutonomousCommentFrequencyMs:
        settings.behavior.maxAutonomousCommentFrequencyMs,
      vadEnabled: settings.audio.detection.enabled,
      vadSensitivity: settings.audio.detection.sensitivity,
      silenceDurationMs: settings.audio.detection.silenceDurationMs,
      prefixPaddingMs: settings.audio.detection.prefixPaddingMs,
      manualVadMode: settings.audio.detection.manualMode,
      allowCommentaryDuringSilenceOnly:
        settings.behavior.allowCommentaryDuringSilenceOnly,
      allowCommentaryWhileUserIdleOnly:
        settings.behavior.allowCommentaryWhileUserIdleOnly,
      enableVerboseLogging: settings.diagnostics.enableVerboseLogging
    }
  };
}
