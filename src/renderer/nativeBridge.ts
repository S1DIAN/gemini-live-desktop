import { invoke } from "@tauri-apps/api/core";
import { mapSettingsToWorkerRequest } from "@shared/mapSettings";
import { normalizeSettingsRecord } from "@shared/schema/settingsSchema";
import type { ApiKeyState, WindowApi } from "@shared/types/ipc";
import type { EffectiveRuntimeConfig, WorkerEvent } from "@shared/types/live";
import type { DiagnosticsEvent } from "@shared/types/diagnostics";
import { normalizeConnectRequest } from "../worker/live/capabilityNormalizer";
import { encodeMedia } from "../worker/live/mediaCodec";
import type { LiveSessionManager } from "../worker/live/liveSessionManager";

const previews = import.meta.glob<string>("../../assets/voice-previews/*/*.wav", {
  eager: true, query: "?url", import: "default"
});

function mediaBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

export function nativeBridge(): WindowApi {
  const listeners = new Set<(event: WorkerEvent) => void>();
  const diagnostics: DiagnosticsEvent[] = [];
  let config: EffectiveRuntimeConfig | null = null;
  let manager: LiveSessionManager | undefined;
  let connecting = false;
  let generation = 0;

  function record(event: DiagnosticsEvent) {
    diagnostics.unshift(event);
    if (diagnostics.length > 400) diagnostics.pop();
  }

  function emit(event: WorkerEvent) {
    if (event.type === "diagnostics") record(event.payload);
    if (event.type === "effective-config") config = event.payload;
    for (const listener of listeners) listener(event);
  }

  const settings: WindowApi["settings"] = {
    loadSettings: async () => normalizeSettingsRecord(await invoke("load_settings")),
    async saveSettings(value) {
      const normalized = normalizeSettingsRecord(value);
      await invoke("save_settings", { settings: normalized });
      return normalized;
    },
    getApiKeyState: () => invoke<ApiKeyState>("key_state"),
    saveApiKey: ({ apiKey }) => invoke<ApiKeyState>("save_key", { key: apiKey }),
    async clearApiKey() {
      await invoke("clear_key");
      return { hasKey: false, maskedLabel: "" };
    }
  };

  return {
    settings,
    live: {
      async connect(payload) {
        if (connecting) return { ok: false, reason: "Already connecting" };
        connecting = true;
        const attempt = ++generation;
        try {
          const [{ LiveSessionManager }, saved] = await Promise.all([
            import("../worker/live/liveSessionManager"), settings.loadSettings()
          ]);
          if (generation !== attempt) return { ok: false, reason: "Connection canceled" };
          const request = mapSettingsToWorkerRequest(saved, "", payload?.useMock, payload?.speechLanguageCode);
          const result = normalizeConnectRequest(request, true);
          if (!result.effectiveConfig) return { ok: false, reason: result.reason };
          manager ??= new LiveSessionManager({
            emit,
            credentials: {
              liveToken: version => invoke("live_token", { version }),
              duplex: config => invoke("duplex", { config })
            }
          });
          await manager.connect(request, result.effectiveConfig);
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) };
        } finally {
          connecting = false;
        }
      },
      async disconnect(mode) {
        generation++;
        await manager?.disconnect(mode);
      },
      async previewVoice({ voiceName, speechLanguageCode = "en" }) {
        const url = previews[`../../assets/voice-previews/${speechLanguageCode}/${voiceName}.wav`];
        if (!url) throw new Error("Voice sample unavailable");
        const response = await fetch(url);
        if (!response.ok) throw new Error("Cannot load voice sample");
        return { voiceName, model: "bundled-voice-preview", mimeType: "audio/wav", audioBase64: encodeMedia(await response.arrayBuffer()) };
      },
      probeNetworkLatency: () => invoke<number | null>("probe_latency"),
      async updateContext(payload) { manager?.updateContext(payload); },
      async sendTextMessage(text, hidden = false, source = "manual_user_text") {
        manager?.sendText({ text, hidden, source });
      },
      async requestMediaTransport() {
        // Capture and the SDK share the same WebView, so there are no IPC ports.
      },
      async sendAudioChunk(bytes, sequence, timestamp, turnId, frameIndex, volumeLevel) {
        manager?.handleMediaMessage({
          type: "audio-chunk", buffer: mediaBuffer(bytes), sequence, timestamp, turnId, frameIndex, volumeLevel,
          mimeType: "audio/pcm;rate=16000", source: "microphone"
        });
      },
      async sendVoiceTurnEvent(event) { manager?.handleVoiceTurnEvent(event); },
      async sendVisualFrame(bytes, sequence, timestamp, width, height, stream) {
        manager?.handleMediaMessage({
          type: "visual-frame", buffer: mediaBuffer(bytes), sequence, timestamp, width, height, stream,
          mimeType: "image/jpeg"
        });
      },
      onWorkerEvent(callback) {
        listeners.add(callback);
        return () => listeners.delete(callback);
      }
    },
    media: {
      async listDisplaySources() {
        return [{ id: "system", name: "Windows", kind: "screen", thumbnailDataUrl: "" }];
      },
      async armDisplayCapture(sourceId) {
        if (sourceId !== "system") throw new Error("Choose a screen in the system picker");
      }
    },
    diagnostics: {
      async appendClientEvent(event) { record(event); },
      async getRecentDiagnostics() { return [...diagnostics]; },
      async getEffectiveConfig() { return config; },
      async exportLogs() {
        const link = document.createElement("a");
        link.download = `gemini-live-${Date.now()}.json`;
        link.href = URL.createObjectURL(new Blob([JSON.stringify({ config, diagnostics }, null, 2)], { type: "application/json" }));
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        return link.download;
      }
    }
  };
}
