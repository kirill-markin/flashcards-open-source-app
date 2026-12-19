import type { ReactElement } from "react";
import { ApiError } from "../../api";
import { StandaloneMessagePage } from "../../components/StandaloneMessagePage";
import { useI18n } from "../../i18n";

export type CatalogImportContext = Readonly<{
  packageVersionId: string;
  packageSlug: string;
  title: string;
  cardCount: number;
  authorDisplayName: string;
}>;

export function getCatalogImportErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isCatalogPublicVersionNotFoundError(error: unknown): boolean {
  return error instanceof ApiError && error.code === "CATALOG_PUBLIC_PACKAGE_VERSION_NOT_FOUND";
}

export function isCatalogVersionUnavailableError(error: unknown): boolean {
  return error instanceof ApiError && (
    error.code === "CATALOG_PACKAGE_VERSION_NOT_FOUND"
    || error.code === "CATALOG_PACKAGE_VERSION_NOT_PUBLISHED"
    || error.code === "CATALOG_PACKAGE_VERSION_EMPTY"
  );
}

export function CatalogImportContextCard(props: Readonly<{
  catalogContext: CatalogImportContext;
  accountEmail: string | null;
}>): ReactElement {
  const { catalogContext, accountEmail } = props;
  const { messages, t, formatCount } = useI18n();
  const cardCount = formatCount(catalogContext.cardCount, messages.common.countLabels.card);

  return (
    <div data-testid="catalog-import-context">
      <h1 className="title" data-testid="catalog-import-package-summary">
        {t("catalogImport.packageSummary", { title: catalogContext.title, count: cardCount })}
      </h1>
      <p className="subtitle catalog-import-account-email" data-testid="catalog-import-account-email">
        {accountEmail === null ? t("catalogImport.guestProfile") : t("catalogImport.accountEmail", { email: accountEmail })}
      </p>
    </div>
  );
}

export function CatalogImportStatePanel(props: Readonly<{
  testId: string;
  title: string;
  message: string;
  /** A second paragraph telling the user what to do, for panels that have an action to suggest. */
  guidance: string | null;
  retryLabel: string | null;
  onRetry: (() => void) | null;
}>): ReactElement {
  const { testId, title, message, guidance, retryLabel, onRetry } = props;
  const { locale } = useI18n();
  return (
    <StandaloneMessagePage locale={locale} className="invite-page">
      <section className="content-card invite-panel" data-testid={testId}>
        <h1 className="title">{title}</h1>
        <p className="subtitle">{message}</p>
        {guidance === null ? null : <p className="subtitle">{guidance}</p>}
        {retryLabel === null || onRetry === null ? null : (
          <button className="primary-btn" type="button" data-testid={`${testId}-retry`} onClick={onRetry}>
            {retryLabel}
          </button>
        )}
      </section>
    </StandaloneMessagePage>
  );
}
