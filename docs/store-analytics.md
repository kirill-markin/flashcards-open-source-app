# Store Analytics Import

[Four independent scheduled Lambdas](../infra/aws/lib/scheduled-jobs/store-analytics-import.ts) collect store reports and [native billing history](billing-history.md). Each has its own run lock, source deadlines, outcome metrics and a freshness alarm on the existing alert topic.

| Hourly UTC minute | Lambda logical ID prefix | Collection | Sentry environment |
| --- | --- | --- | --- |
| 00 | `GoogleBillingDiscoveryHandler` | Verify unknown-environment Google notification tokens, retain subscription observations and classify provider-event metadata | `billing-discovery` |
| 10 | `AppleAdsImportHandler` | [Apple Ads](#apple-ads) reports with a separate OAuth key and execution role | Existing production configuration |
| 20 | `StoreAnalyticsImportHandler` | Real App Store/Play reports into `store_analytics`, plus production Apple/Stripe/Google history | Existing production configuration |
| 40 | `StoreSandboxImportHandler` | Sandbox Apple/Stripe/Google history | `sandbox` |

Neither financial importer classifies unknown Google tokens. Discovery failures and sandbox failures cannot fail production collection. The two billing jobs and discovery reuse `FlashcardsStoreReportsImportRole`, whose exact name is externally trusted by Google WIF. Sandbox Google order completion uses its verified sandbox inventory without requiring production sales exports; production completion still requires those exports. Checkpoint identities and coverage meanings are shared with [billing history](billing-history.md#reading-the-history).

## App Store

[The importer](../apps/backend/src/storeAnalytics/appleImport.ts) reads every instance of every App Store Connect Analytics report request with a read-only team key; requests are created as in [App Store Analytics Access](app-store-analytics.md), and [the report mapping](../apps/backend/src/storeAnalytics/appleReports.ts) routes each report to its table. While no `ONGOING` request is active every run fails, until an App Store Connect Admin creates one.

## Apple Ads

The importer deploys after the core migration gate. Run `aws cloudformation list-stack-resources --stack-name FlashcardsOpenSourceAppAppleAds` and match logical ID prefixes `AppleAdsImportHandler` (Lambda), `AppleAdsImportLogs` (log group) and `AppleAdsHourlySchedule` (Scheduler) to their physical IDs. The freshness alarm belongs to `FlashcardsOpenSourceAppMonitoring`.

### Before buying traffic

1. Keep the Account Admin. Invite a dedicated [API Read Only user](https://ads.apple.com/app-store/help/get-started/0011-invite-users-to-your-account) for the campaign group and register its [OAuth public key](https://developer.apple.com/documentation/apple-ads-platform-api/implementing-oauth-for-the-apple-ads-platform-api). Use [`GET /v1/acls`](https://developer.apple.com/documentation/apple-ads-platform-api/access-overview) to find `adAccount.id` (which can differ from `orgId`). Verify the account supports App Store campaigns in USD and UTC and check the promoted app.
2. Before deployment, provision AWS Secrets Manager `flashcards-open-source-app/apple-ads-reports` with [JSON fields](../apps/backend/src/storeAnalytics/appleAdsClient.ts) `clientId`, `teamId`, `keyId`, `privateKey` (P-256 PEM), `adAccountId` and `appId` (numeric App Store ID). Never reuse App Store Connect credentials or log secrets. Missing or invalid configuration fails the job.
3. Require [Repository static checks](release-gates.md#merging-pull-requests), then a successful CI-only [AWS/Web Release](release-gates.md#release-streams) from `main` for the [additive migration](../db/migrations/0291_apple_ads.sql), API, importer and Admin. Before [iOS distribution](release/ios.md), manually check App Store privacy answers and disclosures against the [manifest](../apps/ios/Flashcards/Flashcards/PrivacyInfo.xcprivacy) for linked advertising data used in analytics. Verify both receipts as [`reporting_readonly`](analytics-db-access.md#manual-local-workflow).

```sql
SELECT DISTINCT ON (ad_account_id, app_id, report_kind)
       ad_account_id, app_id, report_kind, imported_at, date_from, date_to, row_count
FROM store_analytics.apple_ads_imports
ORDER BY ad_account_id, app_id, report_kind, imported_at DESC;
```

Expect fresh `daily` (36 UTC days through today) and `low_volume` (four complete Sunday–Saturday weeks) receipts for the intended account and app. The [importer](../apps/backend/src/storeAnalytics/appleAdsImport.ts) replaces each window atomically, daily first. A [failure](#freshness) preserves that window's prior rows. A zero-row receipt proves connectivity only. A successful daily window without campaigns yields a null campaign row. Missing receipts leave coverage unknown.

Use the [automation marker](ios-ci-cd.md#automation-marker) for every test. Debug, automation, simulator and Catalyst skip [AdServices](../apps/ios/Flashcards/Flashcards/Analytics/AppleAdsAttribution.swift). Observe production iPhones and iPads passively. With analytics enabled, the device exchanges its token directly with Apple on launch. Existing installs can report on upgrade. After transient errors the app can retry on open or reconnect within 24 hours of the first attempt. Offline events may arrive later.

Group first observed eligible iPhone and iPad opens (`app_opened`) by the marketing version at upload (`app_version`). Match each installation (`anonymous_id`) to subsequent [`apple_ads_attribution`](../apps/backend/src/productAnalytics/catalog.ts) results. Separate matched, unmatched, test and error responses. Missing results are inconclusive. An installation may have finished attribution earlier or stopped collecting after an identity reset.

In Admin, include the response date and set [Users with at least N events → Apple Ads matches → 1](../apps/admin/src/filters/filterSql.ts). This selects people by distinct matched installations, including redownloads, impressions and missing keywords.

### Compare campaigns

The importer neither manages campaigns nor stops spend. Use one dedicated campaign per experiment arm. Record Search Match on/off at launch and each edit. Daily receipts capture `ad_group_settings` → `automatedKeywordsOptIn` only at `observedAt`. In `searchterms` metadata, `searchTermSource` can be `AUTO` or `TARGETED` with Search Match on. Expect only `TARGETED` while off. Weekly terms lack campaign and group. Never infer a person's query from aggregates.

From `apps/backend`, run [`node_modules/.bin/tsx scripts/apple-ads-report.ts YYYY-MM-DD YYYY-MM-DD`](../apps/backend/scripts/apple-ads-report.ts) for the full inclusive UTC spend interval. Execute the emitted SQL as `reporting_readonly`. Sum only `store_analytics.apple_ads_reports` rows with `report_kind = 'campaigns'` for totals. Other breakdowns overlap.

**Before changing bids**, reconcile a campaign day and combined spend with Apple after reporting lag. Treat active campaigns as estimates. For settled spend require `spend_window_imported` and a scheduled daily receipt covering the last day with `date_to` later than that day. A fetch begun before UTC midnight and recorded afterward can briefly show provisional CAC.

### Interpret acquisition

[Events, billing history and retained delivery](product-analytics.md) allow recalculation under different [query rules](../apps/backend/src/levelOneReports/appleAds.ts). Neither complete click paths nor overwritten reports are available.

- The query keeps the first match per person and installation and requires a same-ID iOS open from campaign start through 30 days after the last spend day. For a new tap, the earliest matched install must coincide with the person's first observed open across platforms, followed within 24 hours by a `Click` + `Download` match. Returning installs, impressions and redownloads do not qualify. Out-of-range clicks drop out. Missing click dates on partial campaigns can set `tap_window_ambiguous` and suppress CAC.
- Compare `mature_7d` and `mature_35d` with `new_tap_people`. Activity (7 days) and purchases (35 days) accrue from open even before those windows close. Allow for late opens and uploads.

| First verified, non-revoked production purchase within 35 days | Buyers | Spend per buyer |
| --- | --- | --- |
| Premium subscription | `first_premium_buyers_35d` | `premium_cac_usd` |
| Paid Styles Lifetime | `first_styles_buyers_35d` | `styles_cac_usd` |
| Either product | `first_payers_35d` | `observed_cac_usd` |

Count spend once across views. A dual buyer counts once per product and once combined. Prior purchasers can qualify only for a new product. Revoked or uncertain earlier payments can disqualify a later purchase. Gifts and trials never qualify. Read first gross and revocations per product. Combined first gross includes both purchases for new dual buyers. Renewals are separate.

Check `billing_coverage` against [provider limits](billing-history.md#reading-the-history). `apple_history_status` covers partial notification discovery. Known transaction histories are separate. The reporting role lacks native buyer IDs and Google's last order ID. Incomplete order chains or missing renewal links can leave Google sales unclassified. Native Styles requires verified sale evidence and a matching completed checkout. Restore alone cannot identify the buyer. A corroborated sale stays with the original buyer after transfer. Styles has no coverage dates. Refunds can arrive late or go unobserved.

Treat nulls as unavailable. Keep `unclassified_gross_usd_35d` separate from verified sales. Google plan prices cannot establish payment. USD gross omits other currencies. Reconcile net proceeds and AI costs separately. Observed CAC divides covered spend by verified buyers only when tap timing is unambiguous. Missing identity links and incomplete billing can skew it. It cannot measure incremental demand.

## Google Play

Set `GOOGLE_PLAY_REPORTS_CONFIG` with `workloadIdentityProvider`, `serviceAccountEmail` and `reportsBucket` for the operator's reports identity and private bulk-export bucket ([example](../.env.example), [schema](../apps/backend/src/googleCloudConfig.ts)). `setup-github.sh` initializes `CDK_GOOGLE_PLAY_REPORTS_CONFIG`; CI passes CDK context `googlePlayReportsConfig` to the reports, sandbox and discovery functions. This identity stays separate from billing and release publishing identities. Deploy configuration and code together through CI/CD.

[The importer](../apps/backend/src/storeAnalytics/playImport.ts) reads the Play Console reports bucket through keyless federation as a Play Console user allowed to download bulk reports and view financial data ([client](../apps/backend/src/storeAnalytics/googleStorageClient.ts)); the billing identity in [Google Play subscriptions](google-play-subscriptions.md) is separate. [The file mapping](../apps/backend/src/storeAnalytics/playReports.ts) routes each file to its table. [Sales decoding](../apps/backend/src/storeAnalytics/googleSalesReports.ts) keeps only Nibomo rows and allowlisted financial columns in `play_other_report_rows` with `report_name = sales`; those rows discover orders and reconcile native charges, and are not additional payments.

## Freshness

Operational success means every source completed without an error; it does not guarantee complete historical coverage. Freshness alarms report two consecutive hours without a successful completion, including failed or missing runs and hard crashes.

Only the production store import alarm uses the last two completed UTC clock hours. A success in either hour prevents an alert. Failures and recoveries count after the hour closes.

For each job, read its own log group for `store_analytics_import_completed` with `succeeded=0` or `1`, and its own `RunSucceeded` metric under `FlashcardsOpenSourceApp/StoreAnalyticsImport`, `FlashcardsOpenSourceApp/StoreSandboxImport`, `FlashcardsOpenSourceApp/AppleAdsImport` or `FlashcardsOpenSourceApp/GoogleBillingDiscovery`. Freshness alarms use the hourly maximum with missing hours filled as zero. For billing jobs and discovery, resolve current functions and inspect configuration/results as in [billing history](billing-history.md#invoke-after-deployment). For [Apple Ads](../apps/backend/src/entrypoints/scheduledJobs/lambda-apple-ads-import.ts), inspect `store_analytics_import_failed` and both receipts. In Sentry, inspect each job's actual environment; sandbox/discovery exception grouping is separate from production even for identical stacks. Historical events retain their original environments.

`store_analytics.import_files` has one row per imported App Store segment or Play file. For App Store, read the latest `processing_date` and `imported_at` per `report_name` and `granularity`; an instance absent from it has not been imported, and Apple deletes instances 35 days after generation. For Google Play, read `file_month`, `report_date_to` and `imported_at` per `report_name`; Google posts each day 3–7 days late.

The ongoing and one-time snapshot Apple requests are read together, so do not create another request when a commerce report has no instances. An empty instance list is unavailable report history, not zero sales.
