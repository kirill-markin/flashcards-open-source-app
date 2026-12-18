import { createContext, useContext, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { saveChatSuggestionsPreference, useCanCustomizeStyle, useStylePreview } from "../../premium/styleSettings";
import {
  AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY,
  readStoredAIChatComposerSuggestionsEnabled,
} from "./aiChatPreferencesStorage";

type AIChatPreferencesContextValue = Readonly<{
  aiChatComposerSuggestionsEnabled: boolean;
  setAIChatComposerSuggestionsEnabled: (nextValue: boolean) => void;
}>;

type AIChatPreferencesProviderProps = Readonly<{
  children: ReactNode;
}>;

type AIChatPreferencesListener = () => void;

const AIChatPreferencesContext = createContext<AIChatPreferencesContextValue | null>(null);

function subscribeToAIChatPreferences(listener: AIChatPreferencesListener): () => void {
  const handleStorage = (event: StorageEvent): void => {
    if (event.key === AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY || event.key === null) {
      listener();
    }
  };

  window.addEventListener("storage", handleStorage);
  window.addEventListener(AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY, listener);

  return (): void => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(AI_CHAT_COMPOSER_SUGGESTIONS_STORAGE_KEY, listener);
  };
}

export function AIChatPreferencesProvider(props: AIChatPreferencesProviderProps): ReactElement {
  const { children } = props;
  const stored = useSyncExternalStore(subscribeToAIChatPreferences, readStoredAIChatComposerSuggestionsEnabled);
  const canCustomizeStyle = useCanCustomizeStyle();
  const { active } = useStylePreview();

  return (
    <AIChatPreferencesContext.Provider
      value={{
        aiChatComposerSuggestionsEnabled: canCustomizeStyle ? stored : active?.changes.ai_chat_suggestions ?? true,
        setAIChatComposerSuggestionsEnabled: saveChatSuggestionsPreference,
      }}
    >
      {children}
    </AIChatPreferencesContext.Provider>
  );
}

export function useAIChatPreferences(): AIChatPreferencesContextValue {
  const contextValue = useContext(AIChatPreferencesContext);
  if (contextValue === null) {
    throw new Error("useAIChatPreferences must be used within AIChatPreferencesProvider");
  }

  return contextValue;
}
