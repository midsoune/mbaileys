# دليل أقسام المشروع

هاد الدليل كيعطي نظرة على تنظيم Baileys: شنو كيدير كل قسم، شنو أهم الدوال اللي فيه، وكيفاش كتستعمل الواجهة العامة. الأمثلة بـJavaScript وكتفترض أن المشروع مثبت فالتطبيق ديالك.

> الأسماء الداخلية كتقدر تتبدل مع تحديثات WhatsApp أو المشروع. هاد الدليل كيركز على الواجهات الرئيسية، وماشي مرجع لكل دالة داخلية.

## 1. نظرة عامة على طريقة الخدمة

التدفق العام ديال الاتصال والرسائل كيدوز تقريبا بهاد الشكل:

```text
makeWASocket(config)
        │
        ├── Socket/Client: اتصال WebSocket والعقد الثنائية
        ├── Socket: مجموعات، رسائل، حضور، استعلامات
        ├── Signal: تشفير الجلسات والرسائل
        └── Utils: المصادقة، تحليل الرسائل، الوسائط، المساعدات
                 │
                 └── sock.ev: أحداث الاتصال والرسائل والتحديثات
```

`makeWASocket` كيركب إعدادات الاتصال وكيعطيك `sock`. التطبيق كيسمع للأحداث فـ`sock.ev` وكيستعمل دوال `sock` للإرسال والاستعلام. حالة الدخول ومفاتيح التشفير خاصهم يتحفظو بين مرات التشغيل.

## 2. تشغيل سريع

```js
const makeWASocket = require('baileys').default
const {
  useMultiFileAuthState,
  DisconnectReason
} = require('baileys')

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth')
  const sock = makeWASocket({ auth: state })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) console.log('مسح QR باستعمال WhatsApp')
    if (connection === 'open') console.log('الاتصال خدام')

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code !== DisconnectReason.loggedOut) {
        void start()
      } else {
        console.log('الجلسة تسجلات خروجها؛ خاص تسجيل الدخول من جديد')
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const message of messages) {
      if (message.key.fromMe || !message.key.remoteJid) continue
      await sock.sendMessage(message.key.remoteJid, { text: 'وصلاتني رسالتك' })
    }
  })
}

void start()
```

> المثال كيبين الفكرة العامة؛ فالتطبيق الحقيقي زيد معالجة للأخطاء، وما تعاودش الاتصال إلا حسب `DisconnectReason` وحالة التطبيق.

### الربط بكود الاقتران (بلا QR)

إلا بغيتي تربط برقم الهاتف بلا QR، طلب كود الاقتران من `sock` قبل ما يتفتح الاتصال. الرقم خاصو يكون بالصيغة الدولية بلا `+` (مثال: `2126...` للمغرب):

```js
const sock = makeWASocket({ auth: state, printQRInTerminal: false })

if (!sock.authState.creds.registered) {
  const code = await sock.requestPairingCode('212600000000')
  console.log('كود الربط:', code)
}
```

## 3. `lib/Socket` — الاتصال وواجهات WhatsApp

هاد الطبقة كتجمع أجزاء الاتصال وكتخرج socket واحد للتطبيق.

| الملف | الدور |
|---|---|
| `socket.js` | فتح WebSocket، إرسال/استقبال الاستعلامات، وربط الردود بمعرّفاتها. |
| `Client/` | نقل بيانات WhatsApp الثنائية عبر WebSocket. |
| `chats.js` | المحادثات، الحضور، الملف الشخصي، إعدادات المستخدم والإشعارات. |
| `messages-send.js` | تجهيز الرسائل، تشفيرها، رفع الوسائط وإرسالها. |
| `messages-recv.js` | استقبال الرسائل والإيصالات والإشعارات، ثم إصدار الأحداث. |
| `groups.js` | إنشاء المجموعات، قراءة بياناتها وتحديث أعضائها وإعداداتها. |
| `username.js` | حل أسماء المستخدمين وربطها بهويات WhatsApp. |
| `business.js` | الملف التجاري والكتالوج والمنتجات. |
| `newsletter.js` | استعلامات وقنوات/نشرات WhatsApp. |
| `usync.js` | تنسيق استعلامات USync لمعلومات المستخدمين والأجهزة والهويات. |
| `mex.js`, `mex-argo.js` | طبقة استعلامات داخلية لبعض واجهات WhatsApp. |
| `status-actions.js` | عمليات الحالة: مفاتيح رسائل الحالة وحالات المجموعات. |
| `send-private-relay.js` | إرسال محتوى خاص لكل مشارك داخل مجموعة (SPR) — شوف قسم الإضافات. |
| `index.js` | تجميع الـsocket وتصدير `sock` مع الدوال الإضافية ديال الفورك. |

### دوال شائعة على `sock`

- `makeWASocket(config)`: إنشاء الاتصال مع الإعدادات الافتراضية.
- `sock.sendMessage(jid, content, options)`: إرسال نص أو وسائط أو محتوى رسالة آخر.
- `sock.readMessages(keys)`: إرسال إيصالات القراءة لمفاتيح الرسائل.
- `sock.sendPresenceUpdate(type, jid)`: تحديث الحضور، مثل الكتابة أو التوقف.
- `sock.onWhatsApp(target)`: التحقق من رقم أو JID أو اسم مستخدم.
- `sock.resolveUsername(username)` و`sock.resolveUsernames(usernames)`: حل أسماء المستخدمين.
- `sock.groupMetadata(jid)` وواجهات `group*`: الاستعلام عن المجموعات وتعديلها.
- `sock.requestPairingCode(phoneNumber)`: طلب كود الاقتران للربط برقم الهاتف.
- `sock.ev.on(event, handler)`: استقبال أحداث socket.

### مثال: إرسال نص ووسائط

```js
await sock.sendMessage('212600000000@s.whatsapp.net', {
  text: 'السلام'
})

await sock.sendMessage('212600000000@s.whatsapp.net', {
  image: { url: './photo.jpg' },
  caption: 'تصويرة'
})

await sock.sendMessage('212600000000@s.whatsapp.net', {
  audio: { url: './audio.mp3' },
  mimetype: 'audio/mpeg',
  ptt: false
})
```

رفع الوسائط وتشفيرها كيديرهم مسار الإرسال؛ التطبيق كيعطي المحتوى والخيارات المناسبة لنوع الرسالة.

### مثال: متابعة الأحداث

من الأحداث المستعملة بزاف:

- `connection.update`: تغييرات الاتصال وQR.
- `creds.update`: تبدلات بيانات المصادقة، وخاص تتحفظ.
- `messages.upsert`: رسائل جديدة أو متزامنة.
- `messages.update`: تحديث حالة/محتوى رسالة.
- `messages.delete`: حذف رسائل.
- `groups.update` و`group-participants.update`: تغييرات المجموعات.
- `chats.update` و`contacts.update`: تحديث بيانات المحادثات وجهات الاتصال.

```js
sock.ev.on('messages.upsert', ({ messages, type }) => {
  console.log('نوع التحديث:', type)
  for (const message of messages) {
    console.log(message.key.remoteJid, message.key.id)
  }
})
```

## 4. `lib/Utils` — أدوات مساعدة

هاد القسم كيوفر دوال كتستعملها الطبقات الأخرى، وكاين منه دوال مصدّرة للاستعمال المباشر.

| الملف أو المجموعة | الدور وأمثلة أسماء |
|---|---|
| `use-multi-file-auth-state.js` | `useMultiFileAuthState`: تخزين بيانات الدخول والمفاتيح فمجلد. |
| `use-single-file-auth-state.js`, `use-mongo-file-auth-state.js` | طرق أخرى لحفظ/استرجاع حالة المصادقة. |
| `messages.js`, `process-message.js`, `decode-wa-message.js` | قراءة محتوى الرسالة، تحويلها، واستخراج النصوص والأنواع. |
| `messages-media.js`, `message-composer.js` | تنزيل/رفع الوسائط وتجهيز الرسائل. |
| `history.js`, `event-buffer.js`, `baileys-event-stream.js` | معالجة سجل الرسائل والأحداث وتجميعها. |
| `jid-plotting.js` | أدوات عرض وتحليل JID ومعلومات المرسل. |
| `username.js` | `normalizeUsername`, `isValidUsername`, `resolveMessageTarget`. |
| `chat-control.js` | أدوات الكتابة، تثبيت الرسائل، وإيصالات القراءة. |
| `chat-utils.js` | أدوات المحادثات. |
| `message-search.js` | `extractMessageText`, `searchMessages`, `searchMessagesRegex`. |
| `vcard.js` | `generateVCard`, `parseVCard`, `createContactCard(s)`. |
| `status-posting.js` | إنشاء أنواع رسائل الحالة والصور والفيديو والصوت. |
| `NewsStatus.js` | `makeNewsletterStatusSender`: إرسال الحالة للقنوات (نص/صورة/فيديو/GIF/صوت + تفاعلات). |
| `interactive-message.js`, `templates.js`, `rich-message-utils.js` | إنشاء القوائم والأزرار والقوالب والرسائل المركبة. |
| `native-flow.js` | تحليل والتعامل مع ردود native flow. |
| `link-preview.js`, `crypto.js`, `auth-utils.js`, `signal.js` | معاينة الروابط، التشفير ومساعدات المصادقة وSignal. |
| `generics.js` | `Browsers`، `fetchLatestBaileysVersion`، `fetchLatestWaWebVersion`، وأدوات عامة. |
| `business.js` | مساعدات الأعمال (Utils). |
| `channel-policy.js` | سياسات القنوات. |
| `group-history.js` | سجل المجموعات. |
| `group-wallpaper.js` | خلفيات المجموعات. |
| `identity-change-handler.js` | معالجة تغيير الهوية. |
| `logger.js` | إعداد السجل. |
| `lt-hash.js` | تجزئة LT. |
| `make-mutex.js` | mutex للعمليات المتزامنة. |
| `mathjax.js` | تحميل mathjax الاختياري. |
| `message-retry-manager.js` | إدارة إعادة محاولة الرسائل. |
| `message-security.js` | أمان الرسائل. |
| `modern-messages.js` | `prepareModernMessageContent`. |
| `newsletter-live-update-utils.js` | تحديثات القنوات الحية. |
| `noise-handler.js` | معالج Noise. |
| `scheduled-message.js` | الرسائل المجدولة. |
| `validate-connection.js` | التحقق من الاتصال. |
| `__tests__/` | اختبارات Utils. |

### مثال: حفظ بيانات المصادقة

```js
const { state, saveCreds } = await useMultiFileAuthState('./auth')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

`useMultiFileAuthState` مناسب للتجارب والبدايات. فالإنتاج، من الأفضل تخزين المفاتيح بشكل دائم وآمن فقاعدة بيانات مناسبة، مع حفظ تحديثاتها كاملة.

## 5. `lib/Signal` — التشفير والجلسات

كيحتوي طبقة Signal لتشفير الرسائل وإدارة مفاتيح الجلسات الفردية والجماعية. كتستعملو `Socket` داخليا، وما خاصش التطبيق عادة ينشئ `GroupCipher` أو يشفّر الرسائل بيده.

أهم المكونات:

- `libsignal.js`: إنشاء مستودع Signal وربط التشفير بمخزن المفاتيح.
- `Group/`: مفاتيح المجموعات وتوزيع مفاتيح المرسل وتشفير/فك تشفير رسائل المجموعة (`group_cipher.js`، `sender-key-*.js`، `keyhelper.js`...).
- `lid-mapping.js`: `LIDMappingStore` لتخزين العلاقة بين LID وPN واسترجاعها.

أهم دوال ربط LID/PN داخل `LIDMappingStore`:

- `storeLIDPNMappings([{ lid, pn }])`: حفظ الربط بالاتجاهين.
- `getLIDForPN(pn)`: إيجاد LID الموافق لرقم الهاتف.
- `getPNForLID(lid)`: إيجاد JID رقم الهاتف الموافق لـLID.

هاد الربط كيتغذى كذلك من استعلامات USync. ما تفترضش أن كل LID عندو mapping محلي قبل ما يتوفر من الشبكة أو التخزين.

```js
const result = await sock.onWhatsApp('212600000000')
console.log(result?.[0]?.jid, result?.[0]?.lid)
```

## 6. `lib/Store` — تخزين المحادثات والرسائل

المخزن كيجمع الأحداث فحالة قابلة للاستعلام، ولكن خاص يبقى معروف أن المخزن فالذاكرة كيمشي ملي كيتسدّ البرنامج.

- `index.js`: نقطة دخول المخزن وتصديره.
- `makeInMemoryStore({ socket, logger })`: إنشاء مخزن للمحادثات والرسائل وجهات الاتصال.
- `store.bind(sock.ev)`: ربط المخزن بأحداث socket وتحديث الحالة تلقائيا.
- `store.readFromFile(path)` و`store.writeToFile(path)`: تحميل/حفظ snapshot محلي عند الحاجة.
- `make-ordered-dictionary.js`: بنية مرتبة لرسائل المحادثة والبيانات المفهرسة.
- `make-cache-manager-store.js`: مساعد تخزين حالة المصادقة باستعمال `cache-manager`.
- `object-repository.js`: مخزن كائنات مفهرس بالمعرّف.

```js
const { makeInMemoryStore } = require('baileys')
const store = makeInMemoryStore({ socket: sock })

store.bind(sock.ev)

const latest = store.messages['212600000000@s.whatsapp.net']?.array.at(-1)
console.log(latest?.message)
```

للتخزين الدائم أو متعدد العمليات، استعمل تخزين خارجي؛ ما تعتمدش على `makeInMemoryStore` كقاعدة بيانات دائمة.

## 7. `lib/Types` — أنواع البيانات والعقود

كيحدد الأشكال المتوقعة لبيانات المصادقة، الرسائل، الأحداث، المجموعات، جهات الاتصال والـsocket. فـJavaScript كتفيد هاد العقود لفهم شكل البيانات؛ وفـTypeScript كتساعد المحرر والمترجم يكشفو أخطاء النوع.

أمثلة الملفات: `Message.js`, `Events.js`, `Socket.js`, `Auth.js`, `GroupMetadata.js`, `Chat.js`, `Contact.js`, `Username.js`, `Call.js`, `Newsletter.js`, `Product.js`, `Label.js`, `LabelAssociation.js`, `MexUpdates.js`, `RichType.js`, `Signal.js`, `State.js`, `USync.js`, `Bussines.js`.

- `DisconnectReason`: رموز إغلاق الاتصال بحال `loggedOut` و`connectionClosed`.
- أنواع الأحداث كتحدد payload ديال كل event.
- أنواع الرسائل كتحدد `key`, `message`, وبيانات المرسل/المحادثة.

```js
sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'close') {
    console.log(lastDisconnect?.error?.output?.statusCode)
  }
})
```

## 8. `lib/Defaults` — الإعدادات الافتراضية والثوابت

`DEFAULT_CONNECTION_CONFIG` كيحدد القيم الافتراضية للاتصال، المهلات، إعادة المحاولة، السجل وسلوك مزامنة التاريخ. `makeWASocket` كيدمج هاد القيم مع إعدادات التطبيق، والقيمة اللي كتمرر كتغلب الافتراضية.

كاينين كذلك ثوابت لمسارات وأنواع الوسائط، إعدادات الكاش، حدود المفاتيح، وعناوين WhatsApp.

```js
const sock = makeWASocket({
  auth: state,
  connectTimeoutMs: 30_000,
  syncFullHistory: false,
  markOnlineOnConnect: false
})
```

بدل غير الخيارات اللي محتاجها؛ ما تبدلش ثوابت البروتوكول إلا إلا كنت عارف أثرها.

### نسخة واتساب ويب

`lib/Defaults/baileys-version.json` كيحدد نسخة WhatsApp Web اللي كيتصل بها الـsocket (حالياً `[2, 3000, 1056715197]`)، و`DEFAULT_CONNECTION_CONFIG.version` كياخد قيمتو منو. `phonenumber-mcc.json` كيحتوي رموز MCC ديال أرقام الهواتف.

كيفاش كتتحدد النسخة وقت التشغيل:

- `fetchLatestBaileysVersion()` (من `lib/Utils/generics.js`): كيجيب النسخة من `lib/Defaults/baileys-version.json` ديال innovatorssoft على GitHub، وإلا ما وصلش كيرجع للملف المحلي.
- `fetchLatestWaWebVersion()`: كيجيب `client_revision` الحالي من `web.whatsapp.com/sw.js` وكيبني `[2, 3000, <revision>]`.

لتحديث النسخة: بدل القيمة فـ`lib/Defaults/baileys-version.json`. ملاحظة: أمر `npm run update:version` ما خدامش حالياً حيت `scripts/update-version.js` ما كاينش فالمشروع. ونسخة الحزمة فـ`package.json` (حاليا `7.4.7`) ماشي هي نسخة واتساب ويب — هادي نسخة الحزمة نفسها.

## 9. `lib/WABinary` — ترميز بروتوكول العقد

WhatsApp كيتواصل بعقد ثنائية. هاد القسم كيعالج التحويل بينها وبين كائنات JavaScript:

- `encodeBinaryNode(node)`: تحويل عقدة البروتوكول إلى بيانات ثنائية.
- `decodeBinaryNode(buffer)`: قراءة بيانات ثنائية وتحويلها لعقدة.
- `jid-utils.js`: `jidDecode`, `jidEncode`، وفحوصات بحال `isJidUser`, `isLidUser`, `isJidGroup`.
- `generic-utils.js`: قراءة الأبناء والتحقق من العقد.
- `constants.js`, `types.js`: قاموس الوسوم والثوابت والأنواع الثنائية.

```js
const { jidDecode, jidEncode, isLidUser } = require('baileys')

const parsed = jidDecode('212600000000:0@s.whatsapp.net')
const normalized = jidEncode(parsed.user, parsed.server)
console.log(normalized, isLidUser('123456789@lid'))
```

`jidDecode` كيعطي أجزاء JID؛ ماشي بالضرورة كيدير تحويل بين هوية PN وLID. التحويل بيناتهم مسؤولية mapping ديال Signal/USync.

## 10. `lib/WAUSync` — مزامنة واستعلامات المستخدمين

USync كيبني استعلامات مركبة على مجموعة مستخدمين وبروتوكول واحد أو أكثر، ومن بعد كيفسر الرد. البروتوكولات الموجودة كتغطي معلومات الاتصال، الجهاز، LID، الحالة، اسم المستخدم، وخصائص أخرى.

- `USyncQuery`: `withUser`, `withContext`, `withMode` وإضافة بروتوكول مثل `withLIDProtocol()` أو `withContactProtocol()`.
- `USyncUser`: بناء مستخدم عن طريق `withId`, `withPhone`, `withLid`, أو `withUsername`.
- `Protocols/`: تنفيذ محلل الطلب والرد لكل نوع معلومات.
- `sock.onWhatsApp(...)`: واجهة أبسط كتستعمل USync للتحقق من أرقام/JIDs وأسماء المستخدمين.

```js
const users = await sock.onWhatsApp(
  '+212600000000',
  '123456789@lid',
  '@some_username'
)
console.log(users)
```

النتائج كتختلف حسب المعطيات اللي رجعات من WhatsApp؛ تعامل مع `jid`, `lid`, `pn` والحقول الاختيارية كقيم ممكن تغيب.

## 11. `lib/WAM` — رسائل واستعلامات WAM

كيجمع بناء وترميز بيانات WAM وبعض الثوابت المرتبطة بها. `BinaryInfo` و`encode` مكونات داخلية كتستعملها أجزاء الاتصال لإرسال بيانات البروتوكول. ماشي واجهة إرسال رسائل المستخدم العادية؛ للإرسال استعمل `sock.sendMessage`.

## 12. `WAProto/` — مخططات Protobuf

هاد المجلد فيه تعريفات protobuf المولدة وبنية رسائل WhatsApp (`WAProto.proto` وواجهات JavaScript المرافقة). كيتستعمل فقراءة/إنشاء الرسائل البنيوية ومفاتيح المزامنة.

- `proto`: نقطة الدخول لتعريفات الرسائل.
- `proto.Message`: أنواع الرسائل ومحتوياتها.
- `fromObject`, `encode`, `decode`: عمليات التحويل والترميز اللي كتوفرها protobufjs حسب النوع.

ما تحيدش حقول فردية من المخطط المولد بلا تحديث متناسق للمخطط والملفات الناتجة؛ هاد الشي يقدر يكسر التوافق حتى إلا ما كانش عندك ميزة كتستعمل الحقل مباشرة.

## 13. `lib/Builders` — بناء الرسائل التفاعلية

هاد القسم كيوفر كلاسات لبناء الرسائل التفاعلية والمركبة، ومصدّر من نقطة دخول الحزمة (`lib/index.js`).

| الملف | الدور |
|---|---|
| `A2UI.js` | `A2UI` و`sendA2UIWidget`: بناء وإرسال واجهات A2UI حسب كتالوج A2UI العام. |
| `AIRich.js` | بناء ردود غنية بأسلوب الذكاء الاصطناعي. |
| `Button.js` | `Button`: تحويل الأزرار لصيغة native flow (`quick_reply` وغيرها). |
| `CFC.js` | بناء رسائل CFC. |
| `Carousel.js` | بناء رسائل carousel (بطاقات متعددة). |
| `__tests__/` | مجلد اختبارات Builders (فارغ حالياً). |

## 14. `lib/Call` — مكالمات VoIP

هاد القسم موجود وكامل (ملفات ESM بصيغة `.mjs`)، وكيوفر نقل الوسائط ديال مكالمات VoIP المستقلة: إنشاء المكالمات، الإشارة (signaling)، وتغذية الصوت/الفيديو عبر WASM.

| الملف | الدور |
|---|---|
| `index.mjs` | نقطة الدخول: `VoipClient` و`ActiveCall` و`CallState`. |
| `signaling.mjs` | `SignalingBridge`: تبادل إشارات المكالمة. |
| `audio-feeder.mjs`, `audio-recorder.mjs` | `AudioFeeder`: تغذية/تسجيل الصوت. |
| `video-feeder.mjs` | تغذية الفيديو. |
| `relay-transport.mjs` | نقل البيانات عبر relay. |
| `wasm-engine.mjs`, `worker-bootstrap.mjs`, `voip-resources.mjs`, `fetch-wasm-resources.mjs` | محرك WASM ومواردو وتحميلها. |
| `types.mjs`, `cody-v2.mjs` | الأنواع وتنفيذ إضافي للمكالمات. |

هاد الشي مختلف على حقول المكالمات اللي ممكن تبقى فمخططات WhatsApp أو على حدث بيانات مكالمة عادي؛ وجود تعريف بروتوكول ما كيعنيش أن تنفيذ VoIP موجود — هنا التنفيذ موجود فعلاً فهاد المجلد.

## 15. إضافات خاصة بهاد الفورك

هاد الفورك كيزيد دوال على `sock` ما كايناش فـBaileys الأصلي:

- `sock.sendAlbum(jid, album, options)`: إرسال عدة صور/فيديوهات كألبوم واحد (رسالة أب + رسائل أبناء مربوطة بها).
- `sock.sendAudioSticker(jid, sticker, audio, options)`: إرسال ملصق متحرك مع الصوت ديالو؛ الصوت كيتحول لـOpus (PTT) إلا ما كانش Opus أصلاً.
- `sock.sendNewsletterStatus(jid, content)`: نشر حالة فقناة (نص/صورة/فيديو/GIF/صوت + أسئلة وتفاعلات). انتبه: الوسيط الثاني ديال `sock` هو المحتوى نفسه (الـwrapper كيمررو كـ`content` للدالة الداخلية)، ماشي كائن خيارات. القناة خاصها قدرة `CHANNEL_STATUS_PRODUCER`، وإلا السيرفر كيرجع 403.
- `sock.toggleGroupHistory(jid, enable)`: من يقدر يشوف سجل المجموعة — `true` = كل الأعضاء، `false` = الأدمنز فقط.
- `sock.sendPrivateRelay(groupJid, targets, options)`: محتوى خاص لكل مشارك داخل مجموعة (SPR): كل مشارك كيفك غير المحتوى الموجه ليه، وباقي المجموعة كتشوف رسالة وحدة.

### إصلاحات حديثة (2026-12-03، commit `4e33119`)

- **ستاتوس الأصدقاء:** واتساب كيبعت تحديثات الحالة فـ`<status>` stanza منفصلة؛ `messages-recv.js` دابا كيعالجها (ماشي غير كيأكد استلامها)، فالحالات كتوصل وكتتبث.
- **ملصقات WebP المتحركة:** `isAnimatedWebp` كيكتشف تلقائياً واش الملصق متحرك (VP8X مع animation flag) بلا ما تحدد `isAnimated` يدوياً.
- **معاينة الروابط:** إلا الصفحة ما عندهاش صورة، معاينة العنوان والوصف كتبقى (قبل كانت كتضيع كاملة).
- **إعدادات الخصوصية:** `fetchPrivacySettings` محمي ضد نتيجة استعلام فارغة (`extractPrivacySettings`) — ما كيبقاش يطيح إلا السيرفر تعطل.
- **أزرار `cta_copy`:** `generateNativeFlowMessage` كيبعت `messageParamsJson: '{}'` و`messageVersion: 1` (قبل كان `''` وواتساب كيرفض الـnative flow كامل)؛ `copy_code` الرقمي كيتحول لنص والفارغ كيترفض بخطأ 400؛ وشكل `nativeFlow: { buttons: [...] }` مقبول.
  > ملاحظة مهمة (مجرّبة): الإصلاح ديال PR #116 بوحدو ما كافيش فالتيليفون — بلا التفاف كتبان «Waiting for this message» وما كيبانش الزر. خاص تلفّ `interactiveMessage` فـ`documentWithCaptionMessage` قبل الترميز، غير للرسائل اللي فيها زر `cta_copy`، عبر `patchMessageBeforeSending` (الافتراضي ديالو `msg => msg` فـ`lib/Defaults/index.js:86`):
  > ```js
  > patchMessageBeforeSending: (m) =>
  >   hasCtaCopy(m) ? { documentWithCaptionMessage: { message: m } } : m
  > ```
  > (`hasCtaCopy` دالة كتعرفها أنت: كتقلب واش الرسالة فيها زر `cta_copy`.) عقدة `<biz>` كتبقى خدامة حيت `relayMessage` كيحسبها من الرسالة بلا تفاف أولاً. مجرّبة على npm 7.4.11 بلا أي تغيير فالمكتبة.

## 16. الاختبارات

- `npm test`: كيشغل Jest على اختبارات المشروع.
- `lib/Utils/__tests__/plogme-features.test.cjs`: اختبارات ميزات Utils.
- `lib/Builders/__tests__/`: مجلد اختبارات Builders (فارغ حالياً).

المشروع ما فيهش `node_modules` داخل المستودع؛ خاص `npm install` قبل ما تشغل الاختبارات.

## 17. ملفات الجذر

| الملف | الدور |
|---|---|
| `package.json` | اسم الحزمة (`baileys`، نسخة `7.4.7`)، نقطة الدخول، الاعتماديات وأوامر npm. |
| `README.md` | توثيق الاستخدام والأمثلة التفصيلية للميزات. |
| `PROJECT_GUIDE.md` | هاد الدليل (تنظيم المشروع). |
| `baileys-audit.md` | تقرير مراجعة الفورك (2026-11-29). |
| `engine-requirements.js` | التحقق من متطلبات إصدار Node.js. |
| `LICENSE` | شروط الترخيص. |

المخزن ماشي ملف فالجذر — كاين فـ`lib/Store/` (شوف القسم 6). وفـ`lib/` كاين كذلك `B.tar.gz`: أرشيف فيه نسخ قديمة من ملفات WAM/WABinary المولدة؛ ماشي جزء من الكود النشط.

## 18. فين تلقى أمثلة أكثر؟

- [README.md](./README.md): دليل الاستعمال الكامل، الوسائط، الرسائل، المجموعات، الأحداث والإعدادات.
- [lib/Socket](./lib/Socket): تنفيذ طبقات socket.
- [lib/Utils](./lib/Utils): الدوال المساعدة.
- [lib/Signal](./lib/Signal): التشفير وربط LID/PN.
- [lib/Builders](./lib/Builders): بناء الرسائل التفاعلية.
- [lib/Call](./lib/Call): مكالمات VoIP.
- [WAProto](./WAProto): مخططات الرسائل.
