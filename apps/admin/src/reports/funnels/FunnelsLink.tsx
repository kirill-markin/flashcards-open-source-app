import { useSyncExternalStore, type JSX, type ReactNode } from "react";
import { AdminLink } from "../../navigation/AdminLink";
import { subscribeToFunnelAnchorChanges } from "./funnelAnchorUrl";

export function FunnelsLink(
  props: Readonly<{
    path: string;
    className: string;
    ariaCurrent?: "page";
    testId: string | undefined;
    children: ReactNode;
    onNavigate: (path: string) => void;
  }>,
): JSX.Element {
  // Anchor changes update the href for new tabs. Read again on click because filters write after render.
  const search = useSyncExternalStore(subscribeToFunnelAnchorChanges, () => window.location.search);
  return (
    <AdminLink
      className={props.className}
      ariaCurrent={props.ariaCurrent}
      path={`${props.path}${search}`}
      testId={props.testId}
      onNavigate={() => { props.onNavigate(`${props.path}${window.location.search}`); }}
    >{props.children}</AdminLink>
  );
}
