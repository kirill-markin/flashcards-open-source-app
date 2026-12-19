import type { ReactElement, ReactNode } from "react";
import type { Locale } from "../i18n";
import { getPublicSiteHomeUrl } from "../publicSiteUrl";

type Props = Readonly<{
  locale: Locale;
  className: "page-state" | "invite-page";
  children: ReactNode;
  "aria-busy"?: boolean;
  "data-testid"?: string;
}>;

export function StandaloneMessagePage({ locale, ...mainProps }: Props): ReactElement {
  return (
    <div className="standalone-message-page">
      <a className="topbar-brand" href={getPublicSiteHomeUrl(locale)} rel="noreferrer" target="_blank">
        Nibomo
      </a>
      <main {...mainProps} />
    </div>
  );
}
