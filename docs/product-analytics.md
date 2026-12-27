# Product analytics

Record independent observations so the same history can answer new questions as our definitions change.

## What to collect

- Check the [event catalog](../apps/backend/src/productAnalytics/catalog.ts) and existing source data first. Add an event or property only for a missing fact. Never add one solely to assemble a particular report, including funnel-specific IDs or derived step numbers.
- Record what happened, when and which source observed it. Reuse identifiers for the objects and actions involved where consent and identity rules allow, including [browser visitor identity](analytics-visitor-identity.md). Keep [event time and upload context](analytics-audience.md) distinct.
- Keep provider observations at the level the provider supplies. A reported campaign ID is evidence. An aggregate search term cannot identify an individual buyer.

## What to derive

Link facts in a shared view, a reproducible transformation or a report query. Define funnel order, cohorts, channel attribution, conversion windows and counting rules there. Recompute results when a definition changes without rewriting [stored events](../apps/backend/src/productAnalytics/writer.ts) or [billing history](billing-history.md).

For example, the [catalog install flow](catalog-install-funnel.md) records a click and a server-confirmed installation separately. The [Admin query](../apps/admin/src/reports/catalogInstallFunnel/query.ts) uses identity evidence, `package_version_id` and timestamps to decide which installations followed a click. A different attribution window needs only a query change. An installation without a reliable link still counts as an installation, with its source unknown.
