import { useLayoutEffect, useRef, type ReactElement } from "react";
import { track } from "../../analytics";
import { MathText } from "../../components/MathText";
import { useI18n } from "../../i18n";
import type { ChatComposerSuggestion } from "../../types";
import { areComposerSuggestionsEqual } from "../sessionController/support/helpers";

export function ChatComposerSuggestions({ isHiddenByInstructions, suggestions, onSelect }: Readonly<{
  isHiddenByInstructions: boolean;
  suggestions: ReadonlyArray<ChatComposerSuggestion>;
  onSelect: (text: string) => void;
}>): ReactElement {
  const { t } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  const shown = useRef<ReadonlyArray<ChatComposerSuggestion>>([]);

  function trackShown(): void {
    if (areComposerSuggestionsEqual(shown.current, suggestions)) return;
    shown.current = suggestions;
    track({ name: "chat_suggestions_shown", screen: "ai", count: suggestions.length });
  }

  useLayoutEffect(() => {
    if (isHiddenByInstructions) {
      shown.current = [];
      return;
    }

    const element = row.current;
    if (element === null || typeof IntersectionObserver === "undefined"
      || areComposerSuggestionsEqual(shown.current, suggestions)) return;

    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!active || document.visibilityState !== "visible" || !entries.some((entry) => entry.intersectionRatio > 0)) return;
      trackShown();
      stop();
    }, { threshold: 0.001 });
    const observe = (): void => {
      observer.disconnect();
      if (document.visibilityState === "visible") observer.observe(element);
    };
    function stop(): void {
      active = false;
      observer.disconnect();
      document.removeEventListener("visibilitychange", observe);
    }
    observe();
    document.addEventListener("visibilitychange", observe);
    return stop;
  }, [isHiddenByInstructions, suggestions]);

  return (
    <div
      ref={row}
      className="chat-composer-suggestions"
      aria-label={t("chatPanel.suggestedReplies")}
      data-testid="chat-composer-suggestions"
      data-suggestion-count={suggestions.length}
    >
      {suggestions.map((suggestion, index) => (
        <button
          key={suggestion.id}
          type="button"
          className="chat-composer-suggestion"
          data-testid="chat-composer-suggestion"
          data-suggestion-id={suggestion.id}
          data-suggestion-index={index}
          onClick={() => {
            trackShown();
            track({ name: "chat_suggestion_selected", screen: "ai", index });
            onSelect(suggestion.text);
          }}
        >
          <MathText text={suggestion.text} />
        </button>
      ))}
    </div>
  );
}
