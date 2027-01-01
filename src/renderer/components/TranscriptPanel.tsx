import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TranscriptEntry } from "@shared/types/transcript";
import { useI18n } from "@renderer/i18n/useI18n";

interface TranscriptPanelProps {
  entries: TranscriptEntry[];
  duplex?: boolean;
  composer?: ReactNode;
}

interface DisplayMessage {
  id: string;
  speaker: TranscriptEntry["speaker"];
  text: string;
  thoughtText: string | null;
}

export function TranscriptPanel({ entries, composer, duplex = false }: TranscriptPanelProps) {
  const { copy, locale } = useI18n();
  const displayMessages = useMemo(
    () => combineModelEntries(entries.filter(entry => entry.text.trim() &&
      (duplex || (entry.speaker === "model" && entry.status === "final")))),
    [entries, duplex]
  );

  const [expandedThoughts, setExpandedThoughts] = useState<Record<string, boolean>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyAutoScrollEnabled, setHistoryAutoScrollEnabled] = useState(true);
  const [enteringMessageId, setEnteringMessageId] = useState<string | null>(null);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [latestVisibleChars, setLatestVisibleChars] = useState(0);
  const historyThreadRef = useRef<HTMLDivElement>(null);

  const latestMessage = displayMessages.at(-1) ?? null;
  const previousMessage =
    displayMessages.length > 1 ? displayMessages[displayMessages.length - 2] : null;
  const latestText = latestMessage?.text ?? "";

  const labels = useMemo(
    () =>
      locale === "ru"
        ? {
            thinkingCollapsed: "Думает...",
            thinkingExpandHint: "Нажмите, чтобы раскрыть мысли",
            historyTitle: "История чата",
            closeHistory: "Закрыть",
            openHistory: "Открыть историю",
            waitingAnswer: "Ответ формируется..."
          }
        : {
            thinkingCollapsed: "Thinking...",
            thinkingExpandHint: "Click to expand thoughts",
            historyTitle: "Chat history",
            closeHistory: "Close",
            openHistory: "Open history",
            waitingAnswer: "Answer is being generated..."
          },
    [locale]
  );

  useEffect(() => {
    if (!historyOpen) {
      return;
    }
    const node = historyThreadRef.current;
    if (!node || !historyAutoScrollEnabled) {
      return;
    }
    node.scrollTop = node.scrollHeight;
  }, [displayMessages, historyAutoScrollEnabled, historyOpen]);

  useEffect(() => {
    if (!historyOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHistoryOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [historyOpen]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setPrefersReducedMotion(media.matches);
    update();
    media.addEventListener("change", update);
    return () => {
      media.removeEventListener("change", update);
    };
  }, []);

  useEffect(() => {
    if (!latestMessage) {
      setEnteringMessageId(null);
      return;
    }
    setEnteringMessageId(latestMessage.id);
    const timeout = window.setTimeout(() => {
      setEnteringMessageId((current) =>
        current === latestMessage.id ? null : current
      );
    }, 560);
    return () => window.clearTimeout(timeout);
  }, [latestMessage?.id]);

  useEffect(() => {
    if (!latestMessage) {
      setLatestVisibleChars(0);
      return;
    }

    const targetLength = latestText.length;
    if (targetLength === 0 || prefersReducedMotion || duplex) {
      setLatestVisibleChars(targetLength);
      return;
    }

    const charsPerSecond = 28;
    setLatestVisibleChars(0);
    const startedAt = performance.now();
    let frameId = 0;

    const step = (now: number) => {
      const elapsed = Math.max(0, now - startedAt);
      const nextChars = Math.min(
        targetLength,
        Math.ceil((elapsed / 1000) * charsPerSecond)
      );
      setLatestVisibleChars((current) =>
        current === nextChars ? current : nextChars
      );
      if (nextChars < targetLength) {
        frameId = window.requestAnimationFrame(step);
      }
    };

    frameId = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [latestMessage?.id, latestText, prefersReducedMotion, duplex]);

  const animatedLatestText = useMemo(() => {
    if (!latestMessage) {
      return "";
    }
    if (duplex || prefersReducedMotion || latestText.length === 0) {
      return latestText;
    }
    return latestText.slice(0, latestVisibleChars);
  }, [latestMessage, latestText, latestVisibleChars, prefersReducedMotion, duplex]);

  function openHistory(): void {
    setHistoryAutoScrollEnabled(true);
    setHistoryOpen(true);
  }

  function onHistoryScroll(): void {
    const node = historyThreadRef.current;
    if (!node) {
      return;
    }
    const distanceToBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    setHistoryAutoScrollEnabled(distanceToBottom < 28);
  }

  function toggleThought(messageId: string): void {
    setExpandedThoughts((state) => ({
      ...state,
      [messageId]: !state[messageId]
    }));
  }

  return (
    <section className="transcript-panel">
      <div className="transcript-panel-body">
        <div className="transcript-focus-area" aria-live="polite">
          {!latestMessage ? (
            <div className="transcript-empty">
              <div className="empty-state-copy">...</div>
            </div>
          ) : (
            <div className="transcript-focus-stack">
              {previousMessage ? (
                <button
                  type="button"
                  className="transcript-focus-card transcript-focus-card-previous"
                  onClick={openHistory}
                  aria-label={labels.openHistory}
                >
                  <span className="transcript-message-meta">
                    {copy.transcript.speaker[previousMessage.speaker]}
                  </span>
                  <div className="transcript-message-content">
                    {previousMessage.thoughtText ? (
                      <div className="transcript-inline-thinking">
                        <span className="transcript-inline-thinking-label">
                          {labels.thinkingCollapsed}
                        </span>
                      </div>
                    ) : null}
                    <p className="transcript-message-text">
                      {truncateText(previousMessage.text || labels.waitingAnswer, 170)}
                    </p>
                  </div>
                </button>
              ) : null}
              <button
                type="button"
                className={`transcript-focus-card transcript-focus-card-current${
                  latestMessage.thoughtText ? " is-thought" : ""
                }${latestMessage.id === enteringMessageId ? " is-entering" : ""}`}
                onClick={openHistory}
                aria-label={labels.openHistory}
              >
                <span className="transcript-message-meta">
                  {copy.transcript.speaker[latestMessage.speaker]}
                </span>
                <div className="transcript-message-content">
                  {latestMessage.thoughtText ? (
                    <div className="transcript-inline-thinking">
                      <span className="transcript-inline-thinking-label">
                        {labels.thinkingCollapsed}
                      </span>
                    </div>
                  ) : null}
                  <p className="transcript-message-text">
                    {animatedLatestText || labels.waitingAnswer}
                  </p>
                </div>
              </button>
            </div>
          )}
        </div>
        {composer ?? null}
      </div>

      {historyOpen ? (
        <div className="transcript-modal-backdrop" onClick={() => setHistoryOpen(false)}>
          <article className="transcript-modal" onClick={(event) => event.stopPropagation()}>
            <header className="transcript-modal-header">
              <span>{labels.historyTitle}</span>
              <button
                type="button"
                className="button-secondary"
                onClick={() => setHistoryOpen(false)}
              >
                {labels.closeHistory}
              </button>
            </header>
            <div
              ref={historyThreadRef}
              className="transcript-history-thread"
              onScroll={onHistoryScroll}
            >
              {displayMessages.map((message) => {
                const thoughtExpanded = Boolean(expandedThoughts[message.id]);
                return (
                  <div
                    key={message.id}
                    className={`transcript-message transcript-message-${message.speaker} is-final${
                      message.thoughtText ? " is-thought" : ""
                    }${message.id === enteringMessageId ? " is-entering" : ""}`}
                  >
                    <div className="transcript-message-meta">
                      <span>{copy.transcript.speaker[message.speaker]}</span>
                    </div>
                    <div className="transcript-message-bubble transcript-history-combined-bubble">
                      {message.thoughtText ? (
                        <button
                          type="button"
                          className="transcript-history-thought-toggle"
                          onClick={() => toggleThought(message.id)}
                        >
                          <span className="transcript-thought-label">
                            {labels.thinkingCollapsed}
                          </span>
                          <span className="transcript-thought-hint">
                            {labels.thinkingExpandHint}
                          </span>
                        </button>
                      ) : null}
                      {message.thoughtText && thoughtExpanded ? (
                        <div className="transcript-history-thought-text">
                          {message.thoughtText}
                        </div>
                      ) : null}
                      <p className="transcript-message-text">
                        {message.id === latestMessage?.id
                          ? animatedLatestText || labels.waitingAnswer
                          : message.text || labels.waitingAnswer}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </article>
        </div>
      ) : null}
    </section>
  );
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

function combineModelEntries(entries: TranscriptEntry[]): DisplayMessage[] {
  const messages: DisplayMessage[] = [];

  for (let index = 0; index < entries.length; index += 1) {
    const current = entries[index];
    if (!current) {
      continue;
    }

    if (!current.thought) {
      messages.push({
        id: current.id,
        speaker: current.speaker,
        text: current.text,
        thoughtText: null
      });
      continue;
    }

    const thoughtChunks = [current.text];
    let cursor = index + 1;
    while (cursor < entries.length && entries[cursor]?.thought) {
      const chunk = entries[cursor]?.text ?? "";
      if (chunk.trim().length > 0) {
        thoughtChunks.push(chunk);
      }
      cursor += 1;
    }

    const candidateAnswer = entries[cursor];
    if (candidateAnswer && !candidateAnswer.thought) {
      messages.push({
        id: candidateAnswer.id,
        speaker: candidateAnswer.speaker,
        text: candidateAnswer.text,
        thoughtText: thoughtChunks.filter(Boolean).join("\n\n")
      });
      index = cursor;
      continue;
    }

    messages.push({
      id: current.id,
      speaker: current.speaker,
      text: "",
      thoughtText: thoughtChunks.filter(Boolean).join("\n\n")
    });
    index = cursor - 1;
  }

  return messages;
}
