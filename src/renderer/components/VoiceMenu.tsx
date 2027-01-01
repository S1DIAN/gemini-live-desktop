import { useEffect, useState } from "react";
import { LIVE_PREBUILT_VOICE_NAMES } from "@shared/constants/liveSpeech";
import { useI18n } from "@renderer/i18n/useI18n";
import { VoicePreviewButton } from "./VoicePreviewButton";

const bundled: readonly string[] = LIVE_PREBUILT_VOICE_NAMES;
const bundledIds = new Set(bundled.map(name => name.toLowerCase()));
const pageSize = 50;

export function VoiceMenu({ selected, extended, disabled, onSelect, onError }: {
  selected: string;
  extended: boolean;
  disabled: boolean;
  onSelect: (name: string) => void;
  onError: (error: unknown) => void;
}) {
  const { locale } = useI18n();
  const [extra, setExtra] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => {
    if (extended) {
      void import("@shared/constants/liveVoices.json").then(({ default: ids }) => {
        setExtra(ids.filter(id => !bundledIds.has(id.toLowerCase())));
      }).catch(onError);
    }
  }, [extended]);

  const names = [...bundled, ...extra];
  if (!names.includes(selected)) names.unshift(selected);
  const results = names.filter(name => name.toLowerCase().includes(query.toLowerCase().trim()));
  const label = locale === "ru" ? "Поиск голоса" : "Find voice";
  return (
    <div className="voice-picker-menu">
      {extended && (
        <input type="search" aria-label={label} placeholder={`${label} · ${names.length}`}
          value={query} onChange={event => {
            setQuery(event.target.value);
            setLimit(pageSize);
          }}
        />
      )}
      {results.slice(0, limit).map(name => (
        <div key={name} className="voice-picker-item">
          {bundled.includes(name) && (
            <VoicePreviewButton voiceName={name} disabled={disabled} compact onError={onError} />
          )}
          <button type="button" disabled={disabled}
            className={name === selected ? "voice-picker-option active" : "voice-picker-option"}
            onClick={() => onSelect(name)}>
            {name}
          </button>
        </div>
      ))}
      {limit < results.length && (
        <button type="button" className="voice-picker-option" onClick={() => setLimit(limit + pageSize)}>
          {locale === "ru" ? "Ещё" : "More"} ({results.length - limit})
        </button>
      )}
    </div>
  );
}
