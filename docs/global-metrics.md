# Global Metrics Snapshot

[The public endpoints](../apps/backend/src/routes/globalSnapshot.ts) serve cached review and dashboard aggregates. The web, iOS, and Android apps do not render them yet; the website consumer lives in the separate website repository.

| Request | Contract | Calculation |
| --- | --- | --- |
| `GET /v1/global/snapshot` or `?schemaVersion=2` | [Compatibility v2](../apps/backend/src/globalMetrics/snapshot.ts) | [Persisted reviews](../apps/backend/src/globalMetrics/reporting.ts) |
| `GET /v1/global/snapshot?schemaVersion=3` | [Canonical v3](../apps/backend/src/globalMetrics/snapshotV3.ts) | [Resolved analytics reviews](../apps/backend/src/globalMetrics/reportingV3.ts) |
| `GET /v1/global/level-1-dashboard` | [Level 1 dashboard v1](../apps/backend/src/globalMetrics/levelOneDashboardSnapshot.ts) | [Shared Level 1 reports](../apps/backend/src/globalMetrics/levelOneReportInputs.ts) |

Consumers opt into v3 explicitly, and v2 keeps its complete old shape and calculation for the consumers already reading it. V3 counts reviews with the [shared review SQL](../apps/backend/src/reviewMetricsSql.ts), including the [shared exclusion rule](admin-app.md#who-counts-as-a-person); [Reading the numbers](admin-app.md#reading-the-numbers) applies to it.

Persisted reviews and analytics are not interchangeable: installation automation is suppressed in analytics, deleted accounts keep anonymized analytics after their persisted rows disappear, historical absent-author reviews may have no analytics row, and best-effort event delivery can leave a gap nothing backfills.

## Review snapshot freshness

Render UTC bucket dates without local-time conversion, `generatedAtUtc` as snapshot freshness and `to` as the last complete day. The snapshot regenerates daily, so late events, identity changes and new exclusions can change historical days on the next generation. Comparing it with the admin report needs the same cutoff, no narrowed admin filters, and allowance for arrivals after generation.

## Public Level 1 dashboard

The scheduled job projects the trusted reports to a separate private S3 object that the website reads at build time through the endpoint. The 130-day window ends on the most recently completed UTC Sunday. It includes recent First launch cohorts still within their seven-day observation window. The oldest clipped week always hides its counts. An unavailable store week can become visible after the full week is delivered. Each complete week's estimates and suppression stay fixed from the first eligible generation, including while the endpoint is hidden. The funnel stays fixed through the next cutoff. Payment weeks wait longer and each series requires independent participation evidence. See the [projection](../apps/backend/src/globalMetrics/levelOneDashboardProjection.ts) for the disclosure rules.

Keep the historical lower-bound caveat for First launch in website copy, including when its cohort has matured. Derive percentages only from published counts.

## Operator controls

- The GitHub variable `CDK_GLOBAL_METRICS_VISIBLE` exposes all public global metrics snapshots ([check](../apps/backend/src/globalMetrics/storage.ts)). `scripts/setup/setup-github.sh` creates it from `GLOBAL_METRICS_VISIBLE` in root `.env` only when absent, so later changes are made in GitHub, followed by a deploy.
- [The scheduled job](../infra/aws/lib/scheduled-jobs/global-metrics.ts) generates the snapshots daily, and [AWS/Web Release](../.github/workflows/aws-web-release.yml) seeds them after every platform deployment, hidden or not. [The freshness check](../infra/aws/lambda/global-metrics-snapshot-freshness/index.ts) tracks the oldest object.
- [The deployed endpoint smoke](../scripts/checks/check-public-endpoints.sh) checks the public contracts. Complete the seed and release checks before switching a consumer to the new endpoint.

Deployment details: [Backend and Web Deployment](./backend-web-deployment.md).
