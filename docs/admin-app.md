# Admin App

`apps/admin` is the internal admin SPA on `https://admin.<domain>`: product analytics plus raw inspection of people and events. It is a separate React + TypeScript + Vite package that reuses none of the web app's storage or sync code. Running and changing it: [apps/admin/README.md](../apps/admin/README.md).

## Areas

Each area's contract lives beside the code that computes it:

- `Level 1 metrics`, the landing page: one chart per stage of the user funnel, from `Who paid us` back to `Who saw us` ([area](../apps/admin/src/reports/levelOneMetrics/LevelOneMetricsArea.tsx)); payment collection is [native billing history](billing-history.md).
- `General`: [dashboard](../apps/admin/src/dashboard/AdminDashboard.tsx), with queries under `src/reports/`. The social connections query is `buildReviewEventsByDateCommunitySql` in [`reviewEventsByDate/query.ts`](../apps/admin/src/reports/reviewEventsByDate/query.ts).
- `Journeys`: the `Retention` card ([query](../apps/admin/src/reports/retentionCurve/query.ts)) and funnels, each with a query that states who and what it counts. The deck funnel's contract is its [query](../apps/admin/src/reports/catalogInstallFunnel/query.ts), and its events are in [catalog-install-funnel.md](catalog-install-funnel.md).
- `Review prompts`: every prompt that can appear after a review, counted in showings; the shipped [review prompt config](../apps/backend/src/reviewPrompts/reviewPromptConfig.ts) sets the ids, order and appearance rules, [`reviewPromptDefinitions.ts`](../apps/admin/src/reports/reviewPrompts/reviewPromptDefinitions.ts) the titles, platforms, plain-words fixed rules and Acted rules, [`showingsSql.ts`](../apps/admin/src/reports/reviewPrompts/showingsSql.ts) what a showing, Acted and Gone are, and [`coverageQuery.ts`](../apps/admin/src/reports/reviewPrompts/coverageQuery.ts) when each platform first reported each prompt.
- `Study depth`: of the people whose first review falls in the range, how many reached at least N reviews and N review days ([query](../apps/admin/src/reports/studyDepth/query.ts), [bars](../apps/admin/src/reports/studyDepth/reachBars.ts)).
- `Audience`: [query](../apps/admin/src/reports/audience/query.ts); collection and retention are in [Audience analytics](analytics-audience.md).
- `Study vs AI`: how study and AI chat use shift together over time ([query](../apps/admin/src/reports/aiUsageCohorts/query.ts), [periods](../apps/admin/src/reports/aiUsageCohorts/reportModel.ts)).
- `Users` and `Events`: raw inspection at every trust level, where people the exclusion rule drops are listed, dimmed, with the reason ([`usersQuery.ts`](../apps/admin/src/users/usersQuery.ts), [`profileQuery.ts`](../apps/admin/src/users/userPage/profileQuery.ts), [`eventsQuery.ts`](../apps/admin/src/events/eventsQuery.ts)). The user page deliberately shows chat transcripts and card text, not only counts; [analytics-db-access.md](analytics-db-access.md) names the grants and the privacy-policy disclosure.

## Authentication and authorization

- Admins sign in through the existing Cognito + `auth.<domain>` flow; the cross-subdomain session cookies carry the session. There is no separate login.
- `auth.admin_users` is the source of truth, keyed by normalized email rather than `user_id`; a grant is active while `revoked_at IS NULL`.
- [`authz.ts`](../apps/backend/src/admin/authz.ts) checks every `/v1/admin/*` request: the session and report routes this app calls accept only a human session, while `/v1/admin/catalog/*` also accepts an API key whose owner's profile email holds an active grant; [`adminApi.ts`](../apps/admin/src/adminApi.ts) answers a `401` with one silent session refresh, and `handleTerminalAdminError` in [`App.tsx`](../apps/admin/src/App.tsx) sends a `401` that remains to login and a `403 ADMIN_ACCESS_REQUIRED` to the access-denied page.
- Bootstrap grants come from `ADMIN_EMAILS` in root `.env` for local and manual deploys, and from the GitHub variable `CDK_ADMIN_EMAILS` for CI deploys; `scripts/setup/setup-github.sh` creates that variable only when missing, so later changes are made in GitHub by hand. Every deploy syncs them as `source = 'bootstrap'` rows and never touches `source = 'manual'` grants ([`migrationRunner.ts`](../apps/backend/src/database/migrationRunner.ts), [`migrate.sh`](../scripts/deploy/migrate.sh)).

## Reporting data path

The browser sends live report SQL to `POST /v1/admin/reports/query`. The backend Lambda authenticates the admin session and runs the SQL through a dedicated `reporting_readonly` pool in the VPC. Operators use the same role through an SSM tunnel. [Admin query](../apps/backend/src/admin/query.ts) · [Reporting pool](../apps/backend/src/admin/reportingDb.ts) · [Operator access](analytics-db-access.md)

The private First launch snapshot serves the exact default report at `GET /v1/admin/reports/first-launch-snapshot` after the active admin check. The release seeds it and the scheduled job recomputes it every ten minutes. Generation failures leave the last successful report available. Before the first success the API returns `ADMIN_FIRST_LAUNCH_SNAPSHOT_NOT_READY`. [Snapshot producer](../apps/backend/src/admin/firstLaunchSnapshot.ts) · [Schedule](../infra/aws/lib/scheduled-jobs/global-metrics.ts)

Use **Chart annotations** to manage UTC notes for selected reports in the current instance. The editor writes through the authenticated admin API, so exercise its write actions against the [writable local stack](../apps/admin/README.md#local-development).

## Who counts as a person

- One exclusion rule, [`buildExcludedActorSqlLines`](../apps/backend/src/reviewMetricsSql.ts), drops test accounts, admins, listed exclusions, actors with an automated-client verdict, guests on an automation install, anyone on a [test-distribution install](analytics-audience.md#test-distribution-installations), anyone with a sandbox `entitlement_changed` fact, probable Android test bursts and the probable scraper fleet from every usage chart and filter option list; the public v3 snapshot shares it, and [compatibility v2](global-metrics.md) keeps its own.
- The people counts of General, Audience and Level 1 drop the credential-free collector's rows. The site and deck funnels and the `Who saw us` `Web engaged` series count the visitor identities those rows carry ([`buildTrustedActorRowsFilterSql`](../apps/backend/src/levelOneReports/filterSql.ts), [Anonymous client analytics](anonymous-client-analytics.md)).
- Keep qualifying visits in `Web engaged` when their pattern also fits ordinary browsing. Add a bot exclusion only when corroborating signals support a narrow rule with a low risk of hiding real readers.
- Ad-hoc SQL over `analytics.product_events` or `analytics.product_events_resolved` gets none of this; read the resolved view and compose `buildExcludedActorSqlLines` on `actor_id::text`.

## Reading the numbers

- The `Who paid us` overview shows subscription events for trials, first and recurring payments, and cancellations. `Details` contains Subscription events, the provider breakdown, Paying accounts, and Payment import status.
- Each Paying accounts bar deduplicates verified payers across selected stores over its UTC dates. Stripe links positive subscription payments to durable customer accounts. Apple uses transaction-specific renewal or resubscription facts. Google Play counts a processed subscription charge when the same account has an order-specific renewal fact and an attachment recorded before the charge without conflicting ownership evidence. Mobile coverage is partial. Erased accounts and other unprovable historical attributions leave coverage incomplete because eligibility cannot be verified. An incomplete bucket shows the verified count when one exists, otherwise it is unavailable.
- A person is an `actor_id` of `analytics.product_events_resolved`, so a guest and the account it became are one person, and an `actor_id` is not always an account id.
- [Account deletion](../apps/backend/src/auth/accountDeletion.ts) anonymizes analytics rows onto a per-deletion pseudonym, so a deleted person's history keeps counting as a `(no email)` actor whose raw UUID the user filter and tooltips show; `identity_state = 'anonymized'` is the handle for filtering it out. An account deleted before it had analytics history is absent everywhere, and an actor is who the events resolve to now, not a durable review author, so do not reconcile totals against `content.review_events`.
- Review days are `occurred_at`: the client clock inside a 30-day window ending at a server anchor, the anchor outside it ([`reviewAnswers.ts`](../apps/backend/src/productAnalytics/serverFacts/reviewAnswers.ts)). Offline, imported or guest-merged history older than 30 days therefore lands on its sync day, and a bulk review-history import shows as a one-day spike on the importing device's platform ([`reviewHistory.ts`](../apps/backend/src/sync/replication/reviewHistory.ts)).
- `card_created` and `deck_created` carry a platform only from the day their producer began resolving it; NULL before that is missing attribution, permanently, because no table kept the creating replica.

## Self-hosted deploy

For the first `admin.<domain>` rollout, use this exact order:

1. Set `ADMIN_EMAILS` in root `.env` for the initial bootstrap.
2. Run `bash scripts/cloudflare/setup-admin-domain.sh --domain <domain>` when the admin certificate does not exist yet.
3. Run `bash scripts/setup/setup-github.sh` so GitHub Actions picks up the admin certificate ARN and the initial bootstrap admin list.
4. Deploy normally.
5. Run `bash scripts/cloudflare/setup-dns.sh --stack-name <stack-name> --domain <domain>` after the stack exposes `AdminCustomDomainTarget`.
6. Run `bash scripts/checks/check-public-endpoints.sh --stack-name <stack-name>` after the DNS change.
7. Open `https://admin.<domain>`, sign in with the existing Cognito email, and confirm that `https://admin.<domain>/analytics/general` loads.

A release workflow that started before `CDK_ADMIN_CERTIFICATE_ARN_US_EAST_1` or `CDK_ADMIN_EMAILS` existed in GitHub does not see them: finish the setup, then deploy again or rerun it. Serve the app only on the hosts its [hosting contract](../apps/admin/README.md#hosting-contract) allows.

## Manual smoke checklist

Run it locally with `make local-admin` on `http://localhost:3001` before merge; the `200`, login-redirect and non-admin checks apply only to the deployed host. A look at production after deploy is an optional final check. Each group links the code that defines the expected result.

### Access ([`authz.ts`](../apps/backend/src/admin/authz.ts), [`routing.ts`](../apps/admin/src/routing.ts))

- `https://admin.<domain>` returns `200`; signed out, it redirects to login; a signed-in non-admin sees the access-denied page.
- As an admin, open `/`: it lands on `/analytics/level-1-metrics`, and Back does not return to `/`.
- Network traces show `POST /v1/admin/reports/query` for report SQL and one annotation list request across report navigation and range changes. Backend logs show no writes through the reporting path.

### Chart annotations

- On a writable local instance with no annotations, open **Chart annotations** and check the empty state. Add a note with a UTC timestamp including milliseconds, an optional HTTP(S) source URL, and two chart targets.
- Open a matching chart, check the marker and key, and select a range that excludes the timestamp. On the combined **Who saw us** chart, a note with several visible targets appears once and disappears when none of its targets are selected.
- Edit the label and targets, leaving the timestamp field untouched. Reopen the form to verify precision, check the new assignments, then cancel and confirm deletion in separate attempts. Reload the page to verify the deletion persisted.

### Level 1 metrics ([area](../apps/admin/src/reports/levelOneMetrics/LevelOneMetricsArea.tsx), [periods](../apps/admin/src/reports/levelOneMetrics/reportPeriod.ts))

- Open a bare Level 1 metrics URL and check that it gains `from`, `to` and `period=week`. The first-launch funnel and the four other charts appear in one column on a narrow viewport.
- Switch `Group by` through Days, Weeks and Months: every chart regroups, edge buckets name only the selected days, the bucket holding today is in progress, and a people count in a week or month is less than or equal to the sum of its Days bars.
- On the `Who opened the app` Details page, the platform, country, app interface language, sign-in state and app version breakdown bars each sum to the headline count for the same bucket. In the device chart's data table, verify that a person who opened the app on two device categories in one bucket counts once in each device column. Both the `Level 1 metrics` tab and `← Level 1 metrics` return with the same range and `Group by`.
- On the `Who studied` Details page, the platform, country, app interface language, sign-in state and app version people breakdown bars each sum to the headline count for the same bucket. Every `Review events by person` bar totals the same as the `Review events by platform` bar for the same bucket.
- In the `Who studied by device` data table, compare each device column with the number of distinct people who answered reviews on that device category in the same bucket with the same filters. A person who studied on two device categories in that bucket counts once in each device column and once in the headline. In the `Review events by device` data table, compare against the number of answered reviews on each device category.
- On both Details pages, each device chart follows its platform chart in reading order at wide and narrow widths. With only Web selected in Platform, the device charts and tables show only Web device categories. Browser history with missing or unsupported device class appears under Web · Unknown device. Native records with missing or unsupported device details appear under Unknown.
- `Who saw us` `Details` opens a picker of `Web engaged`, `App Store` and `Google Play` beside an inactive `MCP`; each opens a page with only that series' chart and its own breakdowns, every country, territory, source type, landing page type, device, traffic source, browser language, browser locale, referrer site and UTM campaign breakdown bar sums to that chart's bar for the same bucket, and both its back link and the `Level 1 metrics` tab keep the range and `Group by`.
- On the `Web engaged` page, each by-page bar sums to its type's visitors in `Web engaged visitors by landing page type`, inside Other when that type is outside the chart's top five. With the historical annotations imported, the dashed `2026-10-19 21:06 UTC` engaged-rule marker shows on every chart of the page when the range includes it, under every `Group by`.
- On the `Web engaged` page, the `Device`, `Traffic source`, `Country`, `Browser language` and `Landing page type` filters narrow every chart and table; with `Device` = mobile, every bar of the page's `Who saw us` chart equals the mobile segment of `Web engaged visitors by device` for the same bucket, and the filters survive a reload.
- At the bottom of the `Web engaged` page, under `Engaged vs all web traffic` ([query](../apps/admin/src/reports/whoSawUs/webTrafficCategoriesQuery.ts)), every bar's four segments sum to its tooltip `Total`, `Engaged` equals the `Web engaged` chart's bar for the same bucket, and `Engaged` + `Not engaged` is at most the `Total`.
- In the same group, every point of both `Engaged share` lines is between 0% and 100% and equals that bucket's `Engaged` ÷ its denominator in `Web visitors by traffic category`, and `Of visitors after filters` is at least `Of all traffic`.
- On the `App Store` page, `Product pages` opens `/analytics/level-1-metrics/who-saw-us/app-store/product-pages` with the same selection ([query](../apps/admin/src/reports/appStoreProductPages/query.ts)): `Listing` lists every page title Apple reported and survives a reload, `Group by` offers Weeks and Months only, a range cutting a period shows only whole periods and names them, each listing number and its coverage line match a hand-written read-only query, and a period without a published number is a gap, not 0; one past Apple's newest delivered detailed report reads `Not arrived yet` and is left out of the coverage line, which says so.
- Hover and keyboard-focus a bucket on every chart, and open every data table. On `Who saw us`, the tooltip lists every series with each store's state; recent store segments are faded as not final, and a store bucket past that store's newest delivered day reads `Not arrived yet` rather than `No data`. On a `Who saw us` dataset page the series chart's tooltip has no `Total`, and the App Store page marks its chart and breakdown bars the same way.
- Change the selection around one complete day: nobody already counted turns new in `Who opened the app` or `Who studied`.
- Pick only iOS in `Platform`: `Who opened the app` and `Who studied` shrink without anyone turning new, the listed sum checks still pass and the device tables match the filtered counts, `Who paid us` and its provider breakdown keep only Apple, `Who saw us` draws only App Store, and the selection survives a reload and every move between Level 1 pages, the `Who saw us` dataset pages included; with only `Agent API` and `Unresolved`, `Who saw us` says no series exists instead of drawing one.
- Pick one version in `App version`, whose options list the range's versions newest first: `Who opened the app` and `Who studied` shrink without anyone turning new, the listed sum checks still pass and the device tables match the filtered counts, `Who paid us` and `Who saw us` keep their bars and say `Not filtered by app version`, and the selection survives a reload and every move between Level 1 pages.
- Pick only `Watch` in `Device`: `Who opened the app` and `Who studied` shrink to watch use without anyone turning new, the listed sum checks still pass and the device tables match the filtered counts, `Who paid us` and `Who saw us` keep their bars and say `Not filtered by device`, and the selection survives a reload and every move between Level 1 pages.
- Select early retained history and today alone: days before coverage are unavailable rather than zero, and today is in progress.
- An upgraded guest counts once per bucket, and AI chat alone does not count in `Who studied`.
- On the `Who paid us` overview, keyboard-focus a subscription event bucket and check the A/B comparison details. At a wide viewport with the default filters, check that its plot is the same height as the neighboring chart.
- Open `Who paid us` `Details` with a date range, grouping and platform selected. Check that the selection carries over and Paying accounts has its own chart with keyboard-accessible buckets. Change the platform and check that Paying accounts makes one request, the other sections share one event request, and Payment import status lists all sources. Reconcile event tooltips and provider counts against provider UTC times. Check Google free-root and first-positive `..0` chains, refunded charges, and Stripe invoices with several payments. [Read-only SSM workflow](analytics-db-access.md#manual-local-workflow) · [Native billing history](billing-history.md)
- Select today alone on `Who paid us`: known payments stay visible in progress, a failed Google inventory shows its sanitized failure in the Details page's `Payment import status`, missing Apple history is unavailable, and Stripe proves zero only for fully covered days. Sales by an admin or an excluded actor do not count, nor do sandbox and gifts; an unlinked subject's do, and erasure alone never drops a sale.
- On `Who paid us`, red [cancellation](../apps/admin/src/reports/whoPaidUs/cancellationsSql.ts) bars hang below zero under positive axis labels, read `—` for a bar wholly before 2026-10-05, and each tooltip splits them into trial and paid with survey reasons; a failed charge never counts as one.
- `All time` reaches the earliest counted native financial event even when it predates every other history.
- Change the range while loading, or retry a failed chart: the other charts and the date controls keep working.

### General and the shared filters ([dashboard](../apps/admin/src/dashboard/AdminDashboard.tsx), [filter model](../apps/admin/src/filters/analyticsFilters.ts))

- `/analytics/general` renders each chart in the [dashboard](../apps/admin/src/dashboard/AdminDashboard.tsx).
- `Catalog deck installs` is empty or nearly empty on production ([why](../apps/admin/src/reports/catalogInstalls/query.ts)); selecting a device platform drops its older, platform-less installs, and hovering a segment names the deck slug.
- `Home Screen widgets`: no day of the people chart exceeds the people with any placement report; each taps bar's sizes sum to its `All taps`; return points stay within 0–100%, and today and the 7 days before it have none; in `By widget kind`, no kind's placed people exceed the people chart's last day, and the kinds' taps sum to the taps chart's.
- `Browser checks`: each required bar's flag-set segments sum to its tooltip's `Check required`; the summary cards equal the sums of the daily tooltips; only the date range changes its numbers.
- `Personal feedback`: select a partial week and check both submission totals and the unique-person reply rate against [the report query](../apps/admin/src/reports/personalFeedback/query.ts). Hover or focus a week with no showings and verify the rate displays as a dash. Other filters leave the chart alone.
- The default range is the one [`buildAnalyticsAreaDefaultDateRange`](../apps/admin/src/filters/analyticsFiltersUrl.ts) returns, and the picker widens back to the earliest selectable day; over days only the deck funnel carries, General shows an empty tail.
- Every filter popup names what it filters and how; the date popup's second click applies the range; a threshold such as `1.5` stays named as not applied.
- A burst of filter clicks shows `Updating` at once, keeps the controls live and ends in one reload; `Reset all` restores the default range and clears every other filter.
- Pick one connection country and one app interface language: the user-filtered General charts and the Audience denominator narrow, and both filters survive a reload.
- A filter that empties a chart removes no user or deck from the options and changes nobody's colour.
- Copy the URL after a few filter clicks and open it in a new tab: the same selection and numbers reopen.
- On the analytics areas, emails appear only in the user filter popup, tooltips and the `Who studied` `Review events by person` key, which names a person by account email or `(no email)` and the start of their id. A ⌘/Ctrl-click or middle click on a `Study vs AI` dot, a user option's `Open` link or a named key entry opens the user page in a new tab, and a plain click opens it in the same tab; the key opens it on the Activity tab.

### Journeys ([`FunnelsArea.tsx`](../apps/admin/src/reports/funnels/FunnelsArea.tsx))

- Open a bare `Journeys` or Details URL and check that it gains `from` and `to` for the `Last 130 days` preset, clamped to available dates. `Reset all` restores that range.
- On `Journeys`, `First launch` spans the full width below the shared filters: date range, `Compare with`, client platform, connection country and app interface language. `Retention` and the remaining funnels follow in two columns, or one column on a narrow viewport. Only `Retention` and `First launch` have an enabled `Details` button. A ⚠ beside a card's title appears only while a selected range triggers its caveat, such as a range starting before that funnel's first counted day, and shows the caveat on hover or click; a failed query stays inline with `Retry`.
- `First launch` `Details` opens `/analytics/journeys/first-launch`: the same chart top-left, then one chart per platform, connection country, app interface language, sign-in state and app version, whose groups' first steps sum to the main chart's. A step click re-bases every chart, and `← Journeys` returns with the same filters and anchors. With `Compare with`, each group draws a solid A bar beside a lighter B bar, and hovering a step lists every group's A and B shares and their change.
- An old `/analytics/funnels` or `/analytics/funnels/first-launch` link lands on the matching `/analytics/journeys` page with its query string, and an old `/analytics/level-1-metrics/who-came-back` link on `/analytics/journeys/retention` with its query string.
- On `Retention` ([query](../apps/admin/src/reports/retentionCurve/query.ts)), a client platform, connection country or app interface language narrows the cohort by first use and shrinks `Cohort`, while day-N activity still counts on any platform; `Compare with` draws a lighter curve B, and the tiles, tooltip and data table show A and B.
- `Retention` `Details` opens `/analytics/journeys/retention`: the same card, then `Retention curve by days: opened the app` on the same filters and comparison, then `Retention by first-use cohort: W1 and W4` and its breakdowns under the page's own `Group by` (Weeks by default), which survives a reload. Changing any filter but the date range leaves the W1/W4 charts unchanged, and `← Journeys` returns with the same filters and anchors.
- Both curves show D0 at 100% for a non-empty cohort and every point at most 100%; eligible never grows with N, a day with nobody eligible is unavailable rather than 0%, and the data table matches the tooltip and the D1, D7 and D30 tiles.
- `Retention by first-use cohort: W1 and W4` shows recent cohorts as unavailable, an older cohort still counts returns after the selection end, an empty matured cohort has no rate, and one with no returns shows 0% with exact counts.
- Pick a `Compare with` range: every card draws A and B side by side, the key names both with their dates, hovering a bar gives that range's own shares, an empty or maturing range is named by a ⚠ beside the card title, and the comparison survives a reload and clears with `Clear comparison` or `Reset all`.
- On `Blog article to platform choice` ([query](../apps/admin/src/reports/blogFunnels/platformChoiceQuery.ts)), after an article and the home page, hovering a store badge until its QR code shows counts at `Platform hovered or clicked` but not at `Platform clicked`, and a web app click counts at both.
- On `Deck click to activation` ([query](../apps/admin/src/reports/catalogInstallFunnel/query.ts)), each first-ever eligible identified clicker enters once; only a server installation of the clicked package within 24 hours advances, and activation requires a persisted review after that installation within the same 24 hours from the click. A guest installation linked by the original visitor id counts, and a click with no later observation remains in the denominator.
- A recent click cohort visibly remains maturing; follow-up after the range end still counts. Seven-day any-card study has its own fully observed click-cohort denominator and maturing count. Independent traffic, cookieless visitor-days and all-platform server installers appear only as coverage counts, without conversion ratios. Changing client platform narrows the acquisition cohort and all its outcomes.

### Review prompts ([config](../apps/backend/src/reviewPrompts/reviewPromptConfig.ts), [definitions](../apps/admin/src/reports/reviewPrompts/reviewPromptDefinitions.ts), [showings](../apps/admin/src/reports/reviewPrompts/showingsSql.ts), [Details steps](../apps/admin/src/reports/reviewPrompts/detailsQuery.ts))

- `Review prompts` is the third tab: one table row per prompt in the config's `order` under a bar of date range, client platform, app version, connection country and app interface language, each row with a `Details` button.
- Columns: `Details`, prompt, Shown, Acted, Gone, platforms, one per config condition (`—` when unset; `Off` or `Not in order`, listed last, when it never appears) and the rule fixed in code; the config `version` sits under the table, which scrolls sideways on a narrow screen. Acted and Gone are each at most Shown, every Acted number has an `(i)` with its rule, and `Store rating requested` shows `—` for Acted with an `(i)` naming why.
- A ⚠ beside a prompt appears only while the selection triggers it: a range starting before the day a selected platform first reported it, a selected platform with no report yet, naming the latest mobile app version in use there, Web selected on `Automatic feedback`, or showings still inside their Gone or Acted window.
- Pick only Web: the notifications pre-prompt and rating request rows read 0 with no ⚠, and the Journeys and General tabs keep the same selection.
- A row's `Details` opens `/analytics/review-prompts/<prompt>`, whose bar adds `Compare with`: the prompt's funnel counting showings, its first step the table's Shown and, on `Automatic feedback` and the `Hard` reminder, its last step the table's Acted; then one chart per platform, app version, showing number, sign-in state, connection country and app interface language, whose groups' first steps sum to the main chart's; then showings by outcome, with Weeks selected by default. Change Group by to Days or Months and reload to verify the URL keeps it. The outcomes add up to the showings in each bucket.
- A step click re-bases every funnel chart on the page and survives a reload; `← Review prompts` and the tab return to the table with the same filters, and `Web mobile-app promo` always shows its `same account` ⚠.

### Audience ([query](../apps/admin/src/reports/audience/query.ts), [section](../apps/admin/src/reports/audience/AudienceSection.tsx))

- Set `Cards answered` to 1: the denominator drops to the people who also answered a card.
- Apply a user, platform and new/returning filter: the denominator and distributions reload, and General keeps its charts when you switch back.
- For one identified retained sample batch, compare its installation, platform and server-received timestamp with the observation endpoint; its country/language pairs come from that batch only.
- Select a range with no retained samples, one older than 90 days, and an empty cohort: coverage is unknown, the unavailable-history notice shows, and nothing invents a historical country.
- A person with several countries or languages counts once in the denominator and in several buckets; known plus unknown coverage equals the denominator.
- Agent-only activity stays labelled separately with unknown geography, and an older client without an event UI locale stays unknown.

### Users and Events ([Users](../apps/admin/src/users/UsersPage.tsx), [user page](../apps/admin/src/users/userPage/UserPage.tsx), [Events](../apps/admin/src/events/EventsPage.tsx))

- `Users` opens newest first without waiting for its filter options; a column filter, a sort and Next each reload from the server and survive a reload; a row's ID or email opens that person's page.
- The four tabs switch without reloading one already opened; a chat opens on its own URL that Back leaves, and `← Users` returns to the list as it was left.
- On a user page, a filter, sort or Next on Activity, Cards, the Chats list or a device list reloads only that table; a Cards text filter matches past the cut preview; a device list reopens as left after a reload; the Users access columns match the profile's `Current access`.
- A user page's `Home Screen widgets` lists one row per installation and widget kind with any widget placement report or tap: the latest counts by size with their `Reported` time (empty for a kind never reported), and the tap count with `Last tap`.
- `Events` opens newest first by `occurred_at`; filters, sort and Next reload from the server and survive a reload; an event ID opens its page, whose user IDs open user pages, and `← Events` returns as left; an event name in a user's Activity tab opens the same event page.
