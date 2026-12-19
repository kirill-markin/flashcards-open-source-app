import type { JSX } from "react";
import { defaultAnalyticsArea, getAnalyticsAreaPath } from "../routing";
import { AdminLink } from "./AdminLink";
import { MessagePage } from "./MessagePage";

export function NotFoundPage(
  props: Readonly<{
    pathname: string;
    onNavigate: (path: string) => void;
  }>,
): JSX.Element {
  return (
    <MessagePage>
      <p className="eyebrow">Admin</p>
      <h1>Page not found</h1>
      <p className="state-copy">The admin app has no page at {props.pathname}.</p>
      <nav className="state-links" aria-label="Admin pages">
        <AdminLink className="state-link" path={getAnalyticsAreaPath(defaultAnalyticsArea)} onNavigate={props.onNavigate}>Back to the admin home page</AdminLink>
      </nav>
    </MessagePage>
  );
}
