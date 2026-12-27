# Premium Entitlements

The platform contract for paid access: tiers, access status, how an entitlement is derived, and
what each client may trust. Every client follows the same rules as the backend. The mechanism lives
in [`apps/backend/src/billing/`](../apps/backend/src/billing/); this document states only what no
single file can.

## Decided later, on purpose

Open by explicit decision, not by oversight; do not read a placeholder anywhere in the codebase as a
decision:

- Per-person limit overrides (see [Limits resolve on the backend](#limits-resolve-on-the-backend)).

The [offer table](premium-offer.md#price-and-products) defines prices, duration, style access
and AI limits for each combination.

## Tiers

[`tiers.ts`](../apps/backend/src/billing/tiers.ts) defines stable ids, display names and ranks.
Keep the existing `free`, `premium` and [gifted `lifetime`](premium-offer.md#lifetime-is-a-gift)
ids and ranks. The one-time purchase uses `styles`. It shares rank 20 with `premium` so
released clients can keep checking `tierRank >= 20` for custom styles. Clients display
`tierDisplayName`. Rank alone cannot establish permanent ownership or an AI allowance.

## `guest` is not a tier

A guest is an account without an email (`apps/backend/src/guestAuth/`). It is a property of the
account, orthogonal to the tier: a guest can hold `premium`. Limits are therefore keyed by tier and
account kind ([`limits.ts`](../apps/backend/src/billing/limits.ts)). The browser guest
[AI trial policy](premium-offer.md#browser-guest-ai-trial) is request-specific and does not change the entitlement
snapshot or its numeric limits. `/me` and `/me/ai-usage` publish `browserGuestCapabilities` alongside
their existing fields so clients can distinguish access from allowance.

## Access status

Subscription states `active` and `in_grace` grant access through their respective end dates.
`expired` and `revoked` grant none. Providers can revive an expired subscription.
Subscription revocation is terminal for Apple and Google and covers the current paid period
for Stripe. Keep `is_trial` and `will_renew` alongside the status and the provider's own state
for support. The subscription mappings are
[Apple](../apps/backend/src/billing/apple/provider.ts),
[Google](../apps/backend/src/billing/google/provider.ts) (RTDN revocation in
[`notifications.ts`](../apps/backend/src/billing/google/notifications.ts)) and
[Stripe](../apps/backend/src/billing/stripe/state.ts).

Cancelling renewal leaves a paid subscription `active` with `will_renew = false` until its period ends.

A verified `kind=one_time`, `tier=styles` purchase is `active` without an end date, trial or renewal.
Pending payments grant nothing. A confirmed full refund or revocation sets that purchase to
`revoked`. Reconcile against current provider state so a replay cannot undo a revocation.

## Protected subscriptions

Both billing periods use `premium`. Apply the [offer table](premium-offer.md#price-and-products)
by verified purchase history. The production cutoff is a single UTC instant in
[limits.ts](../apps/backend/src/billing/limits.ts). With no cutoff, production continues
selling the existing terms. Sandbox uses new terms independently of production.

Keep the purchased price, trial and allowance for subscriptions already in force at
cutover, including ongoing trials that convert to paid access and continuous renewals.
Honor earlier Checkout commitments even if completion arrives later. Use original
purchase or reservation evidence, never the latest renewal, notification, restore,
attachment or sync date. A transfer carries those terms with the purchase. Cancellation
alone does not remove access. A fresh sale after lapse uses the current offer.
Do not migrate subscriptions, reset trial history or change the lifetime gift.

## Combining ownership and Premium access

The [resolver](../apps/backend/src/billing/resolver.ts) considers all attached purchases and
grants, including [sandbox purchases](premium-offer.md#sandbox-purchases-grant-entitlement).
An active one-time styles purchase sets `ownsStyles=true` regardless of Premium access.
The highest-ranked qualifying subscription or grant determines Premium access. When a
guest links to an account, apply both rules to the combined purchases and grants.

- An active early `lifetime` gift (rank 30) takes precedence even with both purchases.
  Publish `tier=lifetime`, `status=active`, `until=null`, `isTrial=false` and `willRenew=false`.
- The resolver chooses among qualifying subscriptions and grants independently of
  `ownsStyles`, using its existing tie-breakers. Publish the winner's `tier`, `status`,
  `until`, `isTrial` and `willRenew`.
- With only styles, publish `tier=styles`, `status=active`, `until=null`, `isTrial=false` and
  `willRenew=false`. Apply the free AI allowance for the account kind.
- Recompute both rights on expiry, refund, restoration and ownership changes, even when
  the rank stays the same. Revoking one purchase preserves every independent source of access.

## Standalone deployments

A self-host has no billing and resolves every account to the highest rank
([`resolveStandaloneEntitlement`](../apps/backend/src/billing/snapshot.ts)).
[Operator settings](../apps/backend/src/deployment/standalone.ts) govern AI funding and
[guest chat budgets](../apps/backend/src/aiUsage/standaloneGuestChatBudget.ts) independently.

## Derivation is a pure function; the snapshot is a cache

The effective entitlement is a pure, server-owned function over the stored purchases and grants
([`resolveEntitlement`](../apps/backend/src/billing/resolver.ts)). The stored snapshot is a cache
that may be truncated and rebuilt at any time with the same result: no writer edits it in a way the
function would not reproduce, a fix to the function is deployed and the snapshots rebuilt rather
than patched by a migration, and a missing snapshot is a cache miss, never an error.

## What a client receives

The sync pull [`EntitlementWire`](../apps/backend/src/billing/snapshot.ts) keeps its existing
status and limit fields. Two additive flags distinguish the rights on Nibomo.

- `ownsStyles` reports an active one-time purchase. A subscription or gift alone leaves it false.
- `hasPremiumAi` reports access to the higher allowance through Premium, including trial and
  grace, or the lifetime gift. It says nothing about messages remaining.

Both flags can be true. Accept snapshots and caches that predate them. Preserve the published
rank and limits and refresh before assuming ownership. Apply flag changes even at the same rank.
Current usage comes separately from [`/me/ai-usage`](../apps/backend/src/routes/system/aiUsage.ts).

Read `status` before interpreting a null `until`. Under `active` it means access with no known
end. Under `in_grace` the provider has yet to supply the grace end. Under `none` there is
no access to end.

An absent entitlement means unknown, never free: a client keeps the last value it saw and downgrades
nobody on it. A billing-data problem may cost the paywall its input, and must never cost a person
their access or their sync.

## Offline behaviour

The two halves of premium fail in opposite directions on purpose.

- AI is checked server-side on every chat turn. There is no client-side AI budget, optimistic
  counter or offline allowance: a client cannot know what other devices have spent.
- Local premium features trust the last known snapshot with no expiry and fail open. A cancelled
  subscriber who stays offline keeps them indefinitely; the alternative punishes a paying person on a
  plane.

The snapshot is not signed: every client is open source, so any client-side check can be compiled
out. Enforcement lives on the server for everything that costs money.

## The monthly AI window is UTC

The AI usage window is a calendar month in UTC for everyone. Its only home and the reason it differs
from the caller-timezone progress endpoints are in
[`getAiUsageMonthWindow`](../apps/backend/src/aiUsage/cap.ts); do not unify the two.

## Where a guest can buy

A guest can buy in the App Store and on Google Play, not on the web. Both stores offer a restore path
tied to the store account, so a guest who reinstalls can recover a purchase. Stripe recovery runs
through an email a guest does not have, so a web guest links an email first.

## A purchase belongs to the store transaction, not to our account

The store transaction is the identity of a purchase; our account is an attachment to it.

- A purchase whose owner we cannot determine is stored with no `user_id`; server notifications
  routinely arrive this way. An unattached purchase grants nothing: guessing by email or device would
  grant a stranger's subscription.
- A native purchase attaches when a client deliberately presents the transaction (purchase or Restore) while
  authenticated as that account, and moves to whichever account presented it last, which is what a
  shared family device produces. Automatic replay never moves it: it preserves the attached owner
  ([Apple](../apps/backend/src/routes/appleBilling.ts),
  [Google](../apps/backend/src/routes/googleBilling.ts)).
- Stripe uses the verified account on the server's [Checkout reservation](stripe-subscriptions.md#regional-offers-and-managed-activation-gate).
  A browser redirect or matching email alone cannot establish ownership.

## Guest upgrade, reaping, and deletion

**Upgrade.** When a guest becomes an account, its purchases, billing state and all of its AI usage
move with the workspace content, so upgrading never resets a monthly budget
([`completeGuestUpgradeInExecutor`](../apps/backend/src/guestAuth/upgrade/index.ts) states the
ordering this needs).

**Reaping.** Browser-product retention follows the
[browser guest policy](auth-service.md#browser-guest-credentials). A guest that ever made a purchase
is never reaped; deleting it would destroy the only link between a paid transaction and its holder.
Any job that can reach a purchaser applies the guard in [`createWebGuestEverPurchasedGuardSql`](../apps/backend/src/guestAuth/reaper/index.ts).

**Deletion.** Account deletion anonymises billing history rather than deleting it, under the one
pseudonym the analytics and AI usage rewrites share
([`deleteRealAccountDataInExecutor`](../apps/backend/src/auth/accountDeletion.ts)). Provider
identifiers and the verbatim provider status are retained on accounting and claim-defence grounds;
personal fields inside stored provider payloads are cleared.

Every store rail must stamp `billing.provider_events.user_id` as soon as it has decoded a payload far
enough to know whose notification it is. The erasure finds a person's events only by that column or
by the purchase the event names, so an event that never decoded keeps the buyer's details out of its
reach for good ([`identity.ts`](../apps/backend/src/billing/identity.ts)). An undecoded event must be
either decoded and stamped, or not retained.

## Analytics facts written by the billing layer

The billing layer writes only the facts declared in the
[event catalog](../apps/backend/src/productAnalytics/catalog.ts) and produced in
[`billingFacts.ts`](../apps/backend/src/productAnalytics/serverFacts/billingFacts.ts). They are exempt
from the user-facing product-analytics off switch because accounting and support need what we sold
and when we granted or withdrew access; no other billing event may be added to route product
analytics around the switch. Record a confirmed sale once per transaction, with a separate
fact for a refund or revocation. A restore or retry creates no new sale. Client reports of
previews, visible hints and prices, choices, dismissals, limit hits and purchase outcomes
are subject to consent. Access and cooldowns work independently of those reports.

## Trials

Require both a trial on the selected period and verified eligibility. An eligible
customer on another period does not qualify by association. Apple and Google decide
native eligibility. Stripe eligibility is ours:
[`getStripeAccountTrialEligibilityInExecutor`](../apps/backend/src/billing/stripe/identityStore.ts) and
the customer trial history read in [`provider.ts`](../apps/backend/src/billing/stripe/provider.ts).
`trial_consumed_at` and `trial_provider` are recorded for support and reporting, and nothing is
enforced from them.

## Limits resolve on the backend

[`limits.ts`](../apps/backend/src/billing/limits.ts) resolves `limits.aiMonthlyMessages` for
each person. Use that number directly. A null value means uncapped. The
[usage report](../apps/backend/src/aiUsage/status.ts) shares this resolution with enforcement,
sync, MCP `get_usage_limits` and `/agent/usage-limits`. Reporting the in-app allowance imposes
no message limit on external assistants.

In `/me/ai-usage`, the top-level `premiumAiMonthlyMessages` field describes the offer for a new
buyer (1,000 under the existing offer, 100 on new terms). It can differ from the
person's effective `aiMonthlyMessages`, including for protected subscribers and lifetime
holders. Use the latter for their balance. Switching periods, starting or ending a trial,
restoring a purchase and changing the offer never reset the UTC usage counter.

## Sandbox and production are separated by a column

Every purchase carries an `environment`. Store sandboxes issue real-looking transactions and
renewals, so reports filter to production by default and ask for sandbox rows explicitly. The
resolver does not filter on it (see
[docs/premium-offer.md](premium-offer.md#sandbox-purchases-grant-entitlement)).
