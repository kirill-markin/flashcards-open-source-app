import { useEffect } from "react";
import { isAuthRedirectError, updateAccountPreferences } from "../../api";
import { useAppData } from "../../appData";
import {
  beginAccountPreferenceWrite, finishAccountPreferenceWrite, isCurrentAccountPreferenceWrite,
} from "../../appData/session/accentColorWrite";
import { isDeviceChatSuggestionsOff } from "./deviceChatSuggestions";

/** Mount once. A failed upload keeps the browser's choice for the next verified session. */
export function DeviceChatSuggestionsUpload(): null {
  const { session, isSessionVerified, setAccountPreferences } = useAppData();
  const userId = session?.userId ?? null;
  useEffect(() => {
    if (userId === null || !isSessionVerified || !isDeviceChatSuggestionsOff()) return;
    const write = beginAccountPreferenceWrite(userId, "aiChatSuggestionsEnabled");
    const controller = new AbortController();
    void updateAccountPreferences(
      { aiChatSuggestionsEnabled: false, aiChatSuggestionsEnabledOrigin: "reconciliation" },
      { userId, signal: controller.signal },
    ).then(({ preferences }) => {
      if (isCurrentAccountPreferenceWrite(write)) {
        setAccountPreferences(userId, { aiChatSuggestionsEnabled: preferences.aiChatSuggestionsEnabled });
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted || isAuthRedirectError(error)) return;
      console.error("Could not upload the chat suggestions choice kept in this browser", { userId, error });
    }).finally(() => finishAccountPreferenceWrite(write));
    return () => controller.abort();
  }, [userId, isSessionVerified, setAccountPreferences]);
  return null;
}
