import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SessionStatus } from "@shared/types/live";
import { hasLiveSession } from "@renderer/state/sessionStatus";
import { useI18n } from "@renderer/i18n/useI18n";
import {
  CameraIcon,
  MicIcon,
  ScreenIcon,
  SettingsIcon
} from "@renderer/components/ui/Icons";
import { ScreenPreview } from "@renderer/components/ScreenPreview";
import { CameraPreview } from "@renderer/components/CameraPreview";
import { useSettingsStore } from "@renderer/state/settingsStore";
import { VoiceMenu } from "@renderer/components/VoiceMenu";
import { HelpTooltip } from "@renderer/components/ui/HelpTooltip";
import {
  THINKING_BUDGET_AUTO,
  THINKING_BUDGET_MAX,
  THINKING_BUDGET_MIN,
  THINKING_BUDGET_OFF
} from "@shared/types/settings";
import {
  LIVE_MODELS,
  resolveLiveModelProfile
} from "@shared/types/liveModelProfile";
import { Switch } from "@renderer/components/ui/Switch";

interface SourceOption {
  id: string;
  label: string;
}

interface SessionControlsProps {
  status: SessionStatus;
  connectConfigLocked: boolean;
  lastError: string;
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenEnabled: boolean;
  mediaControlsEnabled: boolean;
  previewEnabled: boolean;
  cameraSources: SourceOption[];
  screenSources: SourceOption[];
  screenPreviewRef: RefObject<HTMLVideoElement | null>;
  cameraPreviewRef: RefObject<HTMLVideoElement | null>;
  onConnect: () => Promise<void>;
  onPause: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  onToggleMic: () => Promise<void>;
  onStopCamera: () => Promise<void>;
  onStopScreen: () => Promise<void>;
  onStartCameraWithSource: (sourceId: string) => Promise<void>;
  onStartScreenWithSource: (sourceId: string) => Promise<void>;
  onError: (error: unknown) => void;
}

export function SessionControls(props: SessionControlsProps) {
  const { copy, locale } = useI18n();
  const { settings, update } = useSettingsStore();
  const settingsHelp = copy.settings.help;
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<
    "connect" | "pause" | "disconnect" | "mic" | "camera" | "screen" | null
  >(null);
  const [openPicker, setOpenPicker] = useState<"camera" | "screen" | null>(null);
  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const [settingsPanelOpen, setSettingsPanelOpen] = useState(false);
  const settingsPanelRef = useRef<HTMLDivElement | null>(null);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const voicePickerRef = useRef<HTMLDivElement | null>(null);
  const sessionActive = hasLiveSession(props.status);
  const pausedWithRetainedConfig =
    props.status === "disconnected" && props.connectConfigLocked;
  const connectSetupLocked = sessionActive || pausedWithRetainedConfig;
  const modelProfile = useMemo(
    () => resolveLiveModelProfile(settings.api.model),
    [settings.api.model]
  );
  const thinkingBudgetSupported = modelProfile.thinkingPolicy === "budget_primary";
  const thinkingEnabled = settings.api.thinkingMode !== "off";
  const displayedThinkingLevel = thinkingEnabled
    ? settings.api.thinkingLevel
    : "model_default";
  const customThinkingBudget =
    thinkingBudgetSupported && settings.api.thinkingMode === "custom";
  const thinkingLevelLocked = connectSetupLocked || !thinkingEnabled || modelProfile.thinkingPolicy === "automatic";
  const thinkingBudgetLocked =
    connectSetupLocked || !thinkingEnabled || !thinkingBudgetSupported;
  const thinkingBudgetRangeLocked =
    connectSetupLocked || !customThinkingBudget || !thinkingBudgetSupported;
  const proactiveModelUnsupported = !modelProfile.supportsProactiveAudio;
  const affectiveModelUnsupported = !modelProfile.supportsAffectiveDialog;
  const proactiveUnsupportedReason = proactiveModelUnsupported
    ? locale === "ru"
      ? `Для модели ${settings.api.model} проактивный режим недоступен.`
      : `Proactive mode is unavailable for model ${settings.api.model}.`
    : settingsHelp.fields.proactiveMode;
  const affectiveUnsupportedReason = affectiveModelUnsupported
    ? locale === "ru"
      ? `Для модели ${settings.api.model} аффективный диалог недоступен.`
      : `Affective dialog is unavailable for model ${settings.api.model}.`
    : settingsHelp.fields.affectiveDialog;
  const thinkingBudgetUnsupportedReason = modelProfile.thinkingPolicy === "automatic"
    ? locale === "ru" ? "Модель автоматически управляет размышлением." : "The model controls reasoning automatically."
    : !thinkingBudgetSupported
    ? locale === "ru"
      ? `Для модели ${settings.api.model} бюджет размышления отключен: используйте "Уровень размышления".`
      : `Thinking budget is disabled for model ${settings.api.model}. Use Thinking Level instead.`
    : settingsHelp.fields.thinkingBudget;

  async function run(
    action: "connect" | "pause" | "disconnect" | "mic" | "camera" | "screen",
    task: () => Promise<void>
  ) {
    setBusy(true);
    setBusyAction(action);
    try {
      await task();
    } catch (error) {
      props.onError(error);
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  useEffect(() => {
    if (!settingsPanelOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (settingsPanelRef.current?.contains(target)) {
        return;
      }
      if (settingsButtonRef.current?.contains(target)) {
        return;
      }
      setSettingsPanelOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [settingsPanelOpen]);

  useEffect(() => {
    if (!voicePickerOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (voicePickerRef.current?.contains(target)) {
        return;
      }
      setVoicePickerOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [voicePickerOpen]);

  function updateThinkingMode(next: "off" | "auto" | "custom"): void {
    update((draft) => {
      const draftModelProfile = resolveLiveModelProfile(draft.api.model);
      const normalizedMode =
        draftModelProfile.thinkingPolicy === "level_primary" && next === "custom"
          ? "auto"
          : next;
      draft.api.thinkingMode = normalizedMode;
      if (normalizedMode === "off") {
        draft.api.thinkingBudget = THINKING_BUDGET_OFF;
      } else if (
        normalizedMode === "auto" ||
        draftModelProfile.thinkingPolicy === "level_primary"
      ) {
        draft.api.thinkingBudget = THINKING_BUDGET_AUTO;
      } else if (draft.api.thinkingBudget < THINKING_BUDGET_MIN) {
        draft.api.thinkingBudget = THINKING_BUDGET_MIN;
      }
      return draft;
    });
  }

  const connectLabel =
    busy && busyAction === "connect"
      ? copy.sessionControls.connecting
      : copy.sessionControls.connect;
  const pauseLabel =
    busy && busyAction === "pause"
      ? copy.sessionControls.pausing
      : copy.sessionControls.pause;
  const disconnectLabel =
    busy && busyAction === "disconnect"
      ? copy.sessionControls.disconnecting
      : copy.sessionControls.disconnect;

  return (
    <section className="session-dock">
      <div className="session-dock-status">
        <span className={`status-pill status-${props.status}`}>
          {copy.sessionControls.statuses[props.status]}
        </span>
      </div>

      <div className="session-dock-control-bar">
        <div className="session-dock-primary">
          {sessionActive ? (
            <>
              <button
                className={`dock-action-button ${busyAction === "pause" ? "button-pending" : "button-secondary"}`}
                disabled={busy || modelProfile.duplex}
                onClick={() => void run("pause", props.onPause)}
              >
                {pauseLabel}
              </button>
              <button
                className={`dock-action-button ${busyAction === "disconnect" ? "button-pending" : "button-primary"}`}
                disabled={busy}
                onClick={() => void run("disconnect", props.onDisconnect)}
              >
                {disconnectLabel}
              </button>
            </>
          ) : pausedWithRetainedConfig ? (
            <>
              <button
                className={`dock-action-button ${busyAction === "connect" ? "button-pending" : "button-primary"}`}
                disabled={busy}
                onClick={() => void run("connect", props.onConnect)}
              >
                {connectLabel}
              </button>
              <button
                className={`dock-action-button ${busyAction === "disconnect" ? "button-pending" : "button-secondary"}`}
                disabled={busy}
                onClick={() => void run("disconnect", props.onDisconnect)}
              >
                {disconnectLabel}
              </button>
            </>
          ) : (
            <button
              className={`dock-action-button dock-action-button-wide ${busyAction === "connect" ? "button-pending" : "button-primary"}`}
              disabled={busy}
              onClick={() => void run("connect", props.onConnect)}
            >
              {connectLabel}
            </button>
          )}
        </div>

        <div className="session-dock-actions">
          {props.previewEnabled ? (
            <div className="session-dock-floating-previews">
              <ScreenPreview
                ref={props.screenPreviewRef}
                compact
                active={props.screenEnabled}
              />
              <CameraPreview
                ref={props.cameraPreviewRef}
                compact
                active={props.cameraEnabled}
              />
            </div>
          ) : null}
          <button
            type="button"
            className={props.micEnabled ? "dock-icon-button active" : "dock-icon-button"}
            title={`Mic ${props.micEnabled ? copy.common.on : copy.common.off}`}
            disabled={busy || !props.mediaControlsEnabled}
            onClick={() => void run("mic", props.onToggleMic)}
          >
            <MicIcon size={15} />
          </button>

          <div className="dock-picker-wrap">
            <button
              type="button"
              className={props.cameraEnabled ? "dock-icon-button active" : "dock-icon-button"}
              title={`Camera ${props.cameraEnabled ? copy.common.on : copy.common.off}`}
              disabled={busy || !props.mediaControlsEnabled}
              onClick={() => {
                if (props.cameraEnabled) {
                  void run("camera", props.onStopCamera);
                  return;
                }
                if (!props.cameraSources.some(source => source.id)) {
                  void run("camera", () => props.onStartCameraWithSource(""));
                  return;
                }
                setOpenPicker((current) => (current === "camera" ? null : "camera"));
              }}
            >
              <CameraIcon size={15} />
            </button>
            {openPicker === "camera" ? (
              <div className="dock-picker">
                {props.cameraSources.map((source) => (
                  <button
                    key={source.id}
                    type="button"
                    className="dock-picker-item"
                    onClick={() => {
                      setOpenPicker(null);
                      void run("camera", () => props.onStartCameraWithSource(source.id));
                    }}
                  >
                    {source.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="dock-picker-wrap">
            <button
              type="button"
              className={props.screenEnabled ? "dock-icon-button active" : "dock-icon-button"}
              title={`Screen ${props.screenEnabled ? copy.common.on : copy.common.off}`}
              disabled={busy || !props.mediaControlsEnabled}
              onClick={() => {
                if (props.screenEnabled) {
                  void run("screen", props.onStopScreen);
                  return;
                }
                if (props.screenSources.length === 1 && props.screenSources[0]?.id === "system") {
                  void run("screen", () => props.onStartScreenWithSource("system"));
                  return;
                }
                setOpenPicker((current) => (current === "screen" ? null : "screen"));
              }}
            >
              <ScreenIcon size={15} />
            </button>
            {openPicker === "screen" ? (
              <div className="dock-picker">
                {props.screenSources.map((source) => (
                  <button
                    key={source.id}
                    type="button"
                    className="dock-picker-item"
                    onClick={() => {
                      setOpenPicker(null);
                      void run("screen", () => props.onStartScreenWithSource(source.id));
                    }}
                  >
                    {source.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="dock-picker-wrap dock-settings-wrap">
            <button
              ref={settingsButtonRef}
              type="button"
              className={settingsPanelOpen ? "dock-icon-button active" : "dock-icon-button"}
              title={copy.settings.title}
              onClick={() => {
                setOpenPicker(null);
                setSettingsPanelOpen((open) => !open);
              }}
            >
              <SettingsIcon size={15} />
            </button>
            <div
              ref={settingsPanelRef}
              className={`dock-ai-settings-panel ${settingsPanelOpen ? "open" : ""}`}
              role="dialog"
              aria-label={copy.settings.title}
              aria-hidden={!settingsPanelOpen}
            >
              <div
                className={`dock-ai-settings-section ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <div className="dock-label-with-help">
                  <label
                    className="dock-ai-settings-label"
                    htmlFor="dock-model-select"
                  >
                    {copy.settings.fields.model}
                  </label>
                  <HelpTooltip
                    content={settingsHelp.fields.model}
                    ariaLabel={settingsHelp.iconAriaLabel}
                  />
                </div>
                <select
                  id="dock-model-select"
                  disabled={connectSetupLocked}
                  value={settings.api.model}
                  onChange={(event) => {
                    setVoicePickerOpen(false);
                    update((draft) => {
                      draft.api.model = event.target.value;
                      return draft;
                    });
                  }}
                >
                  {LIVE_MODELS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <div
                className={`dock-ai-settings-section ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <div className="dock-label-with-help">
                  <label className="dock-ai-settings-label" htmlFor="dock-voice-select">
                    {copy.settings.fields.voice}
                  </label>
                  <HelpTooltip
                    content={settingsHelp.fields.voice}
                    ariaLabel={settingsHelp.iconAriaLabel}
                  />
                </div>
                <div className="voice-picker voice-picker-dock" ref={voicePickerRef}>
                  <button
                    id="dock-voice-select"
                    type="button"
                    className="voice-picker-trigger"
                    disabled={connectSetupLocked}
                    onClick={() => setVoicePickerOpen((state) => !state)}
                  >
                    <span className="voice-picker-trigger-label">
                      {settings.api.voiceName}
                    </span>
                    <span className="voice-picker-trigger-caret" aria-hidden="true">
                      v
                    </span>
                  </button>
                  {voicePickerOpen ? (
                    <VoiceMenu
                      selected={settings.api.voiceName}
                      extended={modelProfile.extendedVoices}
                      disabled={connectSetupLocked}
                      onError={props.onError}
                      onSelect={voiceName => {
                        setVoicePickerOpen(false);
                        update(draft => {
                          draft.api.voiceName = voiceName;
                          return draft;
                        });
                      }}
                    />
                  ) : null}
                </div>
              </div>

              <div
                className={`dock-ai-settings-section ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <div className="dock-label-with-help">
                  <label
                    className="dock-ai-settings-label"
                    htmlFor="dock-media-resolution-select"
                  >
                    {copy.settings.fields.mediaResolution}
                  </label>
                  <HelpTooltip
                    content={settingsHelp.fields.mediaResolution}
                    ariaLabel={settingsHelp.iconAriaLabel}
                  />
                </div>
                <select
                  id="dock-media-resolution-select"
                  value={settings.visual.mediaResolution}
                  disabled={connectSetupLocked}
                  onChange={(event) =>
                    update((draft) => {
                      draft.visual.mediaResolution = event.target.value as
                        | "low"
                        | "medium"
                        | "high";
                      return draft;
                    })
                  }
                >
                  <option value="low">{copy.settings.options.mediaResolution.low}</option>
                  <option value="medium">
                    {copy.settings.options.mediaResolution.medium}
                  </option>
                  <option value="high">{copy.settings.options.mediaResolution.high}</option>
                </select>
              </div>

              <div
                className={`dock-ai-settings-section ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <div className="dock-label-with-help">
                  <label
                    className="dock-ai-settings-label"
                    htmlFor="dock-assistant-mode-select"
                  >
                    {copy.callPage.assistantModeTitle}
                  </label>
                  <HelpTooltip
                content={proactiveUnsupportedReason}
                    ariaLabel={settingsHelp.iconAriaLabel}
                    variant={proactiveModelUnsupported ? "warning" : "help"}
                  />
                </div>
                <select
                  id="dock-assistant-mode-select"
                  disabled={connectSetupLocked || proactiveModelUnsupported}
                  value={settings.api.proactiveMode}
                  onChange={(event) =>
                    update((draft) => {
                      draft.api.proactiveMode = event.target.value as
                        | "off"
                        | "pure"
                        | "assisted";
                      return draft;
                    })
                  }
                >
                  <option value="off">{copy.settings.options.proactiveMode.off}</option>
                  <option value="pure">{copy.settings.options.proactiveMode.pure}</option>
                  <option value="assisted">
                    {copy.settings.options.proactiveMode.assisted}
                  </option>
                </select>
              </div>

              <div
                className={`dock-ai-settings-switch-row ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <span className="dock-label-with-help">
                  <span>{copy.settings.fields.allowInterruption}</span>
                  <HelpTooltip
                    content={settingsHelp.fields.allowInterruption}
                    ariaLabel={settingsHelp.iconAriaLabel}
                  />
                </span>
                <Switch
                  checked={modelProfile.duplex || settings.api.allowInterruption}
                  disabled={connectSetupLocked || modelProfile.duplex}
                  onChange={(next) =>
                    update((draft) => {
                      draft.api.allowInterruption = next;
                      return draft;
                    })
                  }
                />
              </div>

              <div
                className={`dock-ai-settings-switch-row ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <span className="dock-label-with-help">
                  <span>{copy.settings.fields.thinkingMode}</span>
                  <HelpTooltip
                    content={settingsHelp.fields.thinkingMode}
                    ariaLabel={settingsHelp.iconAriaLabel}
                  />
                </span>
                <Switch
                  checked={thinkingEnabled}
                  disabled={connectSetupLocked || modelProfile.requiresThinking || modelProfile.thinkingPolicy === "automatic"}
                  onChange={(next) => updateThinkingMode(next ? "auto" : "off")}
                />
              </div>

              <div
                className={`dock-ai-settings-section ${thinkingLevelLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <div className="dock-label-with-help">
                  <label
                    className="dock-ai-settings-label"
                    htmlFor="dock-thinking-level-select"
                  >
                    {copy.settings.fields.thinkingLevel}
                  </label>
                  <HelpTooltip
                    content={settingsHelp.fields.thinkingLevel}
                    ariaLabel={settingsHelp.iconAriaLabel}
                  />
                </div>
                <select
                  id="dock-thinking-level-select"
                  disabled={thinkingLevelLocked}
                  value={displayedThinkingLevel}
                  onChange={(event) =>
                    update((draft) => {
                      draft.api.thinkingLevel = event.target.value as
                        | "model_default"
                        | "minimal"
                        | "low"
                        | "medium"
                        | "high";
                      return draft;
                    })
                  }
                >
                  <option value="model_default">
                    {copy.settings.options.thinkingLevel.model_default}
                  </option>
                  <option value="minimal" disabled={modelProfile.requiresThinking}>
                    {copy.settings.options.thinkingLevel.minimal}
                  </option>
                  <option value="low">{copy.settings.options.thinkingLevel.low}</option>
                  <option value="medium">
                    {copy.settings.options.thinkingLevel.medium}
                  </option>
                  <option value="high">{copy.settings.options.thinkingLevel.high}</option>
                </select>
              </div>

              <div
                className={`dock-ai-settings-switch-row ${thinkingBudgetLocked ? "dock-ai-settings-item-locked" : ""} ${!thinkingBudgetSupported ? "dock-ai-settings-item-unavailable" : ""}`}
              >
                <span className="dock-label-with-help">
                  <span>{copy.settings.fields.thinkingBudget}</span>
                  <HelpTooltip
                content={thinkingBudgetUnsupportedReason}
                    ariaLabel={settingsHelp.iconAriaLabel}
                    variant={!thinkingBudgetSupported ? "warning" : "help"}
                  />
                </span>
                <Switch
                  checked={thinkingBudgetSupported && customThinkingBudget}
                  disabled={thinkingBudgetLocked}
                  onChange={(next) => updateThinkingMode(next ? "custom" : "auto")}
                />
              </div>

              <div
                className={`dock-ai-settings-range-row ${thinkingBudgetRangeLocked ? "dock-ai-settings-item-locked" : ""}`}
              >
                <input
                  type="range"
                  min={THINKING_BUDGET_MIN}
                  max={THINKING_BUDGET_MAX}
                  step={1}
                  disabled={thinkingBudgetRangeLocked}
                  value={
                    customThinkingBudget
                      ? settings.api.thinkingBudget
                      : THINKING_BUDGET_MIN
                  }
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    if (!Number.isFinite(parsed)) {
                      return;
                    }
                    const clamped = Math.max(
                      THINKING_BUDGET_MIN,
                      Math.min(THINKING_BUDGET_MAX, Math.round(parsed))
                    );
                    update((draft) => {
                      draft.api.thinkingBudget = clamped;
                      return draft;
                    });
                  }}
                />
                <span className="value-pill">
                  {!thinkingBudgetSupported
                    ? copy.settings.fields.thinkingLevel
                    : customThinkingBudget
                    ? settings.api.thinkingBudget
                    : settings.api.thinkingMode === "auto"
                      ? copy.settings.options.thinkingMode.auto
                      : copy.settings.options.thinkingMode.off}
                </span>
              </div>

              <div
                className={`dock-ai-settings-switch-row ${connectSetupLocked ? "dock-ai-settings-item-locked" : ""} ${affectiveModelUnsupported ? "dock-ai-settings-item-unavailable" : ""}`}
              >
                <span className="dock-label-with-help">
                  <span>{copy.settings.fields.affectiveDialog}</span>
                  <HelpTooltip
                content={affectiveUnsupportedReason}
                    ariaLabel={settingsHelp.iconAriaLabel}
                    variant={affectiveModelUnsupported ? "warning" : "help"}
                  />
                </span>
                <Switch
                  checked={settings.api.enableAffectiveDialog}
                  disabled={connectSetupLocked || affectiveModelUnsupported}
                  onChange={(next) =>
                    update((draft) => {
                      draft.api.enableAffectiveDialog = next;
                      return draft;
                    })
                  }
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
