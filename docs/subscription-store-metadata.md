# Subscription Store Metadata

Related app listings: [App Store Connect](app-store-connect-metadata.md) and
[Google Play](google-play-store-metadata.md). Paid-access rules:
[Premium entitlements](premium-entitlements.md).

Stripe configuration, web source copy and media references live in
[Stripe subscriptions](stripe-subscriptions.md).

Choose inputs by operation. Nothing here activates sales.

| Operation | Apple subscription, group names and App Review notes | Play subscription listing |
| --- | --- | --- |
| Existing monthly terms | [Current texts](#app-store-connect-texts) and [notes](#canonical-english-app-review-notes) | [Current texts](#google-play-texts) |
| Stage annual privately | [Annual draft](subscription-store-metadata/annual.md) | Preserve the saved listing |
| Public cutover only | [Monthly release](subscription-store-metadata/release.md) and the annual draft | [Shared release listing](subscription-store-metadata/release.md#google-play-texts) and [reviewer instructions](subscription-store-metadata/release.md#google-play-reviewer-instructions) |

## Product configuration

Use the existing app, group and monthly identities. Compare regional prices with
the [pricing runbook](regional-subscription-pricing-stores.md).

### App Store Connect

| Setting | Value |
| --- | --- |
| Apple app ID | `6760538964` |
| Apple subscription group ID | `22415526` |
| Subscription group reference name | `Premium` |
| Group display names | [Existing localized names](#app-store-connect-texts) for both products |

| Level | Product ID | Reference name | Apple subscription ID | Renewal | US price | Introductory offer |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `premium_monthly` | `Premium Monthly` | `6816418042` | 1 month | USD 6.99 | 1 week free if eligible until cutover, then none for new sales |
| 1 | `premium_annual` | `Premium Annual` | Resolve from the group by product ID | 1 year | USD 31.99 | 1 week free if eligible |

Keep both at the [same level](https://developer.apple.com/help/app-store-connect/manage-subscriptions/offer-auto-renewable-subscriptions/).
Apple limits [introductory offers](https://developer.apple.com/help/app-store-connect/manage-subscriptions/set-up-introductory-offers-for-auto-renewable-subscriptions/)
to one redemption per group.

### Google Play

Verified implementation/deployment status and pending store gates live in
[Google Play readiness](google-play-subscriptions.md#readiness); resource identities,
catalog setup and the [manual acceptance matrix](google-play-subscriptions.md#runtime-and-real-device-acceptance-gates)
are maintained there. The configuration below is not evidence of an active catalog.

Keep one [subscription listing](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.subscriptions)
on `premium`. Match [offers](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.subscriptions.basePlans.offers)
by base plan **and** offer ID. Both use a single free week for people who have never
had this subscription.

| Base plan ID | Auto-renewal | US price | Offer ID | Availability |
| --- | --- | --- | --- | --- |
| `monthly` | `P1M` | USD 6.99 | `free-trial-7d` | Keep plan active. Deactivate this offer for new sales only at cutover. |
| `annual` | `P1Y` | USD 31.99 | `free-trial-7d` | Keep plan and offer inactive until cutover. |

## Public cutover

1. **Prepare without changing sales.** Follow the [release gates](release/README.md)
   on reviewed `main` after green Repository static checks. Capture the
   [provider baselines](regional-subscription-pricing-stores.md#annual-catalog-preflight)
   and [Stripe inventory](stripe-subscriptions.md#annual-prices). Stage only the annual
   draft where isolated from sale. Preserve all active prices, metadata, eligibility,
   offers and availability. Leave the production cutoff unset.
2. **Verify before scheduling.** Deploy backward-compatible verification, restoration
   and renewal handling first. Require evidence for protected renewals, transfers,
   trials and outstanding Checkout attempts across the boundary. Test the
   [Apple](apple-subscriptions.md#ordinary-ios-purchase-acceptance),
   [Play](google-play-subscriptions.md#runtime-and-real-device-acceptance-gates) and
   [Stripe](stripe-subscriptions.md#annual-prices) flows where available. Record
   checks that require activation as pending. Verify approvals, candidate builds,
   localized listings, website offers, terms, reviewer access and cancellation paths.
   Refresh [app listing drafts](app-store-connect-metadata.md) under the
   [release-note policy](release/release-notes.md). Replace generic trial claims in
   every locale with annual-only eligibility wherever a trial is mentioned.
3. **Coordinate one authorized public release.** Only on explicit approval set the
   [production cutoff](premium-entitlements.md#protected-subscriptions) through reviewed
   CI/CD. Plan around store review, regional effective times, propagation, older clients
   and cached offers. Require the price, allowance and trial shown to agree with the
   provider and server at purchase. If that cannot be ensured, hold the cutover.
   At the agreed boundary publish the release inputs above, retire only the monthly
   introductory offers for new buyers, make annual and its eligible trial available, and
   verify production offers switch together. Leave existing subscriptions alone.
4. **Read back and monitor.** Check every market, period, trial and locale in fresh
   provider reads and representative real storefronts. Verify new and existing
   clients, the public quote, personalized usage, Restore, pending Checkout returns
   and provider notifications. Record UTC times, versions and exceptions separately.
   On disagreement stop affected new sales and reconcile from saved evidence. Preserve
   completed purchases, renewals, trial promises, outstanding commitments and management.
   Never move a cutoff after sales to reclassify buyers or rerun a writer blindly.

The notes and localized sections below are **only for the existing monthly terms**.

## Canonical English App Review notes

Copy only the text inside this block into the subscription's App Review notes
(1992 of 4000 characters, including line breaks). Keep this as the single source; the
[Apple preparation procedure](apple-subscriptions.md#prepare-app-review-materials)
owns upload and readback. These notes describe the offer, not completed testing.

```text
Premium (premium_monthly) is a monthly auto-renewable subscription for iPhone, iPad and Mac. It includes up to 1,000 in-app AI chat messages per calendar month (UTC) and all custom styles while active. Review and sync are free.

Start as a new guest or use a free account. Open Settings > Premium to see the local monthly App Store price. Guests can purchase without signing in to Nibomo. If Apple confirms eligibility for the seven-day trial, the offer shows its duration, the first charge date and the monthly amount. Otherwise it shows the amount due today. Select the trial or subscription button to open Apple's confirmation. Premium renews monthly unless canceled. The offer links to the Privacy Policy and Apple's Standard EULA.

In Settings, under Style, open Accent color and choose Blue. This starts a five-minute preview. Select Keep my styles to see the separate one-time price. Choose the option explaining that Premium includes all styles to see the subscription instead. The one-time purchase adds no AI messages. People who already own styles can subscribe for more AI messages without buying styles again.

At the chat limit, guests see "Sign in and continue" alongside "View Premium" only if signing in can give them more free messages. Other eligible users see the subscription offer directly. The limit screen also offers an OpenAI key, instructions for using external AI via MCP and a return to the draft. It never offers the one-time purchase. Active subscribers, trial users and holders of a lifetime Premium gift see their status in Settings instead of another offer, even if they have used all their messages.

Use the same Apple Account and select Settings > Premium > Restore purchases to recover purchases. Manage subscription opens Apple's subscription management. Deleting a Nibomo account does not cancel an Apple subscription. Early lifetime Premium gifts are free and cannot be restored through Apple. A guest's gift follows the guest when an email is linked.
```

## Texts

Each field label carries the store limit, and each authored value its character
count. Locale headings reuse the language names and Store IDs of the app
listings: the [App Store locale mapping](app-store-connect-metadata.md) and the
[Play listing locales](google-play-store-metadata.md#which-languages-live-in-this-file).
Each locale reuses its own listing's term for AI. `Premium` stays in Latin
script unless that listing writes AI in the locale's own script.

## App Store Connect texts

The store locales below are separate from the iOS UI inventory. The
[catalog procedure](apple-subscriptions.md) loads every one, rejects missing or
unsupported locales, and checks Apple field limits before contacting Apple.
Descriptions state the Premium allowance. Confirm Odia (`or-IN`) in both
subscription localization pickers before applying the texts. Apple's
[locale shortcodes](https://developer.apple.com/documentation/appstoreconnectapi/managing-metadata-in-your-app-by-using-locale-shortcodes)
include `or-IN`. The subscription APIs return saved localizations and cannot
confirm whether an unsaved locale is selectable.

### English (U.S.) - en-US

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI messages per month` (26)
- Subscription group display name (max 30): `Premium` (7)

### Arabic - ar-SA

- Display name (max 30): `بريميوم` (7)
- Description (max 45): `1000 رسالة ذكاء اصطناعي شهريًا` (30)
- Subscription group display name (max 30): `بريميوم` (7)

### Chinese (Simplified) - zh-Hans

- Display name (max 30): `Premium` (7)
- Description (max 45): `每月 1000 条 AI 消息` (15)
- Subscription group display name (max 30): `Premium` (7)

### French - fr-FR

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 messages IA par mois` (25)
- Subscription group display name (max 30): `Premium` (7)

### German - de-DE

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 KI-Nachrichten pro Monat` (29)
- Subscription group display name (max 30): `Premium` (7)

### Hindi - hi

- Display name (max 30): `Premium` (7)
- Description (max 45): `हर महीने 1000 AI संदेश` (22)
- Subscription group display name (max 30): `Premium` (7)

### Japanese - ja

- Display name (max 30): `Premium` (7)
- Description (max 45): `毎月1000件のAIメッセージ` (15)
- Subscription group display name (max 30): `Premium` (7)

### Portuguese (Brazil) - pt-BR

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 mensagens de IA por mês` (28)
- Subscription group display name (max 30): `Premium` (7)

### Russian - ru

- Display name (max 30): `Премиум` (7)
- Description (max 45): `1000 сообщений ИИ в месяц` (25)
- Subscription group display name (max 30): `Премиум` (7)

### Spanish (Mexico) - es-MX

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 mensajes de IA al mes` (26)
- Subscription group display name (max 30): `Premium` (7)

### Spanish (Spain) - es-ES

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 mensajes de IA al mes` (26)
- Subscription group display name (max 30): `Premium` (7)

### Bangla - bn-BD

- Display name (max 30): `Premium` (7)
- Description (max 45): `প্রতি মাসে 1000 AI বার্তা` (25)
- Subscription group display name (max 30): `Premium` (7)

### Catalan - ca

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 missatges d’IA al mes` (26)
- Subscription group display name (max 30): `Premium` (7)

### Czech - cs

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 zpráv s AI měsíčně` (23)
- Subscription group display name (max 30): `Premium` (7)

### Danish - da

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI-beskeder om måneden` (27)
- Subscription group display name (max 30): `Premium` (7)

### Greek - el

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 μηνύματα AI τον μήνα` (25)
- Subscription group display name (max 30): `Premium` (7)

### Finnish - fi

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 tekoälyviestiä kuukaudessa` (31)
- Subscription group display name (max 30): `Premium` (7)

### Gujarati - gu-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `દર મહિને 1000 AI સંદેશા` (23)
- Subscription group display name (max 30): `Premium` (7)

### Hebrew - he

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 הודעות AI בחודש` (20)
- Subscription group display name (max 30): `Premium` (7)

### Croatian - hr

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI poruka mjesečno` (23)
- Subscription group display name (max 30): `Premium` (7)

### Hungarian - hu

- Display name (max 30): `Premium` (7)
- Description (max 45): `Havi 1000 AI-üzenet` (19)
- Subscription group display name (max 30): `Premium` (7)

### Indonesian - id

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 pesan AI per bulan` (23)
- Subscription group display name (max 30): `Premium` (7)

### Italian - it

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 messaggi IA al mese` (24)
- Subscription group display name (max 30): `Premium` (7)

### Kannada - kn-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `ತಿಂಗಳಿಗೆ 1000 AI ಸಂದೇಶಗಳು` (25)
- Subscription group display name (max 30): `Premium` (7)

### Korean - ko

- Display name (max 30): `Premium` (7)
- Description (max 45): `매월 AI 메시지 1000개` (15)
- Subscription group display name (max 30): `Premium` (7)

### Malayalam - ml-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `മാസം 1000 AI സന്ദേശങ്ങൾ` (23)
- Subscription group display name (max 30): `Premium` (7)

### Marathi - mr-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `दर महिन्याला 1000 AI संदेश` (26)
- Subscription group display name (max 30): `Premium` (7)

### Norwegian - no

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 KI-meldinger i måneden` (27)
- Subscription group display name (max 30): `Premium` (7)

### Dutch - nl-NL

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI-berichten per maand` (27)
- Subscription group display name (max 30): `Premium` (7)

### Punjabi - pa-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `ਹਰ ਮਹੀਨੇ 1000 AI ਸੁਨੇਹੇ` (23)
- Subscription group display name (max 30): `Premium` (7)

### Polish - pl

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 wiadomości AI miesięcznie` (30)
- Subscription group display name (max 30): `Premium` (7)

### Romanian - ro

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 de mesaje AI pe lună` (25)
- Subscription group display name (max 30): `Premium` (7)

### Slovak - sk

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 správ s AI mesačne` (23)
- Subscription group display name (max 30): `Premium` (7)

### Slovenian - sl-SI

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 sporočil UI na mesec` (25)
- Subscription group display name (max 30): `Premium` (7)

### Swedish - sv

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI-meddelanden per månad` (29)
- Subscription group display name (max 30): `Premium` (7)

### Tamil - ta-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `மாதம் 1000 AI செய்திகள்` (23)
- Subscription group display name (max 30): `Premium` (7)

### Telugu - te-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `నెలకు 1000 AI సందేశాలు` (22)
- Subscription group display name (max 30): `Premium` (7)

### Thai - th

- Display name (max 30): `Premium` (7)
- Description (max 45): `ข้อความ AI 1000 ข้อความต่อเดือน` (31)
- Subscription group display name (max 30): `Premium` (7)

### Turkish - tr

- Display name (max 30): `Premium` (7)
- Description (max 45): `Ayda 1000 AI mesajı` (19)
- Subscription group display name (max 30): `Premium` (7)

### Ukrainian - uk

- Display name (max 30): `Преміум` (7)
- Description (max 45): `1000 повідомлень ШІ на місяць` (29)
- Subscription group display name (max 30): `Преміум` (7)

### Urdu - ur-PK

- Display name (max 30): `Premium` (7)
- Description (max 45): `ہر ماہ 1000 AI پیغامات` (22)
- Subscription group display name (max 30): `Premium` (7)

### Vietnamese - vi

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 tin nhắn AI mỗi tháng` (26)
- Subscription group display name (max 30): `Premium` (7)

### Chinese (Traditional) - zh-Hant

- Display name (max 30): `Premium` (7)
- Description (max 45): `每月 1000 則 AI 訊息` (15)
- Subscription group display name (max 30): `Premium` (7)

### English (Australia) - en-AU

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI messages per month` (26)
- Subscription group display name (max 30): `Premium` (7)

### English (Canada) - en-CA

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI messages per month` (26)
- Subscription group display name (max 30): `Premium` (7)

### English (U.K.) - en-GB

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 AI messages per month` (26)
- Subscription group display name (max 30): `Premium` (7)

### French (Canada) - fr-CA

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 messages d’IA par mois` (27)
- Subscription group display name (max 30): `Premium` (7)

### Portuguese (Portugal) - pt-PT

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 mensagens de IA por mês` (28)
- Subscription group display name (max 30): `Premium` (7)

### Malay - ms

- Display name (max 30): `Premium` (7)
- Description (max 45): `1000 mesej AI sebulan` (21)
- Subscription group display name (max 30): `Premium` (7)

### Odia - or-IN

- Display name (max 30): `Premium` (7)
- Description (max 45): `ମାସକୁ 1000 AI ସନ୍ଦେଶ` (20)
- Subscription group display name (max 30): `Premium` (7)

## Google Play texts

Play shows up to four benefits. List only what the subscription adds: free
features such as sync are not subscription benefits.

Odia is absent from Google's [published app listing languages](https://support.google.com/googleplay/android-developer/answer/9844778?hl=en).
Subscription support depends on the [subscription picker check](google-play-subscriptions.md#finish-merchant-verification-and-read-back-the-catalog).
The Publisher API reports saved translations.

### Default - English (United States) - en-US

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI messages per month` (26)
- Description (max 80): `1000 AI messages per month.` (27)

### Arabic - ar

- Name (max 55): `بريميوم` (7)
- Benefit 1 (max 40): `1000 رسالة ذكاء اصطناعي شهريًا` (30)
- Description (max 80): `1000 رسالة ذكاء اصطناعي شهريًا.` (31)

### Chinese (Simplified) - zh-CN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `每月1000条AI消息` (11)
- Description (max 80): `每月1000条AI消息。` (12)

### French - fr-FR

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 messages IA par mois` (25)
- Description (max 80): `1000 messages IA par mois.` (26)

### German - de-DE

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 KI-Nachrichten pro Monat` (29)
- Description (max 80): `1000 KI-Nachrichten pro Monat.` (30)

### Hindi - hi-IN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `हर महीने 1000 AI संदेश` (22)
- Description (max 80): `हर महीने 1000 AI संदेश।` (23)

### Japanese - ja-JP

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `毎月1000件のAIメッセージ` (15)
- Description (max 80): `毎月1000件のAIメッセージ。` (16)

### Portuguese (Brazil) - pt-BR

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mensagens de IA por mês` (28)
- Description (max 80): `1000 mensagens de IA por mês.` (29)

### Russian - ru-RU

- Name (max 55): `Премиум` (7)
- Benefit 1 (max 40): `1000 сообщений ИИ в месяц` (25)
- Description (max 80): `1000 сообщений ИИ в месяц.` (26)

### Spanish (Latin America) - es-419

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mensajes de IA al mes` (26)
- Description (max 80): `1000 mensajes de IA al mes.` (27)

### Spanish (Spain) - es-ES

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mensajes de IA al mes` (26)
- Description (max 80): `1000 mensajes de IA al mes.` (27)

### Spanish (United States) - es-US

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mensajes de IA al mes` (26)
- Description (max 80): `1000 mensajes de IA al mes.` (27)

### Bulgarian - bg

- Name (max 55): `Премиум` (7)
- Benefit 1 (max 40): `1000 съобщения с ИИ на месец` (28)
- Description (max 80): `1000 съобщения с ИИ на месец.` (29)

### Bengali (Bangladesh) - bn-BD

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `প্রতি মাসে 1000 AI বার্তা` (25)
- Description (max 80): `প্রতি মাসে 1000 AI বার্তা।` (26)

### Catalan - ca

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 missatges d’IA al mes` (26)
- Description (max 80): `1000 missatges d’IA al mes.` (27)

### Czech - cs-CZ

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 zpráv s AI měsíčně` (23)
- Description (max 80): `1000 zpráv s AI měsíčně.` (24)

### Danish - da-DK

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI-beskeder om måneden` (27)
- Description (max 80): `1000 AI-beskeder om måneden.` (28)

### Greek - el-GR

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 μηνύματα AI τον μήνα` (25)
- Description (max 80): `1000 μηνύματα AI τον μήνα.` (26)

### Estonian - et

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI-sõnumit kuus` (20)
- Description (max 80): `1000 AI-sõnumit kuus.` (21)

### Persian - fa

- Name (max 55): `پریمیوم` (7)
- Benefit 1 (max 40): `ماهانه 1000 پیام هوش مصنوعی` (27)
- Description (max 80): `ماهانه 1000 پیام هوش مصنوعی.` (28)

### Finnish - fi-FI

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 tekoälyviestiä kuukaudessa` (31)
- Description (max 80): `1000 tekoälyviestiä kuukaudessa.` (32)

### Gujarati - gu

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `દર મહિને 1000 AI સંદેશા` (23)
- Description (max 80): `દર મહિને 1000 AI સંદેશા.` (24)

### Hebrew - iw-IL

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 הודעות AI בחודש` (20)
- Description (max 80): `1000 הודעות AI בחודש.` (21)

### Croatian - hr

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI poruka mjesečno` (23)
- Description (max 80): `1000 AI poruka mjesečno.` (24)

### Hungarian - hu-HU

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `Havi 1000 AI-üzenet` (19)
- Description (max 80): `Havi 1000 AI-üzenet.` (20)

### Indonesian - id

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 pesan AI per bulan` (23)
- Description (max 80): `1000 pesan AI per bulan.` (24)

### Icelandic - is-IS

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 skilaboð til gervigreindar á mánuði` (40)
- Description (max 80): `1000 skilaboð til gervigreindar á mánuði.` (41)

### Italian - it-IT

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 messaggi IA al mese` (24)
- Description (max 80): `1000 messaggi IA al mese.` (25)

### Kannada (India) - kn-IN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `ತಿಂಗಳಿಗೆ 1000 AI ಸಂದೇಶಗಳು` (25)
- Description (max 80): `ತಿಂಗಳಿಗೆ 1000 AI ಸಂದೇಶಗಳು.` (26)

### Korean - ko-KR

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `매월 AI 메시지 1000개` (15)
- Description (max 80): `매월 AI 메시지 1000개.` (16)

### Lithuanian - lt

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 DI žinučių per mėnesį` (26)
- Description (max 80): `1000 DI žinučių per mėnesį.` (27)

### Latvian - lv

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 MI ziņojumu mēnesī` (23)
- Description (max 80): `1000 MI ziņojumu mēnesī.` (24)

### Malayalam (India) - ml-IN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `മാസം 1000 AI സന്ദേശങ്ങൾ` (23)
- Description (max 80): `മാസം 1000 AI സന്ദേശങ്ങൾ.` (24)

### Marathi (India) - mr-IN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `दर महिन्याला 1000 AI संदेश` (26)
- Description (max 80): `दर महिन्याला 1000 AI संदेश.` (27)

### Dutch - nl-NL

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI-berichten per maand` (27)
- Description (max 80): `1000 AI-berichten per maand.` (28)

### Norwegian - no-NO

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 KI-meldinger i måneden` (27)
- Description (max 80): `1000 KI-meldinger i måneden.` (28)

### Punjabi - pa

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `ਹਰ ਮਹੀਨੇ 1000 AI ਸੁਨੇਹੇ` (23)
- Description (max 80): `ਹਰ ਮਹੀਨੇ 1000 AI ਸੁਨੇਹੇ।` (24)

### Polish - pl-PL

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 wiadomości AI miesięcznie` (30)
- Description (max 80): `1000 wiadomości AI miesięcznie.` (31)

### Romanian - ro

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 de mesaje AI pe lună` (25)
- Description (max 80): `1000 de mesaje AI pe lună.` (26)

### Slovak - sk

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 správ s AI mesačne` (23)
- Description (max 80): `1000 správ s AI mesačne.` (24)

### Slovenian - sl

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 sporočil AI na mesec` (25)
- Description (max 80): `1000 sporočil AI na mesec.` (26)

### Swedish - sv-SE

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI-meddelanden per månad` (29)
- Description (max 80): `1000 AI-meddelanden per månad.` (30)

### Swahili - sw

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `Ujumbe 1000 wa AI kwa mwezi` (27)
- Description (max 80): `Ujumbe 1000 wa AI kwa mwezi.` (28)

### Tamil (India) - ta-IN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `மாதம் 1000 AI செய்திகள்` (23)
- Description (max 80): `மாதம் 1000 AI செய்திகள்.` (24)

### Telugu (India) - te-IN

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `నెలకు 1000 AI సందేశాలు` (22)
- Description (max 80): `నెలకు 1000 AI సందేశాలు.` (23)

### Thai - th

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `ข้อความ AI 1000 ข้อความต่อเดือน` (31)
- Description (max 80): `ข้อความ AI 1000 ข้อความต่อเดือน` (31)

### Turkish - tr-TR

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `Ayda 1000 yapay zekâ mesajı` (27)
- Description (max 80): `Ayda 1000 yapay zekâ mesajı.` (28)

### Ukrainian - uk

- Name (max 55): `Преміум` (7)
- Benefit 1 (max 40): `1000 повідомлень ШІ на місяць` (29)
- Description (max 80): `1000 повідомлень ШІ на місяць.` (30)

### Urdu - ur

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `ہر ماہ 1000 AI پیغامات` (22)
- Description (max 80): `ہر ماہ 1000 AI پیغامات۔` (23)

### Vietnamese - vi

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 tin nhắn AI mỗi tháng` (26)
- Description (max 80): `1000 tin nhắn AI mỗi tháng.` (27)

### Zulu - zu

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `Imiyalezo ye-AI engu-1000 ngenyanga` (35)
- Description (max 80): `Imiyalezo ye-AI engu-1000 ngenyanga.` (36)

### Chinese (Hong Kong) - zh-HK

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `每月 1000 條 AI 訊息` (15)
- Description (max 80): `每月 1000 條 AI 訊息。` (16)

### Chinese (Traditional) - zh-TW

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `每月 1000 則 AI 訊息` (15)
- Description (max 80): `每月 1000 則 AI 訊息。` (16)

### English (Australia) - en-AU

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI messages per month` (26)
- Description (max 80): `1000 AI messages per month.` (27)

### English (Canada) - en-CA

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI messages per month` (26)
- Description (max 80): `1000 AI messages per month.` (27)

### English (United Kingdom) - en-GB

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 AI messages per month` (26)
- Description (max 80): `1000 AI messages per month.` (27)

### French (Canada) - fr-CA

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 messages d’IA par mois` (27)
- Description (max 80): `1000 messages d’IA par mois.` (28)

### Portuguese (Portugal) - pt-PT

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mensagens de IA por mês` (28)
- Description (max 80): `1000 mensagens de IA por mês.` (29)

### Malay - ms

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mesej AI sebulan` (21)
- Description (max 80): `1000 mesej AI sebulan.` (22)

### Malay (Malaysia) - ms-MY

- Name (max 55): `Premium` (7)
- Benefit 1 (max 40): `1000 mesej AI sebulan` (21)
- Description (max 80): `1000 mesej AI sebulan.` (22)
