# Apple subscriptions

Catalog and review-material preparation do not submit a subscription or release an app.
The ordinary iOS purchase offer follows the [paid-access contract](premium-entitlements.md).
Build dispatch, App Review submission, and publication remain separate authorization gates.

[Subscription store metadata](subscription-store-metadata.md) owns product identity and the Apple
subscription and group locale inputs. [Premium offer](premium-offer.md) owns price, trial,
allowance, and the completed early-user lifetime gift. Use the
[review notes for the selected product and sale terms](subscription-store-metadata.md).

Regional changes to an existing subscription follow the
[native-store pricing runbook](regional-subscription-pricing-stores.md), including
baseline capture, subscriber effects and readback.

For `styles_lifetime`, use the [one-time purchase procedure](#one-time-styles-purchase).
It has its own prices, localizations and review materials. In builds with both products,
use Settings → Premium for the Subscription entry points below. Changing a color starts
a preview. Choosing to keep it opens the one-time offer with a separate Premium option.

## Backend sources

[Routes](../apps/backend/src/routes/appleBilling.ts) (including the transaction `intent` contract),
[provider](../apps/backend/src/billing/apple/), and on iOS the
[StoreKit service](../apps/ios/Flashcards/Flashcards/Premium/AppleSubscriptionService.swift).

## Annual subscription

Use the [annual preflight](regional-subscription-pricing-stores.md#annual-catalog-preflight)
and the [annual draft](subscription-store-metadata/annual.md). Verify the app, bundle,
existing group, level and monthly product against the
[identity table](subscription-store-metadata.md#app-store-connect). Resolve the annual
resource ID by exact product ID, including on retries. Stop on collisions. Configure
only the annual draft, with `ONE_YEAR`, Family Sharing off, level 1, and one
`FREE_TRIAL` of `ONE_WEEK` per intended storefront. Check every localization, price,
trial and availability by fresh reads. Compare group names without writing them.
Keep the product off sale through review until the authorized release.

At [public cutover](subscription-store-metadata.md#public-cutover), verify the
[monthly release copy](subscription-store-metadata/release.md#app-store-connect-texts)
and retire monthly introductory offers for new purchases only. Check both current
and scheduled introductions in every storefront, accounting for effective times.
Confirm existing trials continue. Check annual availability, full-year charge and
group eligibility separately. Do not edit monthly prices, reorder levels or replace
the group.

## Configure the catalog after merge

The initial writer and price fallback below apply only to an original monthly-only
draft. Never run them against the approved catalog or for the annual release.

1. Wait until the catalog patch has been reviewed, merged into `main`, and passed
   `Repository static checks`. Run from that clean committed checkout with Node 24.
   Do not run this operation from CI or concurrently with edits in App Store Connect.
2. Use the existing [App Store Connect credentials](xcode-cloud-data-access.md#required-local-secrets)
   in the main checkout. The [shared client](../scripts/ios/app-store-connect-client.mts)
   finds them from a worktree. Catalog operations use `APP_STORE_CONNECT_*`, not the
   separate In-App Purchase signing key. Keep private keys and JWTs out of reports.
3. Read the current state of `premium_monthly`. For a localization rollout, open the product
   and Premium group localization pickers in App Store Connect without saving. Confirm
   Odia (`or-IN`) is available in both and record the result before applying the locale inputs.
4. For the current `APPROVED` product, use an authorized localization-only path. Save only the
   intended product and group texts for the [active terms](subscription-store-metadata.md).
   Read back both sets of saved localizations and compare them with those inputs.
5. For initial catalog setup or an unsubmitted draft (`MISSING_METADATA` or `READY_TO_SUBMIT`),
   execute the reviewed source:

   ```bash
   node scripts/ios/configure-apple-subscription.mts --apply
   ```

   The [writer](../scripts/ios/configure-apple-subscription.mts) creates what is missing,
   updates localized text to the canonical metadata, and sets prices, trials and availability
   for every storefront Apple returns. A changed territory inventory stops the run for
   explicit catalog correction.
6. For the draft writer, keep the final `apple_subscription_catalog_readback` output as the
   operational record.
   Confirm the public IDs match
   [the metadata configuration table](subscription-store-metadata.md#app-store-connect).
   Keep user, sandbox-account, and transaction data out of that file.

## Required readback

The writer finishes only when fresh API reads match everything it expects, and stops on any
identity, duration, family-sharing, state, price, trial or availability drift and on any unexpected
or missing locale; it never overwrites commercial drift automatically and never submits for review.

A merged script is not evidence that any Apple product exists. A partial or failed run is
not catalog completion. Product visibility in sandbox is a later operational check; do not
submit for review to make a sandbox lookup work.

## Failures and repeat runs

Inspect a reported drift before deciding whether a separate correction is authorized. If creation
fails or its result is uncertain, inspect the observed resource IDs it reports and the original API
error, then rerun with the same reviewed inputs: matching resources are reused, so completed steps
do not create duplicates. A readback error also stops the run; inspect Apple before trying again.

For a permission or agreement error, retain the exact HTTP status and Apple's error response
without credentials. Check the account's catalog permissions and active paid agreement. Use
App Store Connect for supported manual correction if API access cannot perform the operation;
do not rotate unrelated credentials. Repeat the required readback after any console changes.

## Initial-price console fallback

Resolve `<subscriptionGroupId>` and `<subscriptionId>` from the configured app's catalog, matching product `premium_monthly`, before using the console/API procedures below.

If Apple's initial subscription-price POST returns HTTP 409, first read the product's
prices again. For a product still without its first price, open App Store Connect →
app `APP_STORE_CONNECT_APP_ID` → Subscriptions → Premium group `<subscriptionGroupId>` → subscription `<subscriptionId>`.
Set the initial USA price to USD 6.99 and apply Apple's equalized prices to all supported
territories. Save without submitting for review. Rerun the catalog writer from the reviewed
checkout for API readback and remaining trial/localization configuration. If any existing
price differs, stop for an explicit commercial correction instead of overwriting it.

## Deploy and verify HTTP access

1. Preserve the existing Secrets Manager secret
   `flashcards-open-source-app/apple-in-app-purchase` in `eu-central-1`. Its JSON contains
   `privateKey`, `keyId`, and `issuerId`. `CDK_APPLE_IAP_SECRET_ARN` is already configured
   as a GitHub repository variable; verify its ARN privately without printing the secret.
   Do not create another key, secret, group, or subscription. The catalog uses separate
   App Store Connect credentials.
2. Require green `Repository static checks`, merge the reviewed patch to `main`, then wait
   for `AWS/Web Release` deployment and all selected smokes under [release gates](release-gates.md).
   Both context-generation steps must receive `CDK_CONTEXT_APPLE_IAP_SECRET_ARN`. Read back
   the HTTP Lambda and deterministic store-analytics importer’s `APPLE_IAP_SECRET_ARN` and
   read grants; other workers must have neither. Native import operations are in
   [billing history](billing-history.md#apple-collection-and-backfill).
   No local AWS build or deploy is part of this procedure.
3. With an ordinary mobile guest credential, call
   `GET https://api.flashcards-open-source-app.com/v1/billing/apple/account` twice. Require
   HTTP 200 and the same UUID `appAccountToken`. Repeat with a linked account; each identity
   must receive its own token. Keep authorization headers and returned tokens private.
4. Without a credential, account and transaction requests must fail authentication.
   A valid machine `ApiKey` must be refused. Session-cookie transaction POSTs must still
   require the allowed browser origin and matching CSRF token. Guest/Bearer transport must
   work without browser headers. An invalid transaction object must return 400, an object
   over 262,144 bytes 413, and a forged JWS a non-success response without changing access.
5. POST `{"signedPayload":"invalid"}` to `/v1/billing/apple/notifications` with no
   cookie, Authorization, Origin, or CSRF headers. Require a non-success Apple error rather
   than an account-authentication error. Valid signed delivery is verified below. Record
   only status, error code, request ID, deployment SHA, and UTC time in shared evidence.

## Configure and verify Notification V2

1. After the deployment is healthy, open App Store Connect → app `APP_STORE_CONNECT_APP_ID` → App
   Information → App Store Server Notifications. Set **both Production and Sandbox** URLs
   to `https://api.flashcards-open-source-app.com/v1/billing/apple/notifications`, select
   **Version 2**, and save. Read both fields back. Follow Apple's
   [URL configuration procedure](https://developer.apple.com/help/app-store-connect/configure-in-app-purchase-settings/enter-server-urls-for-app-store-server-notifications).
2. In a trusted operator session with the backend's pinned dependencies and AWS profile
   `flashcards-open-source-app`, retrieve that existing secret into process memory using
   `SecretsManagerClient` / `GetSecretValueCommand`; parse it with `parseAppleSigningSecret`.
   Never print the AWS response, key, JWT, signed payload, or full Apple response.
3. For each of `Environment.SANDBOX` and `Environment.PRODUCTION`, construct the official
   `AppStoreServerAPIClient(privateKey, keyId, issuerId, appleBundleId, environment)`.
   Call `requestTestNotification()` once and retain its `testNotificationToken` privately.
   No purchase is needed for `TEST`. Check delivery using
   `getTestNotificationStatus(testNotificationToken)` on that same client. If pending,
   repeat the status read at 10-second intervals for up to two minutes; stop and investigate
   if there is still no successful attempt. Do not repeatedly request new notifications.
4. Require a `sendAttempts` entry whose `sendAttemptResult` is `SUCCESS`. Keep only
   environment, `attemptDate`, and `sendAttemptResult` from the
   [SDK response](https://github.com/apple/app-store-server-library-node/blob/v3.1.0/models/CheckTestNotificationResponse.ts)
   in shared evidence. The response also contains a sensitive `signedPayload`; keep it in
   memory only. For duplicate-delivery verification, POST that exact payload twice to the
   notification URL without browser credentials and require HTTP 200 both times.
5. For database readback, use the existing `backend_app` role: `reporting_readonly`
   intentionally cannot read `billing.provider_events`, even when payload columns are
   omitted. With AWS profile `flashcards-open-source-app` in `eu-central-1`, read the current
   `FlashcardsOpenSourceApp` stack outputs `AnalyticsSsmInstanceId`, `DbEndpoint`, and
   `BackendDbSecretArn` using `cloudformation describe-stacks`. Open the
   [SSM port-forward](analytics-db-access.md#operator-path-ssm-port-forwarding) to that
   endpoint; do not reuse an old instance ID. Retrieve `BackendDbSecretArn` with
   `SecretsManagerClient` / `GetSecretValueCommand` into process memory and use its
   `username` (`backend_app`) and `password` to connect to database `flashcards` at
   `127.0.0.1:15432` with TLS (`sslmode=require`). This requires operator IAM access to
   that secret as well as the documented SSM permissions. Do not print credentials or put
   them in command arguments. The analytics access helper retrieves the reporting secret
   and must not be used for this connection. Keep the reporting-role restrictions unchanged.
6. On that connection, run only the following explicit read-only transaction, replacing
   the UUID placeholders with the notification UUIDs from the verified signed payloads:

   ```sql
   BEGIN READ ONLY;
   SELECT event_id, event_type, environment, received_at, processed_at,
          processing_error IS NULL AS processing_succeeded
   FROM billing.provider_events
   WHERE provider = 'apple' AND event_type = 'TEST'
     AND event_id IN ('<sandbox-notification-uuid>', '<production-notification-uuid>');
   ROLLBACK;
   ```

   Require one row per notification UUID, the matching environment, non-null `processed_at`,
   and `processing_succeeded = true`. Select neither `payload` nor `payload_raw`.
   Close the database connection and terminate the tunnel with `aws ssm terminate-session`
   using the session ID and the same AWS profile/region, including after a failed readback.
   Inspect failures in the exact backend Lambda log group using request IDs and sanitized
   codes. A failed delivery or persistence operation must remain non-success so Apple can
   retry. Record no success until the Apple delivery result and database readback agree.

## Ordinary iOS purchase acceptance

Apply the [automation marker](ios-ci-cd.md#automation-marker) before every Apple test.
Run these steps after the iOS offer and these materials are merged to `main` with green
`Repository static checks`, using a separately authorized TestFlight build and a real
Apple sandbox account. Local StoreKit configuration transactions are insufficient.
Static CI does not compile Swift or prove StoreKit acceptance. Record unrun checks as
pending. This procedure does not authorize Xcode Cloud dispatch or app/product submission.

### Before public cutover

For a separately authorized **TestFlight Internal Only** Release archive, add
`'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) NIBOMO_TESTFLIGHT_SANDBOX_OFFERS'`
to that one `xcodebuild archive` invocation. Verify the app's Swift compiler flags in
the archive log. Distribute with [TestFlight Internal Only](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases)
and verify the Internal indicator in App Store Connect. Never promote or re-export
this archive for App Review or sale. Keep shared settings and release workflows
unchanged. Build a separate release candidate without the flag.

On the official backend, record the SHA, build number and `apple_subscription`
log for `offer_app_transaction_verified` with environment `Sandbox` at offer load
and again at checkout. An unavailable, unverified or non-sandbox app transaction
blocks the opted-in Premium quote. Stop if evidence is missing. For a free guest,
require the [new offer](premium-offer.md#price-and-products) with 100 messages,
then verify the synced allowance after purchase. Use a trial-ineligible tester
for immediate monthly payment while the live monthly trial remains available.

Check an unflagged Release build separately without purchasing. It should show
the existing monthly offer and 1,000 messages before cutover, then follow the
server's new offer after cutover. Debug keeps its separate launch environment
opt-in, `NIBOMO_SANDBOX_OFFERS=1`.

### Purchase checks

1. As a free user, open Settings → Premium. Also change a style setting and choose
   Premium from the one-time offer when keeping the preview. Check localized totals,
   periods, trial eligibility, first charge, automatic renewal terms, Privacy Policy,
   Apple's Standard EULA and Close. On new terms check annual selection by default,
   monthly selection after refresh, and a missing product with the other still usable.
   Use eligible and ineligible accounts. Verify the period against StoreKit.
   Purchase must not depend on Settings → Tests or a sandbox-only entry.
2. With separate free guests, purchase annual with and without a trial and monthly
   with immediate payment using each guest's `appAccountToken`. Check the protected
   monthly trial and renewal separately, including the original allowance on Restore.
   Submit the verified StoreKit transaction JWS to `POST /v1/billing/apple/transactions` as
   `{"signedTransaction":"<private JWS>","intent":"explicit"}`. Require HTTP 200 with `{"attached":true}`
   before finishing the transaction and a sync-confirmed premium rank of 20 with
   Apple's actual trial state before dismissing the sheet. It must return to its source
   once, without moving tabs or recreating the navigation stack. Closing, swiping away,
   or cancelling Apple's purchase dialog must preserve the originating screen.
3. Trigger the free-user AI quota sheet; it must expose the same ordinary purchase flow.
   The own-OpenAI-key alternative belongs only to the AI quota sheet, and using a key
   must not unlock custom styles. A paid or lifetime quota refusal must not offer
   an upgrade to the same allowance. Preserve the AI draft and transcript after close,
   cancellation, or a newly confirmed entitlement; no close or access callback may
   automatically send another billable turn. A pending style change may continue
   once only after its request receives confirmed access for the same account.
4. In the ordinary offer and Settings → Premium, use **Restore purchases** and
   **Manage subscription**. Check immediate progress, retryable failures, and return to
   the source screen. Retry the same transaction and restore repeatedly without duplicate
   purchases. Restore into a second authenticated test account B with `intent: "explicit"`
   and confirm ownership follows the deliberate restore after both accounts sync. An
   ordinary foreground reconciliation must not transfer another account's purchase.
   After buying as A and restoring as B, return to A and replay current, unfinished, and
   renewal/update transactions with `intent: "passive"`; B must retain ownership even
   though the verified transaction still carries A's original account token. Sync both
   accounts: A loses subscription access and B retains it, subject to any separate
   purchases or lifetime grants. Explicit Restore on A must move ownership back to A.
   Repeat passive replay alongside an explicit Restore: the explicit operation must
   still reach the server and determine ownership.
5. Exercise a pending purchase and background/foreground transitions. After approval,
   the one transaction listener must attach, sync, and complete any still-open request
   once. Replace the app identity while a purchase or restore is in flight; old results
   and errors must not publish into the replacement account or complete its new sheet.
   Link a purchasing guest to an account and verify billing and access follow the
   existing guest-link lifecycle. On iPad, open two windows and confirm they share one
   transaction listener and processing operation; closing either window must not stop
   the other window's subscription runtime. Each sheet must return to its own screen.
6. Allow a sandbox renewal, disable auto-renew, then observe expiry. The signed notification
   must update the stored sandbox purchase and the next sync's entitlement. Cancellation
   keeps access until the paid-through date. Exercise a sandbox refund/revocation, then sync
   and confirm access ends. Repeat using a lifetime holder: effective rank 30 must
   survive purchase, expiry, and revocation. Settings must still show the verified
   active Apple purchase and its current period end while lifetime is effective.
   On the existing account deletion confirmation, verify the active-Apple warning
   states that deleting the account does not cancel its subscription.
7. Interrupt connectivity after Apple's purchase completes and before attachment is
   acknowledged. Reconnect and use Restore/retry; an unsuccessful attachment must not
   finish the transaction. If the backend reports 5xx, preserve the pending transaction
   and retry. Launch and foreground in airplane mode with and without an
   Apple purchase: ordinary offline study must remain usable without a technical-error
   sheet. Subscription Settings and the ordinary offer must expose reconciliation
   failures, with Restore/retry available when connectivity returns.
   Also exercise an empty product lookup and recovery through
   Retry. Failure details must remain visible, with no optimistic access grant.
8. Check long text, enlarged Dynamic Type, and an RTL language. Confirm new UI strings use
   the localized iOS app resources. Read only necessary billing metadata to confirm the
   sandbox environment, stable purchase identity, processed notifications, and expected entitlement. Keep
   test identities and transaction IDs private. Reports exclude sandbox from production
   revenue. Record build, device, language, outcome, and sanitized failure evidence.

If the selected account cannot reach an allowance refusal under the authorized
configuration, record that check as pending. This procedure neither changes the catalog nor grants new lifetime gifts.

## Prepare App Review materials

Use the existing [App Store Connect client and credentials](xcode-cloud-data-access.md#required-local-secrets)
from the reviewed checkout. Read fresh product, screenshot, and app-version state before writing.
An empty review note, missing screenshot, or `MISSING_METADATA` product state is an open
preparation gap; this checklist is not evidence that those gaps have been closed.

1. Capture a screenshot of the selected period from Settings → Premium in the
   accepted build, using a free guest without a lifetime gift. Wait for the real StoreKit
   product and price to load. Show the offer and purchase control clearly; keep account
   details and Apple's payment confirmation out of the image. Use a PNG or JPEG meeting
   Apple's [review screenshot requirements](https://developer.apple.com/help/app-store-connect/reference/in-app-purchases-and-subscriptions/in-app-purchase-information).
   Save build, device, locale, and capture time with the operational evidence. Until this
   image exists, leave screenshot preparation pending. Do not substitute a mockup,
   coming-soon screen, marketing composite, or a locally fabricated StoreKit price.
2. Read `GET /v1/subscriptions/<subscriptionId>` and confirm the intended product ID
   and group. Use the [input table](subscription-store-metadata.md) to select the
   matching file. Extract only the fenced text under **Canonical English App Review notes**,
   confirm it still matches the compiled offer and is at most 4000 characters, and JSON
   encode it as `reviewNote`. Send `PATCH /v1/subscriptions/<subscriptionId>` with
   `data.type: subscriptions`, `data.id: <subscriptionId>` (a string), and
   `data.attributes.reviewNote` containing that exact text. Send no other attributes.
   Read the subscription again and require an exact text match; a PATCH response alone
   is insufficient. Keep account credentials and unperformed testing claims out of notes.
3. Read `GET /v1/subscriptions/<subscriptionId>/appStoreReviewScreenshot` before reserving an
   asset. Reuse a matching completed asset. If an existing asset differs or an earlier
   upload is incomplete, inspect its ID and state before replacing or resuming it; do
   not blindly repeat creation after an uncertain response. Reserve a missing screenshot
   with `POST /v1/subscriptionAppStoreReviewScreenshots`: `data.type` is
   `subscriptionAppStoreReviewScreenshots`; `data.attributes` contains the actual
   `fileName` and integer byte `fileSize`; `data.relationships.subscription.data` is
   `{"type":"subscriptions","id":"<subscriptionId>"}`. Retain the returned screenshot ID.
4. Follow every returned `uploadOperations` entry: send exactly the file bytes identified
   by `offset` and `length` to its `url`, using its `method` and `requestHeaders`. Do not
   send the App Store Connect bearer token to upload URLs or log their signed query
   strings. After all parts succeed, `PATCH /v1/subscriptionAppStoreReviewScreenshots/{id}`
   with `data.type: subscriptionAppStoreReviewScreenshots`, that string `data.id`, and
   `data.attributes: {"uploaded":true,"sourceFileChecksum":"<whole-file MD5>"}`.
   This follows Apple's [asset upload procedure](https://developer.apple.com/documentation/appstoreconnectapi/uploading-assets-to-app-store-connect).
5. Read `GET /v1/subscriptionAppStoreReviewScreenshots/{id}` every 10 seconds for up to
   two minutes, requiring `assetDeliveryState.state: COMPLETE`; `UPLOAD_COMPLETE` alone
   is not completion.
   If it fails or remains pending, retain sanitized errors and stop without claiming
   readiness. Read the subscription's screenshot relationship again to confirm the
   same ID; verify filename, byte size, checksum, and the processed image in App Store
   Connect. If API access cannot complete the upload, use the subscription's App Review
   Information screenshot field in the console, then perform the same API readbacks.
   This review-only image is separate from the optional 1024-pixel promotional image;
   subscription promotion is outside this procedure.
6. For a new draft read `GET /v1/subscriptions/<subscriptionId>` again and require
   `state: READY_TO_SUBMIT`. For an approved product review the localization states
   and verify the existing subscription remains available.
   Recheck notes and screenshot plus the [catalog readback](#required-readback). If Apple
   still reports `MISSING_METADATA`, inspect the remaining fields in App Store Connect
   rather than treating a successful upload as product readiness. In Business, verify
   the Paid Apps Agreement is active and banking and required tax information are
   complete; record blockers without accepting agreements or changing financial details.
   Verify the app listing's Terms of Use and Privacy Policy using the canonical
   [app metadata and upload procedure](app-store-connect-metadata.md); subscription
   review notes do not replace those public listing fields.
7. Follow Apple's [submission procedure](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-in-app-purchase/).
   Verify the existing app, monthly and group approvals. Include the supporting
   version when the approved app cannot present annual. Include the group if still
   unapproved. Keep the candidate build, manual results, screenshot ID, notes, catalog
   readbacks and agreement readiness in the submission checklist. Preparation stops
   before Add for Review. Follow the [release runbook](release/README.md) for submission
   and publication.

## One-time styles purchase

The release owner prepares [one non-consumable](apple-styles-product.md) for iPhone,
iPad and Mac Catalyst. Leave both Premium products, their group, prices and trials untouched.
Never run the subscription writer for this product.

### Identify or create the product

1. Verify the Paid Apps Agreement, banking and tax readiness and match the configured app
   and bundle to the [product configuration](apple-styles-product.md#product-configuration).
   Use the [shared client](../scripts/ios/app-store-connect-client.mts) for v1 reads.
   It rejects v2 paths. Use a v2-capable App Store Connect API client for those requests.
2. Paginate `GET /v1/apps/{appId}/inAppPurchasesV2`, `GET /v1/apps/{appId}/subscriptionGroups`
   and each group's `GET /v1/subscriptionGroups/{groupId}/subscriptions`. Match `productId`
   across both catalogs. Stop on a subscription collision, a duplicate, a different type,
   Family Sharing or an agreement issue. Reuse an exact match by its Apple resource ID.
   Only configure an unsubmitted draft.
3. Only when absent, [create the purchase](https://developer.apple.com/documentation/appstoreconnectapi/post-v2-inapppurchases)
   with `POST /v2/inAppPurchases`. Set `data.type` to `inAppPurchases`, link
   `relationships.app.data` to the verified `apps` resource and use the table's
   `name`, `productId` and `inAppPurchaseType`. Leave Family Sharing off. Retain the
   returned `data.id` for `GET /v2/inAppPurchases/{id}` and all related writes.
   After an uncertain write, read back before retrying. Never recreate the product.
4. Compare the purchase's saved localizations with the
   [Store inputs](apple-styles-product.md#app-store-connect-texts). Check unsaved locales,
   including Odia (`or-IN`), in the in-app purchase language picker. Create missing rows
   via `POST /v1/inAppPurchaseLocalizations` with that purchase, `locale`, `name` and
   `description`. Reconcile unsupported locales or differing rows before proceeding.

### Prices and availability

1. Map Apple's current territories explicitly to the two-letter codes in
   [countries.json](../apps/backend/src/billing/regionalPricing/countries.json).
   Check availability separately. Record unsupported markets and stop on unknown codes
   or conflicting bands. Read any existing schedule before preparing changes.
2. Use the USA USD 9.99 **in-app purchase** price point and Apple's
   [equalized customer prices](https://developer.apple.com/help/app-store-connect/manage-in-app-purchases/set-a-price-for-an-in-app-purchase/)
   as the full local baseline. Keep automatic prices for `fullPriceCountries`. For
   `discountedCountries`, choose the allowed local point nearest half that baseline.
   Never halve an existing override. For example, a USD 9.99 equivalent gives a target
   of USD 4.995 and a deviation of −0.005 at USD 4.99.
3. Before saving, record each storefront, policy code and band, currency, baseline,
   target, selected amount and point ID, signed deviation, automatic or manual pricing,
   and the reason for each exception. Stop on missing points or conflicting prices.
   Set the supported territories via `POST /v1/inAppPurchaseAvailabilities` and the
   base price and manual overrides via `POST /v1/inAppPurchasePriceSchedules`.
   Reuse matching settings. Manual overrides need their own price checks when Apple
   changes equalizations.
4. Read the purchase and all pages of its localizations, available territories and
   automatic and manual prices again. Compare identity, type, Family Sharing, exact
   texts, country set, amounts, currencies, price points and effective dates against
   the preview. Resolve any discrepancy before treating the catalog as ready.

### First non-consumable review

Use the [automation marker](ios-ci-cd.md#automation-marker) before each Apple test.
On the new build, follow the [review note](apple-styles-product.md#canonical-english-app-review-notes)
with a free account that has no lifetime gift, active trial, subscription or styles purchase.
Verify both entry points and Restore. Check the labels against the build. Capture the
actual offer **after choosing to keep the changed color**, with the preview, localized
StoreKit price and one-time purchase button visible. Exclude account details and Apple's
payment dialog. Attach this [review screenshot](https://developer.apple.com/help/app-store-connect/reference/in-app-purchases-and-subscriptions/in-app-purchase-information)
to the purchase and save the exact note as `reviewNote`. Keep working account access
in the private App Review sign-in fields.

Read back the note, completed screenshot and `READY_TO_SUBMIT` (Ready to Submit) state.
Apple's [first purchase of this type](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-in-app-purchase/)
requires the product and a new app version with the supporting build in the same submission.
Stop preparation here. The [release runbook](release/README.md) governs submission and publication.

## Apple references

Request bodies follow Apple's
[App Store Connect OpenAPI specification](https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip)
and [subscription configuration guide](https://developer.apple.com/documentation/appstoreconnectapi/managing-auto-renewable-subscriptions).
The writer uses the documented v1 subscription availability API alongside the existing v1
client. Apple also documents
[subscription fields and limits](https://developer.apple.com/help/app-store-connect/reference/in-app-purchases-and-subscriptions/auto-renewable-subscription-information)
and [store localization support](https://developer.apple.com/help/app-store-connect/reference/app-information/app-store-localizations).
