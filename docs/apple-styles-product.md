# Apple styles purchase

[Catalog and App Review preparation](apple-subscriptions.md#one-time-styles-purchase)
uses these inputs for Nibomo's shared iPhone, iPad and Mac Catalyst listing.

## Product configuration

| Setting | Value |
| --- | --- |
| Apple app ID | `6760538964` |
| Bundle ID | `com.flashcards-open-source-app.app` |
| Product ID (`productId`) | `styles_lifetime` |
| Reference name (`name`) | `Styles Lifetime` |
| Type (`inAppPurchaseType`) | Non-Consumable (`NON_CONSUMABLE`, StoreKit `.nonConsumable`) |
| Family Sharing | Off (`familySharable: false`) |
| Billing | One payment, no subscription group, renewal or free trial |
| Access | Permanent [style settings](premium-offer.md) only. AI allowance stays unchanged. |
| Base price | USA USD 9.99 with [regional prices](apple-subscriptions.md#prices-and-availability) |

## Canonical English App Review notes

Copy only the text inside the block into the purchase's `reviewNote`
(1146 of 4000 characters, including line breaks).

```text
Styles Forever (styles_lifetime) is a one-time purchase for iPhone, iPad and Mac. It permanently unlocks the theme, accent color, review animations, AI chat suggestions and the app icon where supported. It has no renewal or trial and adds no AI messages.

Start as a new guest or use a free account. In Settings, under Style, open Accent color and choose Blue. This starts a five-minute preview. Choosing a color does not start a purchase. Select Keep my styles below the timer to see the selected settings, the local App Store price and the one-time terms. Select Buy lifetime styles for the displayed price to open Apple's confirmation.

Another route is Settings > Premium > Get lifetime styles only. To recover a previous purchase, use the same Apple Account and select Settings > Premium > Restore purchases.

The one-time offer is hidden for people who own styles, active Premium subscribers, trial users and holders of a lifetime Premium gift. A styles owner can still subscribe for more AI messages. At the chat limit, signing in may help a guest. Eligible accounts can choose Premium. The limit screen never offers the one-time purchase.
```

## App Store Connect texts

The headings follow the [App Store locale inventory](subscription-store-metadata.md#app-store-connect-texts).
Counts use Unicode code points, as in the [store input reader](../scripts/ios/subscription-localization-inputs.mts).

### English (U.S.) - en-US

- Display name (max 30): `Styles Forever` (14)
- Description (max 45): `Pay once to unlock all style settings` (37)

### Arabic - ar-SA

- Display name (max 30): `الأنماط مدى الحياة` (18)
- Description (max 45): `ادفع مرة واحدة لفتح كل إعدادات النمط` (36)

### Chinese (Simplified) - zh-Hans

- Display name (max 30): `永久解锁所有样式` (8)
- Description (max 45): `一次付费，即可使用所有样式设置` (15)

### French - fr-FR

- Display name (max 30): `Styles à vie` (12)
- Description (max 45): `Tous les réglages de style en un seul achat` (43)

### German - de-DE

- Display name (max 30): `Stile für immer` (15)
- Description (max 45): `Einmal zahlen, alle Stile freischalten` (38)

### Hindi - hi

- Display name (max 30): `हमेशा के लिए सभी स्टाइल` (23)
- Description (max 45): `एक बार भुगतान करके सभी स्टाइल पाएँ` (34)

### Japanese - ja

- Display name (max 30): `スタイルの永久利用` (9)
- Description (max 45): `一度の購入ですべてのスタイル設定を使えます` (21)

### Portuguese (Brazil) - pt-BR

- Display name (max 30): `Estilos para sempre` (19)
- Description (max 45): `Pague uma vez e libere todos os estilos` (39)

### Russian - ru

- Display name (max 30): `Оформление навсегда` (19)
- Description (max 45): `Все настройки оформления одним платежом` (39)

### Spanish (Mexico) - es-MX

- Display name (max 30): `Estilos para siempre` (20)
- Description (max 45): `Desbloquea todos los estilos con un solo pago` (45)

### Spanish (Spain) - es-ES

- Display name (max 30): `Estilos para siempre` (20)
- Description (max 45): `Todos los ajustes de estilo en un solo pago` (43)

### Bangla - bn-BD

- Display name (max 30): `সব স্টাইল চিরদিনের জন্য` (23)
- Description (max 45): `একবার কিনে সব স্টাইল ব্যবহার করুন` (33)

### Catalan - ca

- Display name (max 30): `Estils per sempre` (17)
- Description (max 45): `Un sol pagament per a tots els estils` (37)

### Czech - cs

- Display name (max 30): `Styly napořád` (13)
- Description (max 45): `Jednou platbou odemknete všechny styly` (38)

### Danish - da

- Display name (max 30): `Stilarter for altid` (19)
- Description (max 45): `Betal én gang for alle stilindstillinger` (40)

### Greek - el

- Display name (max 30): `Στυλ για πάντα` (14)
- Description (max 45): `Όλες οι ρυθμίσεις στυλ με μία πληρωμή` (37)

### Finnish - fi

- Display name (max 30): `Tyylit pysyvästi` (16)
- Description (max 45): `Kaikki tyyliasetukset kertamaksulla` (35)

### Gujarati - gu-IN

- Display name (max 30): `બધી શૈલીઓ કાયમ માટે` (19)
- Description (max 45): `એક જ ચુકવણીમાં બધી શૈલીઓ મેળવો` (30)

### Hebrew - he

- Display name (max 30): `סגנונות לכל החיים` (17)
- Description (max 45): `כל הגדרות הסגנון בתשלום חד־פעמי` (31)

### Croatian - hr

- Display name (max 30): `Stilovi zauvijek` (16)
- Description (max 45): `Sve postavke stila uz jednokratno plaćanje` (42)

### Hungarian - hu

- Display name (max 30): `Stílusok örökre` (15)
- Description (max 45): `Minden stílusbeállítás egyszeri díjért` (38)

### Indonesian - id

- Display name (max 30): `Gaya selamanya` (14)
- Description (max 45): `Bayar sekali untuk semua pengaturan gaya` (40)

### Italian - it

- Display name (max 30): `Stili per sempre` (16)
- Description (max 45): `Tutti gli stili con un unico pagamento` (38)

### Kannada - kn-IN

- Display name (max 30): `ಎಲ್ಲ ಶೈಲಿಗಳು ಶಾಶ್ವತವಾಗಿ` (23)
- Description (max 45): `ಒಮ್ಮೆ ಪಾವತಿಸಿ ಎಲ್ಲ ಶೈಲಿಗಳನ್ನು ಪಡೆಯಿರಿ` (37)

### Korean - ko

- Display name (max 30): `스타일 평생 이용권` (10)
- Description (max 45): `한 번의 구매로 모든 스타일 설정을 이용하세요` (25)

### Malayalam - ml-IN

- Display name (max 30): `എല്ലാ ശൈലികളും എന്നേക്കും` (25)
- Description (max 45): `ഒറ്റത്തവണ പണമടച്ച് എല്ലാ ശൈലികളും നേടൂ` (38)

### Marathi - mr-IN

- Display name (max 30): `सर्व शैली कायमच्या` (18)
- Description (max 45): `एकदाच पैसे देऊन सर्व शैली मिळवा` (31)

### Norwegian - no

- Display name (max 30): `Stiler for alltid` (17)
- Description (max 45): `Betal én gang for alle stilinnstillinger` (40)

### Dutch - nl-NL

- Display name (max 30): `Stijlen voor altijd` (19)
- Description (max 45): `Betaal één keer voor alle stijlinstellingen` (43)

### Punjabi - pa-IN

- Display name (max 30): `ਸਾਰੀਆਂ ਸ਼ੈਲੀਆਂ ਹਮੇਸ਼ਾ ਲਈ` (24)
- Description (max 45): `ਇੱਕ ਵਾਰ ਭੁਗਤਾਨ ਕਰਕੇ ਸਾਰੀਆਂ ਸ਼ੈਲੀਆਂ ਪਾਓ` (38)

### Polish - pl

- Display name (max 30): `Style na zawsze` (15)
- Description (max 45): `Wszystkie ustawienia stylu za jedną opłatą` (42)

### Romanian - ro

- Display name (max 30): `Stiluri pe viață` (16)
- Description (max 45): `Toate setările de stil cu o singură plată` (41)

### Slovak - sk

- Display name (max 30): `Štýly navždy` (12)
- Description (max 45): `Jednou platbou odomknete všetky štýly` (37)

### Slovenian - sl-SI

- Display name (max 30): `Slogi za vedno` (14)
- Description (max 45): `Vse nastavitve sloga z enkratnim plačilom` (41)

### Swedish - sv

- Display name (max 30): `Stilar för alltid` (17)
- Description (max 45): `Alla stilinställningar för en engångsavgift` (43)

### Tamil - ta-IN

- Display name (max 30): `எல்லா பாணிகளும் நிரந்தரமாக` (26)
- Description (max 45): `ஒரே கட்டணத்தில் அனைத்துப் பாணிகளும்` (35)

### Telugu - te-IN

- Display name (max 30): `అన్ని శైలులూ శాశ్వతంగా` (22)
- Description (max 45): `ఒకేసారి చెల్లించి అన్ని శైలులనూ పొందండి` (39)

### Thai - th

- Display name (max 30): `สไตล์ตลอดชีพ` (12)
- Description (max 45): `จ่ายครั้งเดียวเพื่อใช้ได้ทุกสไตล์` (33)

### Turkish - tr

- Display name (max 30): `Ömür boyu stiller` (17)
- Description (max 45): `Tek ödemeyle tüm stil ayarlarını açın` (37)

### Ukrainian - uk

- Display name (max 30): `Оформлення назавжди` (19)
- Description (max 45): `Усі налаштування оформлення одним платежем` (42)

### Urdu - ur-PK

- Display name (max 30): `تمام انداز ہمیشہ کے لیے` (23)
- Description (max 45): `ایک بار ادائیگی کر کے تمام انداز پائیں` (38)

### Vietnamese - vi

- Display name (max 30): `Phong cách trọn đời` (19)
- Description (max 45): `Thanh toán một lần để mở khóa mọi phong cách` (44)

### Chinese (Traditional) - zh-Hant

- Display name (max 30): `永久解鎖所有樣式` (8)
- Description (max 45): `一次付費，即可使用所有樣式設定` (15)

### English (Australia) - en-AU

- Display name (max 30): `Styles Forever` (14)
- Description (max 45): `Pay once to unlock all style settings` (37)

### English (Canada) - en-CA

- Display name (max 30): `Styles Forever` (14)
- Description (max 45): `Pay once to unlock all style settings` (37)

### English (U.K.) - en-GB

- Display name (max 30): `Styles Forever` (14)
- Description (max 45): `Pay once to unlock all style settings` (37)

### French (Canada) - fr-CA

- Display name (max 30): `Styles à vie` (12)
- Description (max 45): `Tous les réglages de style en un seul achat` (43)

### Portuguese (Portugal) - pt-PT

- Display name (max 30): `Estilos para sempre` (19)
- Description (max 45): `Pague uma vez e desbloqueie todos os estilos` (44)

### Malay - ms

- Display name (max 30): `Gaya selamanya` (14)
- Description (max 45): `Bayar sekali untuk semua tetapan gaya` (37)

### Odia - or-IN

- Display name (max 30): `ସବୁ ଶୈଳୀ ସବୁଦିନ ପାଇଁ` (20)
- Description (max 45): `ଥରେ ଦେୟ ଦେଇ ସବୁ ଶୈଳୀ ପାଆନ୍ତୁ` (28)
