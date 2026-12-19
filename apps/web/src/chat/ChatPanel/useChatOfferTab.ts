import { useEffect, useEffectEvent, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { createBrowserUuidV4 } from "../../browserUuid";
import { canCollectPaywallAnalytics, paywallContentVersion } from "../../premium/stripeIntent";
import { chatRoute, settingsSubscriptionRoute, splitWorkspaceRoutePath } from "../../routes";
import { useWorkspacePath } from "../../useWorkspacePath";

type OfferEntry = "ai_limit" | "ai_low_balance";

// An incoming URL alone cannot request an offer. The original tab confirms the click
// without an opener, a referrer, or a copy of the user's draft.
export function useChatOfferTab(params: Readonly<{
  accountId: string | null;
  workspaceId: string | null;
  entry: OfferEntry | null;
  canReceive: boolean;
  present: (entry: OfferEntry) => boolean;
}>): Readonly<{ to: string; onClick: () => void }> | null {
  const { accountId, workspaceId, entry, canReceive } = params;
  const [id, setId] = useState(createBrowserUuidV4);
  const location = useLocation();
  const navigate = useNavigate();
  const workspacePath = useWorkspacePath();
  const receive = useEffectEvent((requested: OfferEntry): void => {
    if (canReceive && params.present(requested)) {
      void navigate({ pathname: location.pathname, search: location.search }, { replace: true });
    }
  });

  useEffect(() => {
    const match = /^#(ai_limit|ai_low_balance)=([a-f0-9-]{36})$/u.exec(location.hash);
    if (!canReceive || accountId === null || workspaceId === null || match === null
      || splitWorkspaceRoutePath(location.pathname).workspaceId !== workspaceId.toLowerCase()
      || typeof BroadcastChannel === "undefined") return;
    const requested = match[1] === "ai_limit" ? "ai_limit" : "ai_low_balance";
    const channel = new BroadcastChannel("chat-offer-" + match[2]);
    channel.onmessage = ({ data }) => {
      if (data !== id) return;
      channel.close();
      receive(requested);
    };
    channel.postMessage({ accountId, workspaceId, entry: requested, receiver: id });
    const timeout = window.setTimeout(() => channel.close(), 30_000);
    return () => { window.clearTimeout(timeout); channel.close(); };
  }, [accountId, workspaceId, canReceive, id, location.hash, location.pathname]);

  function onClick(): void {
    // Rotate only after the browser has followed this link.
    window.setTimeout(() => setId(createBrowserUuidV4()), 0);
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("chat-offer-" + id);
    channel.onmessage = ({ data }) => {
      if (data?.accountId !== accountId || data.workspaceId !== workspaceId || data.entry !== entry
        || typeof data.receiver !== "string") return;
      channel.postMessage(data.receiver);
      channel.close();
    };
    window.setTimeout(() => channel.close(), 30_000);
  }

  if (entry === null || accountId === null || workspaceId === null) return null;
  if (typeof BroadcastChannel === "undefined") {
    const query = new URLSearchParams({ premium: "offer" });
    if (canCollectPaywallAnalytics()) {
      query.set("premium_presentation_id", id);
      query.set("premium_entry_point", entry);
      query.set("premium_content_version", paywallContentVersion);
    }
    return { to: workspacePath(settingsSubscriptionRoute) + "?" + query, onClick };
  }
  return { to: workspacePath(chatRoute) + "#" + entry + "=" + id, onClick };
}
