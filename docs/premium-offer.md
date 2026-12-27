# Premium Offer

## Plan name

**Premium** is one subscription with two renewal periods. Review and sync stay free.
The separate one-time purchase grants permanent access to [custom styles](#style-settings).

Production keeps the existing monthly offer until the explicitly authorized
[public cutover](subscription-store-metadata.md#public-cutover). Sandbox uses the new terms.
The [entitlement contract](premium-entitlements.md) protects prior purchases.

## Price and products

Prices below are USD targets for the [standard and discounted country groups](regional-subscription-pricing.md).
Each person can send up to the listed number of Nibomo-funded in-app chat messages per
[UTC calendar month](premium-entitlements.md#the-monthly-ai-window-is-utc).
[Browser guests](#browser-guest-ai-trial) have a separate trial.

| Access | Standard / discounted price | Custom styles | Native guest messages | Signed-in messages |
| --- | --- | --- | ---: | ---: |
| Free | Free | Defaults and previews | 3 | 7 |
| Styles only | $9.99 / $4.99 once | Permanent | 3 | 7 |
| Premium annual, including eligible trial | $31.99 / $15.99 per year | During Premium access | 100 | 100 |
| Premium monthly, new terms | $6.99 / $3.49 per month | During Premium access | 100 | 100 |
| Premium monthly, protected terms including trial | Existing monthly price | During Premium access | 1,000 | 1,000 |
| [Early lifetime gift](#lifetime-is-a-gift) | Free, no renewal | Permanent | 1,000 | 1,000 |

Both products unlock Theme, Accent color, Text on accent color, Review Animations,
AI Chat Suggestions and App icon where supported. The one-time purchase covers only these
settings. It has no renewal, trial or extra AI messages. Buying styles leaves any subscription in place.
Cancelling Premium stops renewal and keeps access through the paid period. A refund
that revokes one purchase leaves the other purchase and any gift intact. See the
[access rules](premium-entitlements.md#access-status).

Annual renews once a year, paid in full up front. Only
[eligible](premium-entitlements.md#trials) annual buyers get seven days free on the new
terms. Monthly renews once a month and charges immediately. Until cutover, eligible
monthly buyers still get seven days free and the protected allowance. Owning both
products keeps styles permanently and follows the subscription's AI allowance until
it ends, then the free allowance. No purchase adds a second message budget.

## The AI limit counts messages

One message is one in-app chat turn that reached the model on Nibomo's key, however many
cards it created. The [backend limits](../apps/backend/src/billing/limits.ts) and
[usage counter](../apps/backend/src/aiUsage/cap.ts) apply across devices. Signing in carries
usage forward. After 3 guest messages, a new free account has 4 of its 7 messages left.
Usage already on an existing account also counts. Changing access never resets the month.
At or above the current limit, further Nibomo-funded turns are blocked and history stays intact.

- Registered and native dictation is not limited; browser guests use the [browser trial](#browser-guest-ai-trial).
- Card image generation keeps its own ceilings.
- Composer suggestions never count.
- A turn made with the person's own OpenAI key never counts.
- External assistants using MCP or the Agent API spend none of this allowance.
- [Self-hosted deployments](premium-entitlements.md#standalone-deployments) keep their own AI budgets.

Weighted tokens are not refused. A person's monthly total of 5,000,000 weighted tokens on the
platform key raises a Sentry warning.

## Browser guest AI trial

Authenticated browser-product cookie guests can use Nibomo-funded chat, dictation and card images
under independent lifetime and shared UTC-day budgets. The authoritative limits live in
[`ai.browser_guest_trial_policy`](../db/migrations/0221_browser_guest_ai_trial.sql); `/me/ai-usage`
publishes their current availability separately from monthly usage. Only a new logical chat turn
spends a message; dictation spends validated audio seconds rounded up. Paid failures and unknown
provider outcomes retain spend. Image and dictation trials use one provider attempt per operation.
Normal refusals invite sign-in inside the conversation without discarding drafts or disabling the
other features. Analytics consent does not control access. Legacy web tokens remain analytics-only. See
[browser guest credentials](auth-service.md#browser-guest-credentials).

## Own OpenAI key

- Any person, guest included, may enter their own key on each client.
- The key is sent with each request and never stored by the backend.
- It unlocks AI usage only — chat, dictation, and card images, for guests too — and never unlocks
  premium features.
- Card images made with it have one anti-abuse ceiling of 1000 per workspace per month.
- It is not offered on MCP or the Agent API.
- Usage made with it is still recorded, and excluded from limits.

## Lifetime is a gift

The `lifetime` tier is a Premium gift. The completed early grant covered accounts with an
email and iOS or Android guests in the selected cohort, excluding web guests. Opening sales
creates no new cohort. A guest's gift moves to the account when the guest links an email.
Losing the guest identity before linking also loses the gift. Store restoration requires
a purchase and cannot recover a gift.

## Sandbox purchases grant entitlement

A purchase marked `sandbox` grants entitlement in production, so TestFlight and Play testing reach
the real backend. Reports separate test purchases from revenue by filtering on `environment`.

## Choosing an offer

Premium is the first main row in Settings. One tap takes a free user directly to prices.
Subscribers see status, remaining messages and management actions. Styles-only owners see their
purchase and can upgrade for more AI messages. People with style access see no style
upsell, crowns or preview prompts.

- **Settings and app open** lead with Premium and show the one-time styles option second.
- **Keep styles** shows the chosen look, lists what will be saved and leads with the one-time
  price. Explain that Premium includes the same settings while active.
- **Chat limit** shows usage, remaining messages and reset date from
  [`/me/ai-usage`](../apps/backend/src/routes/system/aiUsage.ts). With one message left, show a
  quiet notice. On a blocked send, preserve the draft and attachments. Lead with sign-in when
  it helps a guest. Offer Premium to signed-in users on the free allowance. Leave styles
  out of this offer. People at the Premium limit keep the same alternatives as everyone
  else, including [their own key](#own-openai-key), external AI via MCP and returning to
  the draft to wait for the reset.

Wherever Premium is offered on the new terms, show both periods. Preselect annual
when available unless the person already chose a period. Keep that choice across
refreshes and sign-in. Give the localized total and frequency the most prominence.
The monthly equivalent of annual is the yearly total divided by 12. Show comparisons
only from current quotes in the same currency and band. Compare the annual total
with 12 monthly payments, omit nonpositive savings and keep both calculations
secondary. Never present the equivalent as a monthly charge.

Show a close action and “Continue free” immediately. Use neutral, localized wording. Before
confirmation show the provider's actual total, payment frequency, renewal and cancellation
terms where applicable, recovery options, terms and privacy links. Show the trial and first
charge date and amount only after confirming eligibility. Otherwise show today's charge.
Disable only the purchase whose price is missing and offer retry.

Apple and Google supply localized prices and Restore Purchases. For Stripe, carry the web
guest's product, period and country through sign-in. Recheck access, price and trial
eligibility before Checkout, confirm any changed price and skip payment for access already held. Web buyers
recover access by signing in to the purchasing account. Show current subscribers their
provider's management action, including during trials and grace. Never sell another
subscription to someone who already has Premium access.

## Style settings

For a known free user, the first change from a default applies immediately and starts a
five-minute (300-second) local preview. All changed settings share one deadline, including
across backgrounding and restarts. Show the time left, explain the reset and offer to keep
the whole selection or return to defaults. Reverting every change ends the preview. In Review,
only a tap on the timer opens the offer.

Expiry restores defaults silently. Keep the last combination inactive for purchase from
Settings. A new manual change starts a fresh preview from defaults as often as desired.
Keep this draft separate from saved preferences and private to the current account. Carry it
through a confirmed guest merge only. Capture the full selection before purchase and save
it once after the server confirms style access, even if the timer has expired. Pending,
cancelled and failed payments never extend the preview.

Each selection is stored independently of entitlement and distinct from what is displayed. A
confirmed loss of all style access displays defaults while retaining the selection for renewed access.
While a person cannot customize, choosing the default writes nothing, so the retained selection survives.
Unknown or offline entitlement follows the [cached local-feature policy](premium-entitlements.md#offline-behaviour).
Client setting and display boundaries gate usage; the backend adds no billing gate for storing a
selection. All styles are account-wide except App icon, which is stored per device.
The launcher icon follows the displayed App icon on
[iOS](../apps/ios/Flashcards/Flashcards/Store/FlashcardsStore+AppIcon.swift) and
[Android](../apps/android/app/src/main/java/com/flashcardsopensourceapp/app/appicon/LauncherAppIcon.kt).

AI Chat Suggestions defaults to On. A device's earlier Off can initialize an unanswered
account only when its saved identity matches the verified account and the installation
had a single owner across its synced workspaces at migration and through import. A guest
merge carries a saved choice only into an unanswered account. Older account-bound checkouts
can import Off only while the account is unanswered and the local selection is unchanged.
New checkouts capture the server revision before purchase. A later suggestions save, even
of the same value, supersedes only that part of the purchase.

### Theme

Theme offers Dark, Light and Follow System. Dark is the default, including when the operating system
is in light mode. Follow System displays the device's current light or dark appearance and follows
its changes live. Light and Follow System follow the same access rules as other custom styles.
Choosing Dark or Light stops following ([persistence](../apps/backend/src/routes/system/account/accountPreferences.ts)),
and app versions without Follow System display the stored Dark or Light. The launch screen stays dark
for everyone.

### Accent color

Accent color offers Default `#FF6719`, Blue `#4D8DFF`, Purple `#A78BFA`, Pink `#F472B6`, Teal
`#2DD4BF`, Gold `#EAB308`, or an arbitrary opaque RGB color with explicit HEX entry. Dark displays the
exact chosen RGB. Light displays it darkened in the same hue until its contrast against white
`#FFFFFF` is at least 3:1 (WCAG relative luminance); a color already at 3:1 is unchanged, the saved
color never changes, and the darkened accent is used everywhere the accent appears in Light,
including filled controls and the Accent color screen. Alpha is unsupported. Default remains
available to everyone. Card themes are outside this feature.

### Text on accent color

Automatic is the free default. For text and icons, it chooses whichever of black or white
has higher WCAG contrast against the displayed accent fill after theme and state adjustments.
Manual Black and White choices follow the [style preview and access rules](#style-settings).
Show a live preview and warn below 4.5:1 without blocking the choice.

The wire contract is [account preference parsing](../apps/backend/src/routes/system/support.ts) and
[persistence](../apps/backend/src/routes/system/account/accountPreferences.ts);
[guest merge](../apps/backend/src/guestAuth/store/identity.ts) states which colors and theme an
upgraded guest keeps.

## Automatic offers

Only confirmed free users qualify, including native guests and excluding browser guests.
Skip automatic offers offline or when access is unknown. A saved answer never triggers an
offer. Keep [after-review prompts](../apps/backend/src/reviewPrompts/reviewPromptConfig.ts)
separate from these two opportunities.

- **App open** (`app_open`) can show prices on the first ordinary launch after two distinct previous
  study days. The server counts the learner’s own synced Review and Practice answers across
  devices and accessible workspaces. One answer qualifies a day, starting at 04:00 in the
  launch time zone. Repeat only after the cooldown and at least one study day strictly between
  the last display day and launch day. Show before the first action or skip. Never interrupt
  review, a deep link, a notification, a widget, a return from background or another prompt.
- **Chat result** (`chat_result`) takes priority and can qualify before the two study days.
  Count all new cards saved by one successful live in-app chat request, including imports
  and generated cards together. Exclude duplicates, edits and demo cards. When the confirmed
  `createdCardCount` is at least 5 and the cards are available, show the total and an action
  to start review. Skip replayed results and unknown counts. At most once per person, add a
  nonblocking Premium hint. Only a tap opens prices.

Both share a **168-hour cooldown** across devices. It starts when a price actually appears
from any entry point or the chat hint becomes visible. Settings, keeping a preview and a
blocked send remain available during the cooldown. A crown, preview, low-balance notice,
failed opening or skipped display never starts it. No timer opens an offer.

Use the [paywall routes](../apps/backend/src/routes/system/paywall.ts) to reserve one automatic
presentation at a time. Confirm visibility or release the reservation by `presentationId`.
[Display history](../apps/backend/src/paywallState.ts) survives guest upgrades and account
linking even with analytics off.
