# Global Metrics Snapshot

[The public endpoints](../apps/backend/src/routes/globalSnapshot.ts) serve cached review and dashboard aggregates. The web, iOS, and Android apps do not render them yet; the website consumer lives in the separate website repository.

| Request | Contract | Calculation |
| --- | --- | --- |
| `GET /v1/global/snapshot` or `?schemaVersion=2` | [Compatibility v2](../apps/backend/src/globalMetrics/snapshot.ts) | [Persisted reviews](../apps/backend/src/globalMetrics/reporting.ts) |
| `GET /v1/global/snapshot?schemaVersion=3` | [Canonical v3](../apps/backend/src/globalMetrics/snapshotV3.ts) | [Resolved analytics reviews](../apps/backend/src/globalMetrics/reportingV3.ts) |
| `GET /v1/global/level-1-dashboard` | [Level 1 dashboard v1](../apps/backend/src/globalMetrics/levelOneDashboardSnapshot.ts) | [Shared Level 1 reports](../apps/backend/src/globalMetrics/levelOneReportInputs.ts) |
| `GET /v1/global/level-1-dashboard?schemaVersion=2` | [Exact Level 1 dashboard v2](../apps/backend/src/globalMetrics/levelOneDashboardSnapshot.ts) | [Shared Level 1 reports](../apps/backend/src/globalMetrics/levelOneReportInputs.ts) |
| `GET /v1/global/level-1-dashboard?schemaVersion=3` | [Level 1 dashboard v3](../apps/backend/src/globalMetrics/levelOneDashboardSnapshot.ts) | [Exact projection](../apps/backend/src/globalMetrics/levelOneDashboardProjectionV3.ts) |

Review snapshots count scheduled Review. Consumers opt into v3 explicitly. V3 uses the [shared review SQL](../apps/backend/src/reviewMetricsSql.ts), including the [shared exclusion rule](admin-app.md#who-counts-as-a-person). See [Reading the numbers](admin-app.md#reading-the-numbers).

Persisted reviews and analytics are not interchangeable: installation automation is suppressed in analytics, deleted accounts keep anonymized analytics after their persisted rows disappear, historical absent-author reviews may have no analytics row, and best-effort event delivery can leave a gap nothing backfills.

## Review snapshot freshness

Render UTC bucket dates without local-time conversion, `generatedAtUtc` as snapshot freshness and `to` as the last complete day. The snapshot regenerates daily, so late events, identity changes and new exclusions can change historical days on the next generation. Comparing it with the admin report needs the same cutoff, no narrowed admin filters, and allowance for arrivals after generation.

## Public Level 1 dashboard

The scheduled job reads the shared reports in one repeatable-read transaction and publishes each dashboard version to its own private S3 object. The website reads through the public API at build time. The 130-day window ends on the most recently completed UTC Sunday and includes 19 weekly rows with a clipped oldest week. It includes recent First launch cohorts still within their seven-day observation window.

V1 keeps the clipped week hidden. The rounded estimates and suppression in each complete week stay fixed from the first eligible generation, including while the endpoint is hidden. Store weeks require full delivery, and payment weeks wait longer and require independent participation evidence per series. The funnel stays fixed through the next cutoff. [V1 projection](../apps/backend/src/globalMetrics/levelOneDashboardProjection.ts)

All three versions use the unfiltered Admin [Who studied](../apps/admin/src/reports/whoStudied/WhoStudiedSection.tsx) definition for new calculations. Each person counts once per UTC week across devices and modes, and their first saved rating in either Review or Practice determines New or Returning. Previously published v1 weeks stay fixed. The public Main funnel counts scheduled Review only, while the Admin funnel also includes Practice.

V2 publishes exact aggregates for the selected UTC dates, including the oldest clipped week. An unmeasured Web bucket is unavailable and a measured zero is zero. Store values follow the Admin delivery freshness, which may be final when some dates contributed no qualifying rows. Paying accounts count distinct verified accounts from supported positive charges. A partial numeric count is shown as provisional and is a lower bound. If coverage is incomplete and there are no verified accounts, the count is unavailable. [V2 projection](../apps/backend/src/globalMetrics/levelOneDashboardProjectionV2.ts) · [Payer eligibility](admin-app.md#reading-the-numbers)

V3 publishes the exact counts recorded for each selected UTC period, including observed values from incomplete sources. A missing measurement is `null`. Who paid us uses the Admin Subscription events view. The consumer plots the positive cancellation count below zero. [Subscription event definitions](admin-app.md#reading-the-numbers)

Keep the historical lower-bound caveat for First launch in website copy, including when its cohort has matured. Derive percentages only from published counts.

## Operator controls

- The GitHub variable `CDK_GLOBAL_METRICS_VISIBLE` exposes all public global metrics snapshots ([check](../apps/backend/src/globalMetrics/storage.ts)). `scripts/setup/setup-github.sh` creates it from `GLOBAL_METRICS_VISIBLE` in root `.env` only when absent, so later changes are made in GitHub, followed by a deploy.
- [The scheduled job](../infra/aws/lib/scheduled-jobs/global-metrics.ts) generates the snapshots daily, and [AWS/Web Release](../.github/workflows/aws-web-release.yml) seeds them after every platform deployment, hidden or not. [The freshness check](../infra/aws/lambda/global-metrics-snapshot-freshness/index.ts) tracks the oldest object.
- Before switching the website to v3, confirm the release seed reports `levelOneDashboardV3`, the freshness check includes the dashboard v3 key, and the published API smoke passes. Compare Main funnel against the scheduled Review inputs. Compare the other four charts, including Who studied, against unfiltered Admin for the response's exact dates, including the oldest clipped week and at least one populated week for each store. Use Subscription events for Who paid us and include a week with recorded cancellations. Account for arrivals after generation. The private Admin First launch endpoint requires an authenticated Admin session. [Release smoke](../scripts/checks/check-public-endpoints.sh)

Deployment details: [Backend and Web Deployment](./backend-web-deployment.md).
