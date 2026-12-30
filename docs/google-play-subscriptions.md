# Google Play subscriptions

Human setup and handoff for Android billing. Product decisions live in
[Premium offer](premium-offer.md), access and ownership rules in
[Premium entitlements](premium-entitlements.md), and catalog IDs and locale inputs in
[Subscription store metadata](subscription-store-metadata.md#google-play) and
[Lifetime Styles](play-styles-product.md).

Regional price changes follow the [native-store pricing runbook](regional-subscription-pricing-stores.md),
including baseline capture, trial alignment and legacy-cohort limits.

## Readiness

Readback as of 2026-10-04. Android billing and the backend are implemented and deployed; the
catalog is active and the billing build is available to internal testers. Record later outcomes
with their evidence and timestamp before updating a gate.

| Area | Readback |
| --- | --- |
| Console | SAMO DANNI EOOD merchant setup and 15% service-fee enrollment, app-scoped billing permissions, license testing and restricted AWS federation are saved. |
| Backend | The Google reconciliation rule runs every 15 minutes. Federation is ACTIVE; a deliberately invalid Publisher `subscriptionsv2.get` returned HTTP 400 after STS HTTP 200, proving impersonation reaches Publisher. |
| Catalog | `premium` had 51 saved localizations at this readback. Base plan `monthly` covers 175 countries/regions with new ones included, USD 6.99 base with Play-converted regional prices, 7-day grace and a 53-day account hold (60 combined), charge-at-next-billing-date changes and resubscribe allowed. Offer `free-trial-7d` covers the same regions with Google's “Never had this subscription” eligibility and no further phases. |
| Notifications | Authenticated Push and the resource-only Token Creator grant are saved; Play's official test was processed and acknowledged, and unsigned requests return HTTP 401 `GOOGLE_PUSH_UNAUTHORIZED`. |
| Console translations | App Strings covers 49 languages with automatic translation ON; the Premium rows were reviewed. This is not verification of translations delivered by the native app. |
| Privacy | Privacy and account-deletion pages are published; the Data Safety declaration is IN REVIEW. |
| Pending | Company EUR bank verification; device product details, offer token and pricing phases; genuine purchase, Restore, acknowledgment and real lifecycle delivery; the owner login and device/tester account match on the Play device; public production rollout. Complete the gates below before requesting public sales. |

## Implemented contract and source

[Routes](../apps/backend/src/routes/googleBilling.ts),
[service](../apps/backend/src/billing/google/service.ts),
[notifications](../apps/backend/src/billing/google/notifications.ts),
[reconciliation](../apps/backend/src/billing/google/reconcile.ts) and the Android
[repository](../apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/repository/billing/GooglePlayBillingRepository.kt)
own ownership, acknowledgment, recovery and the native offer states. `{ attached: true }` is a
processing receipt, not permission to unlock Premium: Android unlocks only on a fresh synced
entitlement.

## Deployment configuration

Keep deployment account IDs, service-account addresses, cloud resource names and operator metadata in ignored local configuration or the deployment secret/configuration store. Resolve current values from that configuration and the deployed provider resources. Keep bank details, payment-profile IDs, tester addresses, purchase tokens, access tokens, and provider payloads out of repository files and public evidence.

| Resource | Source |
| --- | --- |
| Play developer and app | Operator's Play Console account and selected application |
| Android package | `com.flashcardsopensourceapp.app` |
| Google Cloud project / number | Operator's Google Cloud project configuration |
| Billing service account and federation provider | `GOOGLE_PLAY_BILLING_CONFIG.serviceAccountEmail` and `.workloadIdentityProvider` |
| Push identity, audience and subscription | `GOOGLE_PLAY_BILLING_CONFIG.pushServiceAccountEmail`, `.pushServiceAccountSubject`, `.pushAudience` and `.pushSubscription` |
| RTDN topic | Operator's Pub/Sub topic selected in Play Console |
| AWS account and allowed backend role | Current AWS caller identity and deployed BackendHandler execution role |
| Push endpoint and OIDC audience | Target deployment's `/v1/billing/google/notifications` endpoint and `GOOGLE_PLAY_BILLING_CONFIG.pushAudience` |

Supply the complete `GOOGLE_PLAY_BILLING_CONFIG` JSON through the process environment or an ignored operator `.env`; [`.env.example`](../.env.example) shows the shape and [the runtime schemas](../apps/backend/src/googleCloudConfig.ts) validate it. `setup-github.sh` initializes `CDK_GOOGLE_PLAY_BILLING_CONFIG`; the release workflow passes it through CDK context `googlePlayBillingConfig` into a managed Secrets Manager secret. Only the HTTP backend, including its reconciliation handler, receives read access and `GOOGLE_PLAY_BILLING_SECRET_ARN`. A content revision in its environment restarts warm processes when CI updates the JSON; the backend caches secret content only when its hash matches that revision, including during rollback. Change deployed configuration through the [production settings](backend-web-deployment.md#github-variables-after-bootstrap) and CI/CD, rather than editing the managed secret directly. Local processes can use `GOOGLE_PLAY_BILLING_CONFIG` directly; configure exactly one runtime source. Authentication requires the exact configured identity and subscription; it never defaults to another deployment's accounts.

Use the WIF provider's resource path without the `//iam.googleapis.com/` prefix. Set `pushServiceAccountSubject` to the dedicated service account's Google `uniqueId`, and match `pushAudience` and `pushSubscription` to the saved authenticated Pub/Sub delivery settings.

## Read back runtime access

The dedicated billing service account, Android Publisher API, Security Token
Service API and IAM Service Account Credentials API are enabled. The service
account has no JSON keys and no project-wide role grant; organization policy
prohibits key creation.

In Play Console **Users and permissions**, its saved invitation is Active,
Never expires, and restricted to Nibomo. The selected app permissions are:

- View app information (read-only), with implied View app quality (read-only).
- View financial data / Purchases API.
- Manage orders and subscriptions, including the owner-approved refund and
  cancellation capability.

No administrator, release, store-presence, or account-wide permissions were
granted. Reopen the invitation and verify its scope when diagnosing access. Google's
[Developer API setup](https://developers.google.com/android-publisher/getting_started)
documents the billing permissions. Do not add catalog or release permissions to
this runtime identity to perform an operator's setup task.

Restrict the enabled federation pool/provider to the deployed AWS account and backend role. Substitute their current values in this condition:

```text
assertion.account == '<AWS_ACCOUNT_ID>' && assertion.arn.startsWith('arn:aws:sts::<AWS_ACCOUNT_ID>:assumed-role/<BACKEND_ROLE_NAME>/')
```

Set both `google.subject` and `attribute.aws_role` to this CEL expression:

```text
assertion.arn.contains('assumed-role') ? assertion.arn.extract('{account_arn}assumed-role/') + 'assumed-role/' + assertion.arn.extract('assumed-role/{role_name}/') : assertion.arn
```

Google's [federation troubleshooting](https://cloud.google.com/iam/docs/troubleshooting-workload-identity-federation)
documents the 127-byte subject limit, which the full Lambda session ARN exceeds
and the normalized role fits. The service account's saved
Workload Identity User (`roles/iam.workloadIdentityUser`) grant must select only the matching attribute value:

```text
arn:aws:sts::<AWS_ACCOUNT_ID>:assumed-role/<BACKEND_ROLE_NAME>
```

Read back provider ACTIVE status, the exact condition, both mappings and the
connected service account's attribute-based grant together; compare its policy
etag when confirming a mapping-only repair. If CloudFormation replaces the role
name, update both restrictions
before enabling billing; do not broaden them to the whole AWS account or pool.
The existing GitHub federation and Android CI identity remain separate; see
[Android CI/CD](android-ci-cd.md).
The Play bulk reports import uses its own provider and service account; see
[Store Analytics Import](store-analytics.md#google-play).

[Runtime configuration](../apps/backend/src/billing/google/config.ts) constructs
Google's external-account `AwsClient` from the Lambda's temporary AWS credentials
and session token, then impersonates the billing service account with the
`https://www.googleapis.com/auth/androidpublisher` scope. It needs no downloaded
credential file or service-account key. Deploy through CI/CD only; never package
credentials into Android. Google's
[AWS federation procedure](https://cloud.google.com/iam/docs/workload-identity-federation-with-other-clouds)
is the operator reference when access or the allowed role changes.

A real test purchase and its acknowledgment readback are still required to complete provider
acceptance.

## Notifications

Before changing real-time developer notifications (RTDN), save a private, dated
readback of **Monetization setup** for the selected package, including the enabled
flag, full `projects/<project>/topics/<topic>` name and notification selection.
The subscription setup uses subscriptions plus voided purchases. Match the topic
to the existing Pub/Sub push subscription and verify the topic-level
`roles/pubsub.publisher` grant to Google's
`google-play-developer-notifications@system.gserviceaccount.com`. Leave Pause enabled.

The subscription uses authenticated Push to the existing endpoint/audience,
with a 60-second acknowledgment deadline, 7-day retention, Never expire,
immediate retry and no dead-letter topic. The dedicated push identity has no
keys. Read back the saved configuration using Google's
[authenticated push procedure](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions):

1. On the **push service account resource only**, verify the saved
   `roles/iam.serviceAccountTokenCreator` grant to
   `service-<GCP_PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com`. Read back the
   exact principal, role and resource. Do not accept the subscription editor's
   project-wide grant shortcut.
2. Verify the named subscription is Push, with the endpoint and audience in the
   identities table, authentication enabled and the dedicated push service
   account selected. Payload unwrapping must remain disabled; preserve the
   other saved delivery settings.
3. Use **Send test notification** in Play. Correlate its message ID with
   `google_test_notification_received` in the exact deployed BackendHandler
   CloudWatch log group and successful delivery. Do not pull/ack it manually
   as evidence of backend receipt. This proves transport only.

### Enable one-time product notifications

1. Before widening delivery, verify the deployed
   [handler](../apps/backend/src/billing/google/notifications.ts) processes
   `oneTimeProductNotification` purchases and cancellations and one-time
   `voidedPurchaseNotification` events. A handler that logs
   `google_notification_unsupported` and returns 204 is insufficient. Verify
   package and OIDC checks, message ID deduplication, Play purchase lookup and
   server acknowledgment are in place. Stop on any gap.
2. In [Monetization setup](https://developer.android.com/google/play/billing/getting-ready),
   select **Subscriptions, voided purchases, and all one-time products**. Keep the
   same topic, wrapped Push, OIDC identity, audience, subscription and
   `/v1/billing/google/notifications` endpoint. Save, reopen, compare with the
   baseline and repeat the transport test. On delivery regressions, halt checkout
   testing, restore the saved selection and verify subscription delivery before retrying.
3. Use the [license tester and internal build](#runtime-and-real-device-acceptance-gates)
   with the [verified Buy option](play-styles-product.md#verify-and-activate-buy).
   Correlate actual [Play events](https://developer.android.com/google/play/billing/rtdn-reference)
   by Pub/Sub `messageId` with backend processing, the
   [one-time purchase readback](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2/getproductpurchasev2)
   and the synced entitlement. Keep sanitized IDs, UTC times and outcomes privately.
   Never expose the body, purchase token or Authorization header.

| License-tester action | Required evidence |
| --- | --- |
| Approve a single purchase | `ONE_TIME_PRODUCT_PURCHASED` (1) for `styles_lifetime`, verified `PURCHASED` state and quantity one, one durable styles grant, then server acknowledgment confirmed by a fresh Play read. Restore recovers it without consumption, extra AI messages or a second charge. Test orders stay out of production revenue. |
| Cancel a pending test payment | `ONE_TIME_PRODUCT_CANCELED` (2) clears the pending payment without a grant, acknowledgment or refund. Dismissing a sheet alone does not exercise this event. |
| Refund and revoke the test order | A matching voided event (`productType=2`, full refund) removes only that order's grant. A duplicate or older delivery cannot remove another purchase or duplicate a billing fact. |
| Exercise a subscription and its refund | Verify real subscription and voided subscription (`productType=1`) delivery, acknowledgment and recovery against the subscription gates below. |

The [handler](../apps/backend/src/billing/google/notifications.ts) returns 204 on success and
leaves processing failures retryable by Pub/Sub; scheduled reconciliation repairs missed updates.
Inspect `google_notification_failed`, `google_purchase_acknowledgement_failed` and
`google_reconciliation_completed`/`google_reconciliation_purchase_failed` when
delivery or access diverges; each run's `google_reconciliation_run` outcome feeds
its alarm. A green deployment or an empty reconciliation run
does not prove purchase recovery; record actual affected-purchase readbacks.

## Annual base plan

Run the [annual preflight](regional-subscription-pricing-stores.md#annual-catalog-preflight).
Verify the package, existing subscription, both plan IDs and plan-specific offers
against the [catalog table](subscription-store-metadata.md#google-play). Stage only the
annual base plan and its one-week offer as drafts. Preserve monthly and its active
offer, backward-compatible selections, listing, tax settings and subscriber cohorts.
Do not enable annual to test discovery.

The release input contains 60 authored locales. The planning readback found 51 saved
listings. Compare exact locale IDs on a fresh read, verify support for additions in
the subscription picker and record exclusions. Stop on unexplained differences,
unsupported writes or a missing default locale. Never drop a saved locale or copy
the subscription listing onto a base plan.

Only at [public cutover](subscription-store-metadata.md#public-cutover), apply the
[shared listing](subscription-store-metadata/release.md#google-play-texts), deactivate
`monthly/free-trial-7d` for new sales and activate `annual` and its own
`free-trial-7d`. Read back both plans and offers by full ID, all listing fields,
regions, prices, eligibility, billing periods and active states. Confirm monthly
remains available at its existing prices, ongoing trials convert as agreed and
legacy renewals keep their allowance. Do not migrate price cohorts.

## Finish merchant verification and read back the catalog

1. In Play Console payment settings, open the linked EUR payout method. Once
   Google's small deposit appears in Revolut, enter its exact amount in the
   verification prompt and read back the verified status. Follow
   [Verify bank account](https://support.google.com/googleplay/android-developer/answer/7161378?hl=en);
   retain financial evidence privately.
2. Reopen the internal track and confirm its latest release is the intended billing
   build. For later releases, follow [Android CI/CD](android-ci-cd.md) and the
   [release authorization runbook](release/README.md); keep public production in draft.
3. In **Monetize with Play > Products > Subscriptions**, reopen `premium`,
   `monthly` and `free-trial-7d`; compare their settings with the saved baseline.
   Choose the [Google Play locale inputs](subscription-store-metadata.md) for the
   active terms.
   During the authorized catalog check, inspect the subscription's language picker for Odia
   and record the result.
   Google's [catalog procedure](https://support.google.com/googleplay/android-developer/answer/140504?hl=en)
   owns the Console steps. After any change, reload and verify IDs, locale entries,
   monthly period, price/currency/regions, active states, trial duration, and
   eligibility. Then query product details from the actual Play-installed test
   build and verify its returned base plan, eligible offer, pricing phases,
   and offer token before attempting purchase. Console state alone is not
   device-query evidence.

## Privacy and reviewer access

The Data Safety declaration in review marks Purchase history collected, not shared,
non-ephemeral and optional, for App functionality, Analytics, and Fraud
prevention/security/compliance. Purchases are linked to the app identity to
verify access, restore ownership and retain billing/support records. Google
handles card details; User payment info remains unchecked.

The declaration also marks existing IP-derived country as Approximate location:
collected, not shared, non-ephemeral, optional, for Analytics. Precise location
remains unchecked. Reconcile the whole form with
[audience analytics](analytics-audience.md), [billing deletion rules](premium-entitlements.md#guest-upgrade-reaping-and-deletion),
and Google's [Data Safety guidance](https://support.google.com/googleplay/android-developer/answer/10787469?hl=en)
when maintaining the declaration. IN REVIEW does not mean approved or publicly published.
The published [Privacy Policy](https://nibomo.com/privacy/) includes the Google billing
disclosures: Google payment handling, server billing events, Google as recipient, retained billing
history, and the account-deletion cancellation notice linking to
[Play subscription management](https://play.google.com/store/account/subscriptions).

Verify guest access, Settings → Premium, Restore, Manage subscription, Terms and
Privacy against the Play-delivered candidate. Use the
[release reviewer instructions](subscription-store-metadata/release.md#google-play-reviewer-instructions)
only with the matching offer. Verify reviewer access to paid features and keep
any account details in Play's private fields.

## Runtime and real-device acceptance gates

### Internal testing before cutover

The app cannot identify a license tester before checkout. The sandbox switch
requests only the new offer from `/me/ai-usage?offerEnvironment=sandbox` for
guests and signed-in users. Play controls catalog availability and charges.
The backend verifies the purchase environment from Play.

For an authorized internal test, complete the [Android preflight](android-ci-cd.md)
and use a clean local checkout. Supply the usual upload key inputs
(`ANDROID_RELEASE_STORE_FILE`, `ANDROID_RELEASE_STORE_PASSWORD`,
`ANDROID_RELEASE_KEY_ALIAS`, `ANDROID_RELEASE_KEY_PASSWORD`), a fresh
`ANDROID_VERSION_CODE` and the [release Sentry inputs](../.github/workflows/android-release.yml).
Run the following command outside CI from `apps/android/`.

```sh
./gradlew -PNIBOMO_PLAY_INTERNAL_SANDBOX_OFFERS=true :app:bundleRelease
```

Upload only `app/build/playInternal/outputs/bundle/release/app-release.aab` to
the **internal testing** track restricted to dedicated license testers. Verify
the audience before upload. Never promote this bundle or reuse its version code.
The [command-line flag](https://docs.gradle.org/current/javadoc/org/gradle/StartParameter.html#getProjectProperties())
cannot be enabled through `gradle.properties`. For local Debug only, use
`./gradlew -PNIBOMO_SANDBOX_OFFERS=true :app:assembleDebug`.

Verify each account is both a license tester (`RESPOND_NORMALLY`) and enrolled
in the track. Install from Play with that account and confirm the version code.
Check the purchasing account and [test payment instrument](https://developer.android.com/google/play/billing/test)
on every purchase sheet. Stop if either is wrong. Purchases on a test track can
incur real charges. Verify that Play reports each test order as a test purchase
and that the backend records `sandbox`.

Check the 100-message quote and immediate monthly charge. If Play withholds the
draft annual plan or trial, leave the affected discovery, purchase and lifecycle
checks pending until [authorized cutover](subscription-store-metadata.md#public-cutover).
Never activate a plan or offer just to test it.

### Final signed candidate

Repeat the applicable checks below on the actual Play-delivered production
candidate with a higher version code and no sandbox flag. Before cutover verify
the monthly-only 1,000-message quote and eligible monthly trial without buying.
Test purchases already grant new terms. After cutover verify 100 messages,
immediate monthly billing and eligible annual trials, then complete outstanding
gates with license testers and test instruments. Keep internal test evidence
separate from candidate results.

Use an Android 17/API 37 device and the final signed candidate. Record commit
SHA, version code, AAB digest, track/release identifier, device/OS, test time,
catalog readback and each observed result in private release evidence. Do not
substitute a debug emulator or Android CI result for Play billing acceptance.
Use license-tester instruments only; real-money transactions need separate
authorization. At the dated readiness snapshot, all rows below are pending,
including failure/recovery paths; record subsequent results separately from that
snapshot.

| Manual action | Required observation |
| --- | --- |
| Fresh guest and email account: open Settings, accent color and actual AI-refusal offers. | Native offer is reachable without mandatory email; immediate loading/status feedback, Terms/Privacy and Restore work. Unknown entitlement disables checkout and offers refresh; an existing Premium/lifetime account is not offered another purchase. |
| Query the activated catalog; compare eligible and ineligible store accounts, using Billing Lab's trial controls where needed. | Check the selected token against the base plan, offer and localized phases. On new terms annual defaults to the full year with a free week only if eligible. Monthly charges today. Verify a missing option leaves the other usable and monthly selection survives refresh. |
| Buy annual with and without trial and immediate monthly on separate eligible test identities. Cover guest and email accounts. | Backend verifies and acknowledges; a fresh synced entitlement unlocks Premium and resumes the originating action. `sandbox` access works in production; test purchases do not produce production revenue facts. |
| Cancel the purchase sheet; use declining and delayed approve/decline instruments, restarting while pending. | Cancellation/decline does not grant access. Pending stays pending without acknowledgment or grant; completion grants only after verification, while a canceled pending payment clears recovery without starting a new charge. |
| Interrupt connectivity before checkout preparation; retry. Then interrupt after Play payment, restart and retry verification. | Preparation can restart safely; a completed payment is reconciled, never replaced with another purchase. Restore/startup/resume recover the same token; failures remain actionable until fresh server entitlement arrives. |
| In a controlled test, exercise verification, acknowledgment and fresh-entitlement sync failures, then restore service. | No false success from a stale snapshot; durable acknowledgment retry/readback completes; UI verification retry and scheduled reconciliation converge without duplicate billing facts. Record unexercised faults as pending rather than inventing failure results. |
| Reinstall or use a second device with the same Play account, then select Restore. | The existing purchase attaches to the current Nibomo identity and restores access. A lost guest lifetime gift is not a Play purchase and cannot be restored this way. |
| Explicitly Restore to a different Nibomo account; resume/replay on the former owner; switch identities during checkout/recovery. | Only the deliberate action transfers ownership. Passive updates cannot steal it back, and identity changes cannot apply completion to the wrong account. |
| Link a purchasing guest to a fresh email identity and to an existing account. | Purchases, applicable lifetime gift, preferences and AI usage follow the shared merge rules; usage is not reset. Highest valid tier wins. |
| Accelerate renewal; cancel; wait through paid-through expiry; resubscribe in Play and in app. | Cancellation retains access to the paid-through date with renewal disabled; expiry removes that purchase's contribution. Linked/out-of-app resubscription preserves lineage and does not revive an invalidated old token. |
| Use Billing Lab to enter grace and hold; exercise pause/resume and recovery. | Grace grants access; hold/pause do not. Provider state, backend snapshot and synced UI agree after recovery. Read current Play state rather than assuming test timer durations. |
| Refund/revoke the current test order, then deliver an older order's voided event after renewal. | Current revocation removes its contribution; a stale order event cannot revoke a newer healthy period. Lifetime/other valid purchases remain effective. |
| Redeliver the same authenticated RTDN, deliver events out of order, and withhold delivery for a test purchase while the schedule runs. | Completed duplicates are harmless; stale events do not roll back current access. Authoritative reads and scheduled reconciliation converge, including acknowledgment recovery. Capture sanitized event/purchase IDs and results only. |
| Go offline with cached Premium cosmetics; reconnect after a confirmed downgrade; resubscribe. | Offline local features retain cached access; confirmed downgrade displays Default while retaining the selected color; renewed access restores it. AI remains server-enforced with the UTC monthly allowance. |
| Review the Play-delivered localized UI, subscription management, privacy text, saved declarations and reviewer route. | Store text, trial/renewal disclosures and implemented data handling agree; published privacy and submitted declaration readbacks are recorded separately from drafts. |

Finish [release gates](release-gates.md) and the
[platform publication procedure](release/android.md) only within the
authorized rollout. Passing this matrix does not itself authorize public sales.
