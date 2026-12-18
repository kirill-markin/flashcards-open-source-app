# Lifetime Styles on Google Play

These are catalog inputs for an authorized operator. A saved product, an active
purchase option, a successful test payment and a public release each need separate
evidence. The [offer](premium-offer.md) and [ownership rules](premium-entitlements.md)
apply across stores.

## Product configuration

| Field | Value |
| --- | --- |
| `packageName` | `com.flashcardsopensourceapp.app` |
| `productId` | `styles_lifetime`, one-time product (Billing Library `INAPP`) |
| `purchaseOptions` | One **Buy** option with `purchaseOptionId` = `buy`. No rental, discount offer, trial or renewal. |
| `buyOption` | `legacyCompatible: true` for supported older Play versions, `multiQuantityEnabled: false` for one unit. |
| Fulfillment | Non-consumable. The server acknowledges the purchase. Never consume it or sell it again while owned. |
| Access | Permanent access to theme, accent color, review animations, chat suggestions and the app icon where supported. The AI allowance stays unchanged. |
| Tax category | Standard app/software category for digital in-app customization. Confirm the merchant's exact `taxAndComplianceSettings` and any regional overrides in Play before writing. Stop if the classification is unresolved. |
| `listings` | One `languageCode`, `title` and `description` per confirmed locale from [Google Play texts](#google-play-texts). Default `en-US`. |

## Prepare the catalog

1. Follow [Google Cloud access](android-ci-cd.md#google-cloud-access-and-device-preflight).
   Use the existing `play` operator identity for the selected developer account.
   Verify the package and app-scoped catalog permissions. On failure, stop and
   report the exact package mismatch or permission needed by the operator.
   Never expand the [runtime identity's permissions](google-play-subscriptions.md#read-back-runtime-access).
2. Read every page of [`monetization.onetimeproducts.list`](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.onetimeproducts/list)
   and check subscription IDs for a collision. Use the
   [one-time product model](https://support.google.com/googleplay/android-developer/answer/16430488?hl=en)
   throughout. Do not use legacy `inappproducts`. Capture the existing
   [subscription](subscription-store-metadata.md#google-play) including all regional
   prices, availability and trial terms. Leave `premium`, its only base plan
   `monthly` and offer `free-trial-7d` unchanged.
3. If the ID exists, read it and compare with the prepared values. Reuse an
   exact match and stop on conflicts. Only a successful, fully paginated
   inventory of the correct package can establish absence.

### Prepare regional prices

1. Request [`monetization.convertRegionPrices`](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization/convertRegionPrices)
   with `price` = `{"currencyCode":"USD","units":"9","nanos":990000000}`.
   Save the returned regions version, converted full price and currency per
   region. Confirm the US price is **USD 9.99**. Use a fresh one-time product
   preview in Play to check sellability and tax treatment separately.
2. Join each Play region to the canonical [country lists](../apps/backend/src/billing/regionalPricing/countries.json).
   Keep Play's full local equivalent for `fullPriceCountries`. For
   `discountedCountries`, choose the nearest permitted price to half that
   region's full equivalent (USD 4.99 reference). Record rounding and manual
   exceptions. Never halve a discounted amount or derive a price from Premium.
3. Reconcile all 43 full-price and 207 discounted codes, including `XK`.
   Keep unsupported or unavailable markets separate from price-bearing rows.
   A conversion alone does not establish availability. Resolve aliases,
   grouped regions and future-region defaults explicitly. Stop on unknown
   codes, conflicting bands, unexplained gaps or currency changes.
4. Save the dated matrix with the policy commit. For each region record Play
   code, policy code and band, purchase availability, tax basis, currency, full
   amount, target amount, exception and fresh readback. Build the Buy option's
   `regionalPricingAndAvailabilityConfigs` from this matrix, keyed by
   `regionCode` with separate `availability` and `price` values. Compare every
   row in the Play preview, including unavailable regions, before saving.

### Verify and activate Buy

1. Recheck absence immediately before creation. Only for a missing product, use
   [`monetization.onetimeproducts.patch`](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.onetimeproducts/patch)
   with `allowMissing=true`, the preview's `regionsVersion.version`,
   `updateMask=listings,purchaseOptions,taxAndComplianceSettings` and the
   complete product above. Omit the output-only purchase option state. This
   call can update an existing product. On an uncertain result read back before
   retrying. Never overwrite another editor's work.
2. Fetch a fresh [`monetization.onetimeproducts.get`](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.onetimeproducts/get).
   Compare package, product ID, all localized fields by language code, tax
   settings, the single Buy option and its flags. Compare the region set and
   availability first, then currency and exact `units`/`nanos` per price. Resolve
   any drift before activation. Recheck the subscription baseline separately.
3. For an authorized license test, complete the
   [RTDN setup](google-play-subscriptions.md#enable-one-time-product-notifications)
   through the transport test. Under **Products > One-time products**, activate
   only the verified `buy` option. Read it again and verify `ACTIVE` and the same
   settings. Activation is a catalog change that applies beyond the test track.
   Keep public app publication in the
   [coordinated release](release/android.md).
4. In the Play-installed internal build query `INAPP` separately from `SUBS`.
   Require `styles_lifetime` and `purchaseOptionId=buy` in
   `oneTimePurchaseOfferDetailsList`. Compare the displayed `formattedPrice` and
   currency with the tester's storefront and use that same option's `offerToken`.
   Missing Buy details must prevent this checkout. Complete the linked RTDN
   purchase and recovery checks before public sale.

## Google Play texts

Use the [subscription locale IDs](subscription-store-metadata.md#google-play-texts)
and the additional [Play listing locales](google-play-store-metadata.md#which-languages-live-in-this-file)
below. Verify each code in the one-time product language picker before submission.
Record unsupported codes explicitly and resolve unexpected omissions or aliases
before saving. Counts are Unicode code points inside the backticks. The copy
budget is 55 for the title and 80 for the description.

### Default - English (United States) - en-US

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### Arabic - ar

- Title (max 55): `تخصيص المظهر مدى الحياة` (23)
- Description (max 80): `ادفع مرة واحدة لفتح كل خيارات المظهر. يبقى حد رسائل الذكاء الاصطناعي كما هو.` (76)

### Chinese (Simplified) - zh-CN

- Title (max 55): `永久解锁全部外观设置` (10)
- Description (max 80): `一次付费，永久解锁所有外观设置。AI 消息额度不变。` (26)

### French - fr-FR

- Title (max 55): `Styles à vie` (12)
- Description (max 80): `Payez une fois pour tous les styles. Le quota de messages IA reste inchangé.` (76)

### German - de-DE

- Title (max 55): `Stile auf Lebenszeit` (20)
- Description (max 80): `Einmal zahlen, alle Stile freischalten. Dein KI-Nachrichtenlimit bleibt gleich.` (79)

### Hindi - hi-IN

- Title (max 55): `सभी स्टाइल हमेशा के लिए` (23)
- Description (max 80): `एक बार भुगतान करके सभी स्टाइल पाएँ। AI संदेशों की सीमा वही रहेगी।` (65)

### Japanese - ja-JP

- Title (max 55): `スタイルを永久にアンロック` (13)
- Description (max 80): `一度のお支払いですべてのスタイルが使えます。AIメッセージの上限は変わりません。` (40)

### Portuguese (Brazil) - pt-BR

- Title (max 55): `Estilos para sempre` (19)
- Description (max 80): `Pague uma vez por todos os estilos. O limite de mensagens de IA não muda.` (73)

### Russian - ru-RU

- Title (max 55): `Оформление навсегда` (19)
- Description (max 80): `Все настройки оформления за один платёж. Лимит сообщений ИИ не меняется.` (72)

### Spanish (Latin America) - es-419

- Title (max 55): `Estilos de por vida` (19)
- Description (max 80): `Paga una vez por todos los estilos. El límite de mensajes de IA no cambia.` (74)

### Spanish (Spain) - es-ES

- Title (max 55): `Estilos de por vida` (19)
- Description (max 80): `Paga una vez por todos los estilos. El límite de mensajes de IA no cambia.` (74)

### Spanish (United States) - es-US

- Title (max 55): `Estilos de por vida` (19)
- Description (max 80): `Paga una vez por todos los estilos. El límite de mensajes de IA no cambia.` (74)

### Bulgarian - bg

- Title (max 55): `Стилове завинаги` (16)
- Description (max 80): `Плащате веднъж за всички стилове. Лимитът за съобщения с ИИ остава същият.` (74)

### Bengali (Bangladesh) - bn-BD

- Title (max 55): `সব স্টাইল চিরদিনের জন্য` (23)
- Description (max 80): `একবার পেমেন্ট করে সব স্টাইল পান। AI বার্তার সীমা একই থাকবে।` (59)

### Catalan - ca

- Title (max 55): `Estils per sempre` (17)
- Description (max 80): `Paga un cop per tots els estils. El límit de missatges d’IA no canvia.` (70)

### Czech - cs-CZ

- Title (max 55): `Styly napořád` (13)
- Description (max 80): `Zaplaťte jednou za všechny styly. Limit zpráv s AI se nemění.` (61)

### Danish - da-DK

- Title (max 55): `Alle stilarter for altid` (24)
- Description (max 80): `Betal én gang for alle stilarter. Din grænse for AI-beskeder er uændret.` (72)

### Greek - el-GR

- Title (max 55): `Στυλ για πάντα` (14)
- Description (max 80): `Πληρώστε μία φορά για όλα τα στυλ. Το όριο μηνυμάτων AI δεν αλλάζει.` (68)

### Estonian - et

- Title (max 55): `Kõik stiilid alatiseks` (22)
- Description (max 80): `Üks makse avab kõik stiilid. AI-sõnumite limiit ei muutu.` (57)

### Persian - fa

- Title (max 55): `دسترسی همیشگی به سبک‌ها` (23)
- Description (max 80): `با یک پرداخت همهٔ سبک‌ها را باز کنید. سقف پیام‌های هوش مصنوعی تغییری نمی‌کند.` (77)

### Finnish - fi-FI

- Title (max 55): `Tyylit pysyvästi` (16)
- Description (max 80): `Saat kaikki tyylit kertamaksulla. Tekoälyviestien raja ei muutu.` (64)

### Gujarati - gu

- Title (max 55): `બધી સ્ટાઇલ કાયમ માટે` (20)
- Description (max 80): `એક વાર ચૂકવણી કરીને બધી સ્ટાઇલ મેળવો. AI સંદેશાની મર્યાદા એ જ રહેશે.` (68)

### Hebrew - iw-IL

- Title (max 55): `כל הסגנונות לתמיד` (17)
- Description (max 80): `תשלום חד־פעמי לכל הסגנונות. מכסת הודעות ה-AI נשארת ללא שינוי.` (61)

### Croatian - hr

- Title (max 55): `Stilovi zauvijek` (16)
- Description (max 80): `Platite jednom za sve stilove. Ograničenje broja AI poruka ostaje isto.` (71)

### Hungarian - hu-HU

- Title (max 55): `Stílusok örökre` (15)
- Description (max 80): `Egyszeri fizetéssel az összes stílus elérhető. Az AI-üzenetkeret nem változik.` (78)

### Indonesian - id

- Title (max 55): `Semua gaya selamanya` (20)
- Description (max 80): `Bayar sekali untuk semua gaya. Batas pesan AI tetap sama.` (57)

### Icelandic - is-IS

- Title (max 55): `Öll útlit til frambúðar` (23)
- Description (max 80): `Öll útlit gegn eingreiðslu. Sama hámark á fjölda skilaboða til gervigreindar.` (77)

### Italian - it-IT

- Title (max 55): `Stili per sempre` (16)
- Description (max 80): `Paga una volta per tutti gli stili. Il limite di messaggi IA non cambia.` (72)

### Kannada (India) - kn-IN

- Title (max 55): `ಎಲ್ಲಾ ಶೈಲಿಗಳು ಶಾಶ್ವತವಾಗಿ` (24)
- Description (max 80): `ಒಮ್ಮೆ ಪಾವತಿಸಿ ಎಲ್ಲಾ ಶೈಲಿಗಳನ್ನು ಪಡೆಯಿರಿ. AI ಸಂದೇಶಗಳ ಮಿತಿ ಬದಲಾಗುವುದಿಲ್ಲ.` (70)

### Korean - ko-KR

- Title (max 55): `모든 스타일 평생 이용` (12)
- Description (max 80): `한 번 결제하면 모든 스타일을 계속 이용할 수 있어요. AI 메시지 한도는 그대로예요.` (48)

### Lithuanian - lt

- Title (max 55): `Visi stiliai visam laikui` (25)
- Description (max 80): `Sumokėkite vieną kartą už visus stilius. DI žinučių limitas nesikeičia.` (71)

### Latvian - lv

- Title (max 55): `Visi stili uz visiem laikiem` (28)
- Description (max 80): `Maksājiet vienreiz par visiem stiliem. MI ziņojumu limits nemainās.` (67)

### Malayalam (India) - ml-IN

- Title (max 55): `എല്ലാ സ്റ്റൈലുകളും എന്നേക്കും` (29)
- Description (max 80): `ഒറ്റത്തവണ പണമടച്ച് എല്ലാ സ്റ്റൈലുകളും നേടൂ. AI സന്ദേശങ്ങളുടെ പരിധി മാറില്ല.` (75)

### Marathi (India) - mr-IN

- Title (max 55): `सर्व स्टाइल कायमच्या` (20)
- Description (max 80): `एकदा पैसे भरून सर्व स्टाइल मिळवा. AI संदेशांची मर्यादा बदलत नाही.` (65)

### Dutch - nl-NL

- Title (max 55): `Alle stijlen voor altijd` (24)
- Description (max 80): `Betaal één keer voor alle stijlen. Je limiet voor AI-berichten blijft gelijk.` (77)

### Norwegian - no-NO

- Title (max 55): `Alle stiler for alltid` (22)
- Description (max 80): `Betal én gang for alle stiler. Grensen for KI-meldinger er uendret.` (67)

### Punjabi - pa

- Title (max 55): `ਸਾਰੇ ਸਟਾਈਲ ਹਮੇਸ਼ਾ ਲਈ` (20)
- Description (max 80): `ਇੱਕ ਵਾਰ ਭੁਗਤਾਨ ਕਰਕੇ ਸਾਰੇ ਸਟਾਈਲ ਪਾਓ। AI ਸੁਨੇਹਿਆਂ ਦੀ ਸੀਮਾ ਨਹੀਂ ਬਦਲੇਗੀ।` (68)

### Polish - pl-PL

- Title (max 55): `Style na zawsze` (15)
- Description (max 80): `Zapłać raz za wszystkie style. Limit wiadomości AI pozostaje bez zmian.` (71)

### Romanian - ro

- Title (max 55): `Stiluri pe viață` (16)
- Description (max 80): `Plătești o dată pentru toate stilurile. Limita de mesaje AI rămâne aceeași.` (75)

### Slovak - sk

- Title (max 55): `Štýly navždy` (12)
- Description (max 80): `Zaplaťte raz za všetky štýly. Limit správ s AI sa nemení.` (57)

### Slovenian - sl

- Title (max 55): `Slogi za vedno` (14)
- Description (max 80): `Z enim plačilom dobite vse sloge. Omejitev števila sporočil AI ostane enaka.` (76)

### Swedish - sv-SE

- Title (max 55): `Alla stilar för alltid` (22)
- Description (max 80): `Betala en gång för alla stilar. Gränsen för AI-meddelanden är oförändrad.` (73)

### Swahili - sw

- Title (max 55): `Mitindo yote milele` (19)
- Description (max 80): `Lipa mara moja upate mitindo yote. Kikomo cha ujumbe wa AI hakibadiliki.` (72)

### Tamil (India) - ta-IN

- Title (max 55): `எல்லா பாணிகளும் நிரந்தரமாக` (26)
- Description (max 80): `ஒருமுறை பணம் செலுத்தி எல்லா பாணிகளையும் பெறுங்கள். AI செய்தி வரம்பு மாறாது.` (75)

### Telugu (India) - te-IN

- Title (max 55): `అన్ని స్టైల్‌లు శాశ్వతంగా` (25)
- Description (max 80): `ఒక్కసారి చెల్లించి అన్ని స్టైల్‌లను పొందండి. AI సందేశాల పరిమితి మారదు.` (70)

### Thai - th

- Title (max 55): `ปลดล็อกทุกสไตล์ถาวร` (19)
- Description (max 80): `จ่ายครั้งเดียวเพื่อใช้ทุกสไตล์ ขีดจำกัดข้อความ AI เท่าเดิม` (58)

### Turkish - tr-TR

- Title (max 55): `Tüm stiller ömür boyu` (21)
- Description (max 80): `Tek ödemeyle tüm stilleri açın. Yapay zekâ mesaj sınırı değişmez.` (65)

### Ukrainian - uk

- Title (max 55): `Оформлення назавжди` (19)
- Description (max 80): `Усі налаштування оформлення за один платіж. Ліміт повідомлень ШІ не змінюється.` (79)

### Urdu - ur

- Title (max 55): `تمام اسٹائل ہمیشہ کے لیے` (24)
- Description (max 80): `ایک بار ادائیگی کر کے تمام اسٹائل پائیں۔ AI پیغامات کی حد وہی رہے گی۔` (69)

### Vietnamese - vi

- Title (max 55): `Mọi kiểu giao diện trọn đời` (27)
- Description (max 80): `Thanh toán một lần cho mọi kiểu giao diện. Hạn mức tin nhắn AI không đổi.` (73)

### Zulu - zu

- Title (max 55): `Zonke izitayela impilo yonke` (28)
- Description (max 80): `Khokha kanye uthole zonke izitayela. Umkhawulo wemiyalezo ye-AI awushintshi.` (76)

### Chinese (Hong Kong) - zh-HK

- Title (max 55): `永久解鎖所有外觀設定` (10)
- Description (max 80): `一次付款，即可使用所有外觀設定。AI 訊息限額維持不變。` (28)

### Chinese (Traditional) - zh-TW

- Title (max 55): `永久解鎖所有外觀設定` (10)
- Description (max 80): `一次付費即可使用所有外觀設定。AI 訊息額度不變。` (25)

### English (Australia) - en-AU

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### English (Canada) - en-CA

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### English (United Kingdom) - en-GB

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### French (Canada) - fr-CA

- Title (max 55): `Styles à vie` (12)
- Description (max 80): `Payez une fois pour tous les styles. Le quota de messages d’IA reste le même.` (77)

### Portuguese (Portugal) - pt-PT

- Title (max 55): `Estilos para sempre` (19)
- Description (max 80): `Pague uma só vez por todos os estilos. O limite de mensagens de IA não muda.` (76)

### Malay - ms

- Title (max 55): `Semua gaya selamanya` (20)
- Description (max 80): `Bayar sekali untuk semua gaya. Had mesej AI kekal sama.` (55)

### Malay (Malaysia) - ms-MY

- Title (max 55): `Semua gaya selamanya` (20)
- Description (max 80): `Bayar sekali untuk semua gaya. Had mesej AI kekal sama.` (55)

## Additional Play listing locales

### Afrikaans - af

- Title (max 55): `Alle style lewenslank` (21)
- Description (max 80): `Betaal een keer vir alle style. Jou limiet vir KI-boodskappe bly dieselfde.` (75)

### Albanian - sq

- Title (max 55): `Të gjitha stilet përgjithmonë` (29)
- Description (max 80): `Paguani një herë për të gjitha stilet. Kufiri i mesazheve me IA nuk ndryshon.` (77)

### Amharic - am

- Title (max 55): `ሁሉም የገጽታ አማራጮች ለዘለቄታው` (21)
- Description (max 80): `አንድ ጊዜ ከፍለው ሁሉንም የገጽታ አማራጮች ያግኙ። የAI መልዕክቶች ገደብ አይለወጥም።` (55)

### Armenian - hy-AM

- Title (max 55): `Բոլոր ոճերն ընդմիշտ` (19)
- Description (max 80): `Բոլոր ոճերը՝ մեկ վճարումով։ ԱԲ հաղորդագրությունների սահմանաչափը չի փոխվի։` (73)

### Azerbaijani - az-AZ

- Title (max 55): `Bütün üslublar həmişəlik` (24)
- Description (max 80): `Bütün üslublar üçün bir dəfə ödəyin. Süni intellektlə mesaj limiti dəyişmir.` (76)

### Basque - eu-ES

- Title (max 55): `Estilo guztiak betiko` (21)
- Description (max 80): `Ordaindu behin estilo guztiengatik. AAren mezu-muga ez da aldatuko.` (67)

### Belarusian - be

- Title (max 55): `Афармленне назаўжды` (19)
- Description (max 80): `Усе стылі за адзін плацеж. Ліміт паведамленняў ШІ не змяняецца.` (63)

### Burmese - my-MM

- Title (max 55): `စတိုင်အားလုံး အမြဲသုံးခွင့်` (27)
- Description (max 80): `တစ်ခါပေးချေပြီး စတိုင်အားလုံး ရယူပါ။ AI မက်ဆေ့ချ် ကန့်သတ်ချက် မပြောင်းပါ။` (73)

### English (India) - en-IN

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### English (Singapore) - en-SG

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### English (South Africa) - en-ZA

- Title (max 55): `Lifetime Styles` (15)
- Description (max 80): `Pay once for all styles. Your AI message limit stays the same.` (62)

### Filipino - fil

- Title (max 55): `Lahat ng estilo habang-buhay` (28)
- Description (max 80): `Isang bayad para sa lahat ng estilo. Pareho pa rin ang limit sa mensahe sa AI.` (78)

### Galician - gl-ES

- Title (max 55): `Estilos para sempre` (19)
- Description (max 80): `Paga unha vez por todos os estilos. O límite de mensaxes de IA non cambia.` (74)

### Georgian - ka-GE

- Title (max 55): `ყველა სტილი სამუდამოდ` (21)
- Description (max 80): `ყველა სტილი ერთჯერადი გადახდით. AI შეტყობინებების ლიმიტი უცვლელია.` (66)

### Kazakh - kk

- Title (max 55): `Барлық стильдер мәңгілікке` (26)
- Description (max 80): `Бір рет төлеп, барлық стильді алыңыз. ЖИ хабарламаларының лимиті өзгермейді.` (76)

### Khmer - km-KH

- Title (max 55): `រចនាប័ទ្មទាំងអស់ជារៀងរហូត` (25)
- Description (max 80): `បង់ប្រាក់ម្តងសម្រាប់រចនាប័ទ្មទាំងអស់។ កម្រិតសារ AI មិនផ្លាស់ប្តូរទេ។` (68)

### Kyrgyz - ky-KG

- Title (max 55): `Бардык стилдер биротоло` (23)
- Description (max 80): `Бир жолу төлөп, бардык стилдерди алыңыз. ЖИ билдирүүлөрүнүн чеги өзгөрбөйт.` (75)

### Lao - lo-LA

- Title (max 55): `ທຸກຮູບແບບຕະຫຼອດໄປ` (17)
- Description (max 80): `ຈ່າຍຄັ້ງດຽວເພື່ອໃຊ້ທຸກຮູບແບບ. ຂີດຈຳກັດຂໍ້ຄວາມ AI ຍັງຄືເກົ່າ.` (60)

### Macedonian - mk-MK

- Title (max 55): `Сите стилови засекогаш` (22)
- Description (max 80): `Платете еднаш за сите стилови. Ограничувањето за пораки со ВИ останува исто.` (76)

### Mongolian - mn-MN

- Title (max 55): `Бүх загварыг насан туршдаа` (26)
- Description (max 80): `Нэг удаа төлөөд бүх загварыг ашиглаарай. AI мессежийн хязгаар өөрчлөгдөхгүй.` (76)

### Nepali - ne-NP

- Title (max 55): `सबै शैलीहरू सधैँका लागि` (23)
- Description (max 80): `एकपटक तिरेर सबै शैलीहरू पाउनुहोस्। AI सन्देशको सीमा उही रहन्छ।` (62)

### Persian (Iran) - fa-IR

- Title (max 55): `دسترسی همیشگی به سبک‌ها` (23)
- Description (max 80): `با یک پرداخت همهٔ سبک‌ها را باز کنید. سقف پیام‌های هوش مصنوعی تغییری نمی‌کند.` (77)

### Persian (United Arab Emirates) - fa-AE

- Title (max 55): `دسترسی همیشگی به سبک‌ها` (23)
- Description (max 80): `با یک پرداخت همهٔ سبک‌ها را باز کنید. سقف پیام‌های هوش مصنوعی تغییری نمی‌کند.` (77)

### Persian / Dari (Afghanistan) - fa-AF

- Title (max 55): `دسترسی همیشگی به سبک‌ها` (23)
- Description (max 80): `با یک پرداخت به همهٔ سبک‌ها دسترسی یابید. حد پیام‌های هوش مصنوعی تغییر نمی‌کند.` (79)

### Romansh - rm

- Title (max 55): `Tut ils stils per adina` (23)
- Description (max 80): `Pajai ina giada per tut ils stils. La limita da messadis d’IA resta la medema.` (78)

### Serbian - sr

- Title (max 55): `Сви стилови заувек` (18)
- Description (max 80): `Платите једном за све стилове. Ограничење броја порука са ВИ остаје исто.` (73)

### Sinhala - si-LK

- Title (max 55): `සියලුම මෝස්තර සදහටම` (19)
- Description (max 80): `එක් වරක් ගෙවා සියලුම මෝස්තර ලබා ගන්න. AI පණිවිඩ සීමාව වෙනස් නොවේ.` (65)

## Odia availability check

The Android app supports Odia (`or`). The [Play listing map](google-play-store-metadata.md#app-and-listing-locale-mappings)
has no matching store code. Keep this copy out of the request unless the one-time
product picker confirms an exact code. Record the result with the locale readback.

- Title (max 55): `ସବୁ ଶୈଳୀ ସବୁଦିନ ପାଇଁ` (20)
- Description (max 80): `ଥରେ ଦେୟ ଦେଇ ସବୁ ଶୈଳୀ ପାଆନ୍ତୁ। AI ସନ୍ଦେଶର ସୀମା ବଦଳିବ ନାହିଁ।` (58)
