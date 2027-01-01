<div dir="rtl">

<div align="center">

# Mbaileys

مكتبة WhatsApp API بـ Node.js — فورك مطوّر من [Baileys](https://github.com/WhiskeySockets/Baileys) كيبقى متوافق مع API الأصلي وكيزيد فوقو أزرار تفاعلية، قنوات كاملة، ستوريات ومجموعات ومكالمات، وأنواع رسائل إضافية بحال الألبوم والاستطلاع والجدولة.
فيها إصلاحات أمان واستقرار، كاش إعادة إرسال كيسترجع بعد إعادة الاتصال، ودعم LID وusername، مع أمثلة لكل دالة مفيدة. ماشي كل دالة مختبرة حياً على رقم حقيقي: شوف قسم «الحدود» لتحت قبل ما تعتمد عليها في الإنتاج، وشغّل `npm test` (اختبارات offline) في أي checkout.

**الترخيص: MIT**

</div>

## الفهرس

1. [تقديم سريع](#تقديم-سريع)
2. [شناهي Mbaileys](#شناهي-mbaileys)
3. [الاتصال بالبوت](#الاتصال-بالبوت-كيفاش-كاتتم)
4. [الأندرويد: العادي و Business](#الأندرويد-العادي-و-business)
5. [إرسال الرسائل](#إرسال-جميع-أنواع-الرسائل)
6. [جلب المعلومات](#جلب-جميع-أنواع-المعلومات)
7. [الإعدادات وتغييرها](#الإعدادات-وتغييرها)
8. [القنوات](#القنوات-newsletter)
9. [المجموعات](#المجموعات)
10. [المكالمات](#المكالمات)
11. [الستوريات والحالة](#الستوريات-والحالة)
12. [التسميات Labels](#التسميات-labels)
13. [الأحداث Events](#الأحداث-events)
14. [مرجع دوال sock المفيدة](#مرجع-دوال-sock-المفيدة)
15. [أنواع JID](#أنواع-jid-وكيفاش-تفرق-بيناتهم)
16. [تحميل الميديا وStore](#تحميل-الميديا-من-رسالة-واردة)
17. [أخطاء الاتصال و428](#أخطاء-الاتصال-وإعادة-الاتصال-428-وغيرها)
18. [الأمان والخصوصية](#الأمان-والخصوصية)
19. [FAQ وحل المشاكل](#faq-وحل-المشاكل)

---

## تقديم سريع

التثبيت من [npmjs](https://www.npmjs.com/package/mbaileys):

<div dir="ltr">

```bash
npm install mbaileys
```

</div>

كيخدم بـ Node.js ‏`^20.19.0 || >=22.12.0` (نفس `engines` فـ `package.json`؛ Node أقدم من هادا كيترفض فـ `preinstall` حيت `WAProto` كيتحمّل بـ `require(esm)`). Bun ماشي runtime مدعوم رسمياً وماشي مختبر فـ CI، ولكن `useSqliteAuthState` كيتعرف عليه وكيستعمل `bun:sqlite` تلقائياً إلا خدمتي بيه.

أو التثبيت من GitHub:

<div dir="ltr">

```bash
npm install github:midsoune/mbaileys
```

</div>

أو زيدها فـ `package.json` ديال المشروع ومن بعد `npm install`:

<div dir="ltr">

```json
{
  "dependencies": {
    "mbaileys": "github:midsoune/mbaileys"
  }
}
```

</div>

أصغر مثال اتصال:

<div dir="ltr">

```js
const { default: makeWASocket, useMultiFileAuthState } = require('mbaileys')

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth')
  const sock = makeWASocket({ auth: state })

  sock.ev.on('creds.update', saveCreds)
  let sent = false
  sock.ev.on('connection.update', async ({ connection, qr }) => {
    if (qr) console.log('QR:', qr)
    // Send only after the connection is open, and only once:
    // sendMessage before 'open' fails, and 'open' can fire again
    // after a reconnect.
    if (connection === 'open' && !sent) {
      sent = true
      console.log('Connected')
      await sock.sendMessage('212600000000@s.whatsapp.net', { text: 'Hello!' })
    }
  })
}
start()
```

</div>

---

## شناهي Mbaileys

فورك من Baileys الأصلي، كيبقى متوافق مع API ديالو وكيزيد فوقو:

- **هوية أندرويد**: العادي (`Browsers.android(false)`) و Business أي SMBA (`Browsers.android(true)`)، وقنوات بـ MEX/Argo. الوسيط ديال `Browsers.android(...)` هو `isBusiness` (boolean)، ماشي نسخة أندرويد؛ `'14'`/`14` و`'13'`/`13` باقيين خدامين غير للتوافق مع إعدادات قديمة.
- **أزرار تفاعلية**: نسخ، رابط، اتصال، رد سريع، قوائم — بصيغة bare-biz بلا شارة معلومات.
- **كاش إعادة الإرسال**: رسائل المجموعات كتبقى لطلبات أجهزة أخرى وكتسترجع بعد إعادة الاتصال (خاص scope).
- **هوية الرسالة الكاملة** (الأصلي #3684–#3686، #3688، #3691): حالة الـretry وplaceholder resend والـevent buffer مفاتيحها هي المحادثة + الرقم + `fromMe` + المشارك، ماشي الرقم بوحدو؛ نفس الرقم من مشارك آخر ولا فمحادثة أخرى رسالة أخرى بعدّادها وطلبها. النسخة المقروءة من عنوان المرسل الآخر (LID مقابل PN) كتلغي طلب الهاتف المعلّق، وجواب الهاتف كيتطابق مع الطلب بالعنوان البديل ولا برقم الطلب (`stanzaId`) حتى إلا تسجل الطلب بـLID والجواب جا بـPN. `stringifyMessageIdentity(key)` و`isSameMessageIdentity(a, b)` مصدّرين.
- **فك Argo/MEX**: ردود القنوات الثنائية فهوية أندرويد (بيانات، مشتركين، اشتراكات).
- **إصلاحات أبستريم مهمة** مدمجة ومجرّبة: placeholder resend، إيصالات المرسل، تفاعلات الستوري والقنوات، تثبيت app-state، About بـ MEX، username من stanza.
- **أنواع إضافية**: ألبوم، حدث Event، استطلاع بصور، ملصق صوتي، جدولة إرسال.
- **أمان**: إصلاح GHSA ديال تسميم LID→PN عبر مكالمات مزيفة.

> الأمثلة مأخوذة من كود المكتبة ومراجعة معاه، ولكن ماشي كل توقيع دالة مختبر حياً؛ إلا لقيتي مثال ما خدامش، فتح issue.

---

## الاتصال بالبوت كيفاش كاتتم

### الجلسة (Auth State)

**مجلد الجلسة**

<div dir="ltr">

```js
const { state, saveCreds } = await useMultiFileAuthState('auth')
const sock = makeWASocket({ auth: state })
```

</div>

**الجلسة فـ SQLite (بديل المجلد)**

كيستعمل `node:sqlite` المدمج إلا كان Node ‏`>=22.5` (بلا حتى dependency وبلا بناء، حتى فـ Termux)، وإلا كيحاول `better-sqlite3` الاختياري (خاصك تثبتو بنفسك: `npm install better-sqlite3`، وهو native module كيتبنى عند التثبيت). فـ Node 20.19 بلا `better-sqlite3` هاد المثال ما غاديش يخدم.

<div dir="ltr">

```js
const { useSqliteAuthState } = require('mbaileys')

const { state, saveCreds } = useSqliteAuthState('auth.db')
const sock = makeWASocket({ auth: state })
```

</div>

إلا برنامج آخر حابس الملف بـlock، العمليات (`keys.get` / `keys.set` / `saveCreds`) ما كيبلوكيوش الـevent loop: كيستناو غير ‏10ms فالـdriver، ومن بعد كيعاودو المحاولة async حتى لـ`busyWaitMs` (افتراضياً 5000؛ `0` كيطفي الانتظار وكيطيح الخطأ مباشرة). العملية المحبوسة كترجع Promise (دير ليها `await`)، والعمليات لي جاو من بعدها على نفس الملف كيستناوها بالترتيب باش ما يتسبقوش. `saveCreds` كيعاود حتى 4 مرات (كل مرة بـ`busyWaitMs`)، وهو أصلاً statement وحدة (upsert ديال سطر `creds`، بحال PostgreSQL). فتح المخزن (`useSqliteAuthState` / `store.account(id)`) باقي synchronous ويقدر يستنى فالفتح. إلا عطيتي connection ديالك بدل path، الـ`busy_timeout` ديالها كيبقى كما هو (ما كنبدلوهش ليك)، والانتظار الـasync كيبدا غير من بعد ما يسالي هو.

**مثال خيار الانتظار:**

<div dir="ltr">

```js
const { state, saveCreds } = useSqliteAuthState('auth.db', { busyWaitMs: 5000 }) // default; 0 = fail fast
await saveCreds() // a Promise only while another process holds the lock
```

</div>

**الجلسة فـ PostgreSQL (بديل المجلد/SQLite)**

`openPostgresAuthStore` كيرجع نفس الشكل ديال SQLite (`state` / `saveCreds` / `saveState` / `close`) ولكن async بحال Mongo. كيخلق جدول `auth_state` إلا ما كانش (`key TEXT PRIMARY KEY, value TEXT`) وكيخزن فيه `creds` والمفاتيح بنفس صيغة SQLite. عندك جوج طرق:

- **Pool ديالك** (`{ pool }`): أي `pg` Pool عندك أصلاً؛ المكتبة ما كتحتاجش تثبت `pg`، و`close()` ما كيسدش الـpool ديالك (نتا مولاه).
- **Connection string**: المكتبة كتخلق Pool ديالها من الـpeer dependency الاختيارية `pg` (خاصك تثبتها بنفسك: `npm install pg`، وإلا ما كانتش كيطيح خطأ واضح كيقول ليك تثبتها)، و`close()` كيسد داك الـpool.

الخيارات: `tableName` (افتراضياً `auth_state`، يقدر يكون `schema.auth_state`)، `namespace` (كيسبق كل مفتاح بـ`namespace:` باش بزاف ديال الجلسات يتشاركو نفس الجدول، بحال Mongo)، `encryptionKey` (نفس تشفير باقي الـstores، شوف لتحت)، `poolOptions` (إعدادات إضافية لـ`pg` Pool فطريق الـconnection string). كتابة المفاتيح (`keys.set`) كتتم فـtransaction وحدة، والقراءة مجمعة بـ`ANY(...)`.

<div dir="ltr">

```js
`openSqliteAuthStore(path)` كيخلي بزاف ديال الحسابات فملف SQLite واحد، كل حساب معزول بـnamespace: `store.account(id)` كيرجع `{ state, saveCreds, close }` ديال داك الحساب، و`store.listAccounts()` / `store.deleteAccount(id)` / `store.close()`. و`openPostgresAuthStore` عندو `queryTimeoutMs` (افتراضي 60000، `0` كيطفيه) باش اتصال ميت ما يعلّقش المخزن.

const { openPostgresAuthStore } = require('mbaileys')

// your own pool (pg not needed by mbaileys itself):
const { state, saveCreds, close } = await openPostgresAuthStore({ pool })

// or a connection string (needs: npm install pg):
// const { state, saveCreds, close } = await openPostgresAuthStore(process.env.DATABASE_URL)
// const { state, saveCreds, close } = await openPostgresAuthStore({
//   connectionString: process.env.DATABASE_URL,
//   namespace: 'bot1',              // several sessions, one table
//   tableName: 'whatsapp.auth_state'
// })

const sock = makeWASocket({ auth: state })
```

</div>

**ضروري: حفظ الاعتماد عند كل تحديث**

<div dir="ltr">

```js
sock.ev.on('creds.update', saveCreds)
```

</div>

**تشفير الجلسة (اختياري، ولكن موصى به)**

> ⚠️ بلا تشفير، ملفات الجلسة (`creds.json` والمفاتيح) مكتوبة **plaintext**. صلاحيات `0600` ماشي تشفير: أي backup ولا snapshot ولا dump ديال Mongo/Redis تسرب = سرقة الهوية كاملة (المفاتيح الخاصة كاملة)، ماشي غير token. إلا خزنتي الجلسة فـ Mongo ولا Redis، خاص TLS + AUTH + تشفير القرص زيادة على هادا.

باش تشفر كل record بـ AES-256-GCM، عطي مفتاح ديال 32 byte (من env/KMS، ماشي مكتوب فالكود) لأي auth store، ولا حطو فـ `MBAILEYS_AUTH_ENCRYPTION_KEY`:

<div dir="ltr">

```js
// generate once, keep it in your secret manager / env:
// node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
const { state, saveCreds } = await useMultiFileAuthState('auth', {
  encryptionKey: process.env.MBAILEYS_AUTH_ENCRYPTION_KEY
})
// same option: useSqliteAuthState(path, { encryptionKey }),
// openPostgresAuthStore({ pool, namespace, encryptionKey }),
// useMongoFileAuthState(collection, { namespace, encryptionKey }),
// useSingleFileAuthState(file, logger, { encryptionKey }),
// makeCacheManagerAuthState(store, sessionKey, { encryptionKey })
```

</div>

- **Migration:** الجلسة plaintext القديمة كتقرا عادي بالمفتاح، و`creds` كيتعاود يكتب مشفر مباشرة؛ باقي المفاتيح كيتشفرو عند أول كتابة ليهم.
- مفتاح غلط ولا مفقود على record مشفر = **خطأ صريح**، ما كتتولدش هوية جديدة فوق الحقيقية.
- إلا ضاع المفتاح، الجلسة ضاعت: خاص إعادة الربط. خزن المفتاح بعيد على الجلسة نفسها.

### الربط بـ QR

الـ QR كيجي فحدث `connection.update` فحقل `qr`. صوّرو من واتساب: **الأجهزة المرتبطة ← ربط جهاز**.

### الربط بكود (Pairing Code)

> ⚠️ كود الربط كيخدم غير بهوية **Chrome**. بهوية أندرويد الطلب كيترفض. اربط بـ Chrome أول مرة، ومن بعد بدّل الهوية عند إعادة الاتصال.

<div dir="ltr">

```js
const { Browsers } = require('mbaileys')
const sock = makeWASocket({ auth: state, browser: Browsers.ubuntu('Chrome') })
if (!sock.authState.creds.registered) {
  const code = await sock.requestPairingCode('212600000000', 'MIDSOUNE')
  console.log('Pairing code:', code)
}
```

</div>

### إعادة الاتصال

<div dir="ltr">

```js
const { DisconnectReason } = require('mbaileys')
sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'close') {
    const code = lastDisconnect?.error?.output?.statusCode
    if (code === DisconnectReason.loggedOut) {
      // 401: session dead, pair again
    } else {
      // 428 etc: reconnect
      start()
    }
  }
})
```

</div>

- **515 restartRequired**: كيجي ديما مباشرة بعد الربط (pairing) — خاص إعادة إنشاء السوكيت بنفس auth والاتصال من جديد، ماشي خطأ. `withRestartRetry` كيديرها تلقائياً:

<div dir="ltr">

```js
const { default: makeWASocket, useMultiFileAuthState, withRestartRetry } = require('mbaileys')
const { state, saveCreds } = await useMultiFileAuthState('auth')
const ctl = withRestartRetry(
  () => makeWASocket({ auth: state }),
  { onSocket: (sock) => {
      sock.ev.on('creds.update', saveCreds)
      sock.ev.on('connection.update', ({ connection }) => {
        if (connection === 'open') console.log('Connected')
      })
  } }
)
```

</div>

- **428**: انقطاع مؤقت (شبكة/خادم) — عاود الاتصال بنفس الجلسة.
- **401 loggedOut**: الجهاز تحيّد من الهاتف — مسح الجلسة واربط من جديد.
- ما تخدمش **نفس الجلسة فجوج بلايص** فنفس الوقت: غادي يطيحو بجوج.

### استرجاع كاش الريتراي بعد إعادة الاتصال

**نفس الـ object يتعاود فكل إعادة اتصال**

<div dir="ltr">

```js
const groupReconnectScope = {}
const sock = makeWASocket({
  auth: state,
  recentMessageCache: { groupReconnectScope }
})
```

</div>

---

## الأندرويد: العادي و Business

الهوية كتتحدد بـ `browser` وكتقرر شنو واتساب كيسمح ليك:

| شنو كتفتح | الكود | الهوية |
|:---:|:---:|:---:|
| الربط بكود، ردود MEX بـ JSON | `browser: 'chrome'` | Chrome |
| هوية أندرويد، قنوات (Argo)، تفاعلات ستوري، كتالوج Business | `browser: 'android'` | Android (افتراضي) |
| جهاز مرتبط iPhone | `browser: 'iphone'` | iPhone |

&#x200F;**WhatsApp العادي**

<div dir="ltr">

```js
// browser: "chrome" - "android" - "iphone"
const sock = makeWASocket({ auth: state, browser: 'android' })
```

</div>

&#x200F;**WhatsApp Business أي SMBA** — نفس النداء: الفرق كيجي من creds.platform (smba = Business، android = العادي)، ولا حددو بـ isBusiness

<div dir="ltr">

```js
// isBusiness: true - false (undefined = from creds.platform)
const sockBiz = makeWASocket({ auth: state, browser: 'android', isBusiness: true })
```

</div>

- **الربط الأول** دائماً بـ Chrome (الكود)، من بعد بدّل لأندرويد عند إعادة الاتصال — الجلسة نفسها.
- فهوية أندرويد ردود MEX كتجي **Argo ثنائية**؛ المكتبة كتفكها داخلياً للقنوات (بيانات/مشتركين/اشتراكات).
- `browser: 'android'` كيتبع `creds.platform`: ‏`smba` كيتصل **Business**، و`android` كيتصل بالعادي. الربط الأول ديما Chrome تلقائياً.
- الكتالوج والمنتجات خاصهم حساب **Business** حقيقي؛ بحساب عادي الطلبات كترجع خاوية أو خطأ.

&#x200F;**شكل ID الرسالة بـ sendAs**

<div dir="ltr">

```js
// sendAs: "baileys" - "android" - "iphone" - "web"
const sock = makeWASocket({ auth: state, sendAs: 'android' })
const id = generateMessageID(sock.user.id, 'iphone')
```

</div>

- `sendAs` كيبدل غير شكل ID الرسالة بحال `getDevice`: ‏Android ‏32 حرف، iPhone كيبدا `3A`، Web كيبدا `3E`، Baileys كيسالي `ME2`.

&#x200F;**إعادة استعمال الرفع وكشف اختلاف توزيع المجموعة**

<div dir="ltr">

```js
// reuseUploads: true (default) - false
// detectGroupDistributionMismatch: false (default) - true
const sock = makeWASocket({ auth: state, reuseUploads: true, detectGroupDistributionMismatch: false })
```

</div>

- `reuseUploads` (افتراضياً `true`): نفس الملف كيترفع مرة وحدة، والرسائل اللي بعدو بنفس الملف كتشير لنفس الرفع حتى ليومين، وآخر 32 ملف كيبقاو في الذاكرة. الميديا view-once والقنوات والبوتات والأعمال المستضافة و`previewImage` ودالة `upload` ديالك ديما كيترفعو من جديد. `false` كيحبس هادشي.
- أعضاء المجموعة اللي صيفطتي ليها كيبقاو في الذاكرة حتى لساعة ولا حتى يتبدل شي حاجة فيها، بلا ما تسول واتساب في كل رسالة؛ `cachedGroupMetadata` ديالك إلا عطات لائحة هي اللي كتستعمل. `detectGroupDistributionMismatch: true` كيقارن حتى في أول إرسال بلائحة جديدة وكيصيفط حدث `messages.distribution-mismatch` إلا اختلف الهاش ديال واتساب.

&#x200F;**حذف رسائل غير الأدمن في المجموعات المسدودة**

<div dir="ltr">

```js
// dropNonAdminMessages: false (default) - true
const sock = makeWASocket({
  auth: state,
  dropNonAdminMessages: true,
  cachedGroupMetadata: async jid => groupCache.get(jid)
})
```

</div>

- `dropNonAdminMessages` (افتراضياً `false`): في مجموعة غير الأدمن يصيفطو فيها (`announce`)، عضو عادي بعميل معدل يقدر يدخل رسالة: واتساب كيوصلها للبوتات والأجهزة المرتبطة ولكن التطبيق الرسمي ما كيعرضهاش للأعضاء. `true` كيحيدها عند الاستقبال: كتتأكد (ack) وما كتوصلش لـ`messages.upsert`، وحتى الرسائل اللي كيعاود الهاتف يصيفطها (placeholder resend) كيدوزو من نفس التحقق.
- الإعداد والأدمن كيجيو غير من `cachedGroupMetadata` ديالك، وmbaileys ما كيسولش واتساب عليهم أبداً، فخاص الكاش يبقى محدث. إلا المجموعة ما كانتش في الكاش، ولا ما فيه حتى أدمن، ولا المرسل ما قدرش يتقارن (LID/PN)، الرسالة كتبقى.
- التفاعلات وتصويت الاستطلاع وردود الأحداث والحذف وإلغاء الجدولة وتبديل لقب العضو كيبقاو يوصلون من الأعضاء، والتعليقات في مجموعات إعلانات المجتمعات حتى هي. التعديلات كتتحيد حيت فيها نص جديد.

---

## إرسال جميع أنواع الرسائل

كلشي كيدوز من `sock.sendMessage(jid, content, options?)`. الـ jid: رقم `2126...@s.whatsapp.net`، مجموعة `...@g.us`، قناة `...@newsletter`، ستوري `status@broadcast`.

**تحديد سرعة الإرسال (اختياري):** بلا حد، حلقة خاطئة فـ plugin تقدر تصيفط بلا توقف حتى يتحظر الرقم. فعّل `sendRateLimit` فإعدادات السوكيت (token bucket عام + لكل محادثة؛ الإرسال كيتسنى فالصف، والصف محدود):

<div dir="ltr">

```js
const sock = makeWASocket({
  auth: state,
  sendRateLimit: { ratePerSecond: 5, burst: 10, perChatRatePerSecond: 1, maxQueue: 100 }
})
```

</div>

### نص ورد ومنشن

**نص**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Hello'
})
```

</div>

**رد باقتباس**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Reply'
}, { quoted: msg })
```

</div>

**نص بمنشن**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Hello @212600000000',
    mentions: ['212600000000@s.whatsapp.net']
})
```

</div>

**منشن الكل فالمجموعة**

<div dir="ltr">

```js
await sock.sendMessage(groupJid, {
    text: 'Hello everyone',
    mentionAll: true
})
```

</div>

### ميديا

أي حقل ميديا (`image`/`video`/`audio`/`document`/`sticker`) كيقبل نفس الصيغ: **Buffer** (و`fs.readFileSync(...)` كيرجع Buffer)، ولا **`{ url }`** (رابط https ولا مسار ملف محلي)، ولا **`{ stream }`**. الأمثلة لتحت كتورّي الصيغ بجوج لكل نوع.

**صورة**

<div dir="ltr">

```js
// URL
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    caption: 'Caption'
})
// Path
await sock.sendMessage(jid, {
    image: fs.readFileSync('a.jpg'),
    caption: 'Caption'
})
// Buffer
await sock.sendMessage(jid, {
    image: buffer,
    caption: 'Caption'
})

// Annotation on the image/video, not necessarily a channel: without
// polygonVertices it covers the full frame; pass [{ x, y }, ...] for a region
// Live-tested: location, newsletter and add annotations work in chat;
// url annotation did not render/tap in chat or status in our tests
// URL
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    caption: 'Caption',
    annotation: { url: 'https://example.com/product-1', title: 'Open' }
})
// URL
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    annotation: { location: { latitude: 33.5731, longitude: -7.5898, name: 'Casablanca' } }
})
// URL
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    annotation: {
        newsletterJid: '120363000000000000@newsletter',
        serverMessageId: 123,
        newsletterName: 'Channel name'
    }
})
// URL
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    annotation: { accessibilityText: 'A test image' }
})
```

</div>

**فيديو**

<div dir="ltr">

```js
// Path
await sock.sendMessage(jid, {
    video: fs.readFileSync('v.mp4'),
    caption: 'Video caption'
})
// URL
await sock.sendMessage(jid, {
    video: { url: 'https://example.com/v.mp4' },
    caption: 'Video caption'
})
// Buffer
await sock.sendMessage(jid, {
    video: buffer,
    caption: 'Video caption'
})
```

</div>

**GIF**

<div dir="ltr">

```js
// URL
await sock.sendMessage(jid, {
    video: { url: 'https://example.com/a.mp4' },
    gifPlayback: true
})
// Path
await sock.sendMessage(jid, {
    video: fs.readFileSync('a.mp4'),
    gifPlayback: true
})
// Buffer
await sock.sendMessage(jid, {
    video: buffer,
    gifPlayback: true
})
```

</div>

**صوت**

<div dir="ltr">

```js
// URL
await sock.sendMessage(jid, {
    audio: { url: 'https://example.com/a.mp3' },
    mimetype: 'audio/mpeg'
})
// Path
await sock.sendMessage(jid, {
    audio: fs.readFileSync('a.mp3'),
    mimetype: 'audio/mpeg'
})
// Buffer
await sock.sendMessage(jid, {
    audio: buffer,
    mimetype: 'audio/mpeg'
})
```

</div>

**رسالة صوتية**

<div dir="ltr">

```js
// Buffer
await sock.sendMessage(jid, {
    audio: buffer,
    ptt: true
})
// Path
await sock.sendMessage(jid, {
    audio: fs.readFileSync('voice.ogg'),
    ptt: true
})
// URL
await sock.sendMessage(jid, {
    audio: { url: 'https://example.com/voice.ogg' },
    ptt: true
})
// convertAudio: any format (mp3/wav/m4a/...) becomes a WhatsApp phone
// voice note: mono Ogg Opus 16 kHz, several frames per packet.
// Already-correct audio is sent as-is; single-frame Ogg Opus is
// repacked in JS; anything else needs the system ffmpeg installed.
// Damaged audio or a missing ffmpeg throws and nothing is sent.
await sock.sendMessage(jid, {
    audio: { url: './hello.mp3' },
    ptt: true,
    convertAudio: true
})
```

</div>

**فحص رسالة صوتية قبل الإرسال: شنو مختلف فيها على صوتيات واتساب**

<div dir="ltr">

```js
const { getVoiceNoteIssues, convertToVoiceNote } = require('mbaileys')
// issues: "not-ogg-opus" - "not-mono" - "not-16khz" - "single-frame-packets" - "damaged"
const issues = await getVoiceNoteIssues('./hello.mp3') // ['not-ogg-opus']
const voiceNote = await convertToVoiceNote(fs.readFileSync('./hello.mp3')) // Buffer, ready to send with ptt: true
```

</div>

**مستند**

<div dir="ltr">

```js
// URL
await sock.sendMessage(jid, {
    document: { url: 'https://example.com/f.pdf' },
    fileName: 'f.pdf',
    mimetype: 'application/pdf'
})
// Path
await sock.sendMessage(jid, {
    document: fs.readFileSync('f.pdf'),
    fileName: 'f.pdf',
    mimetype: 'application/pdf'
})
// Buffer
await sock.sendMessage(jid, {
    document: buffer,
    fileName: 'f.pdf',
    mimetype: 'application/pdf'
})
// previewImage: a picture of the first page. Baileys makes the inline
// jpegThumbnail (<=1300 bytes) and uploads a sharp <=480px preview,
// like WhatsApp Web for a PDF. Needs optional sharp or jimp; channels
// only get the inline one. If the preview fails, the document is
// still sent without it.
await sock.sendMessage(jid, {
    document: { url: './report.pdf' },
    fileName: 'report.pdf',
    mimetype: 'application/pdf',
    previewImage: { url: './report-page-1.png' },
    pageCount: 12
})
```

</div>

**ملصق**

<div dir="ltr">

```js
// Path
await sock.sendMessage(jid, {
    sticker: fs.readFileSync('s.webp')
})
// URL
await sock.sendMessage(jid, {
    sticker: { url: 'https://example.com/s.webp' }
})
// Buffer
await sock.sendMessage(jid, {
    sticker: buffer
})
```

</div>

**مشاهدة مرة وحدة**

<div dir="ltr">

```js
// URL
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    viewOnce: true
})
// Path
await sock.sendMessage(jid, {
    image: fs.readFileSync('a.jpg'),
    viewOnce: true
})
// Buffer
await sock.sendMessage(jid, {
    video: buffer,
    viewOnce: true
})
```

</div>

**فيديو دائري (PTV)**

<div dir="ltr">

```js
// Path
await sock.sendMessage(jid, {
    video: fs.readFileSync('note.mp4'),
    ptv: true
})
// URL
await sock.sendMessage(jid, {
    video: { url: 'https://example.com/note.mp4' },
    ptv: true
})
// Buffer
await sock.sendMessage(jid, {
    video: buffer,
    ptv: true
})
```

</div>

### موقع وجهة اتصال

**موقع**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    location: {
        degreesLatitude: 33.57,
        degreesLongitude: -7.59,
        name: 'Casablanca',
        address: 'Morocco'
    }
})
```

</div>

**جهة اتصال**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    contacts: {
        displayName: 'John Doe',
        contacts: [{
            vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:John Doe\n'
                + 'TEL;type=CELL:+212600000000\nEND:VCARD'
        }]
    }
})
```

</div>

### استطلاع (Poll)

**إنشاء استطلاع**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    poll: {
        name: 'Which do you prefer?',
        values: ['Option A', 'Option B'],
        selectableCount: 1
    }
})
```

</div>

الخيارات كاملة:

| الخيار | المعنى |
|---|---|
| `name` | سؤال الاستطلاع (حتى `question`/`text` مقبولين) |
| `values` | الخيارات، جوج على الأقل وبلا تكرار (حتى `options` مقبولة) |
| `selectableCount` | شحال يقدر يختار: `1` واحد، `0` الكل (الافتراضي) |
| `hideParticipantName: true` | إخفاء أسماء المصوتين |
| `allowAdd: true` | السماح للآخرين بإضافة خيارات |
| `endTime` | وقت الانتهاء، epoch بالثواني |
| `toAnnouncementGroup: true` | استطلاع مجموعة إعلانات المجتمع |
| `messageSecret` | سر التشفير يدوياً، 32 بايت (الافتراضي عشوائي) |
| `pollType: 1` | كويز بجواب صحيح واحد (حتى `'QUIZ'` مقبولة)، كيفرض اختيار واحد |
| `correctAnswer` | الجواب الصحيح، خاصو يكون واحد من `values` (حتى `answer` مقبولة) |

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    poll: {
        name: '1+6',
        values: ['5', '8'],
        selectableCount: 1,
        hideParticipantName: true,
        allowAdd: true,
        endTime: Math.floor(Date.now() / 1000) + 86400
    }
})
```

</div>

**كويز (جواب صحيح واحد)**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    poll: {
        name: 'Capital of Morocco?',
        values: ['Rabat', 'Casablanca'],
        pollType: 1,
        correctAnswer: 'Rabat'
    }
})
```

</div>

**كويز فقناة (Newsletter)**

نفس `sendMessage` بـ`@newsletter`، ولا الـhelper. القناة كتاخد `pollCreationMessageV5` (حتى الاستطلاع العادي فقناة)، والرسالة كتمشي `type="poll"` مع `<meta polltype="creation" contenttype="text"/>`، وكتسنى ACK ديال القناة: الجواب فيه `key.server_id`.

<div dir="ltr">

```js
const quizMsg = await sock.newsletterSendQuiz(channelJid, {
    name: 'Capital of Morocco?',
    values: ['Rabat', 'Casablanca'],
    correctAnswer: 'Rabat'
    // hideParticipantName / allowAdd / endTime / messageSecret اختياريين
}, { newsletterSubscriberOnly: true }) // options ديال sendMessage، اختياري
console.log(quizMsg.key.server_id)
// alias: sock.sendNewsletterQuiz(channelJid, quiz, options?)
// نفس الشي بلا helper:
await sock.sendMessage(channelJid, {
    poll: { name: 'Capital of Morocco?', values: ['Rabat', 'Casablanca'], pollType: 1, correctAnswer: 'Rabat' }
})
// كويز بالصور: صورة لكل خيار (Buffer ولا { url } ولا { stream })
await sock.newsletterSendQuiz(channelJid, {
    name: 'Which city is the capital?',
    values: [
        { name: 'Rabat', image: fs.readFileSync('rabat.jpg') },
        { name: 'Casablanca', image: { url: 'https://example.com/casa.jpg' } }
    ],
    correctAnswer: 'Rabat'
})
// نفس الشي بلا helper:
await sock.sendMessage(channelJid, {
    photoPoll: {
        name: 'Which city is the capital?',
        values: [
            { name: 'Rabat', image: fs.readFileSync('rabat.jpg') },
            { name: 'Casablanca', image: fs.readFileSync('casa.jpg') }
        ],
        pollType: 1,
        correctAnswer: 'Rabat'
    }
})
```

</div>

**سؤال فقناة (Newsletter question)**

سؤال مفتوح كيجاوبو عليه المتابعين: الرسالة كتمشي مع `<meta questiontype="question"/>` (بلا underscore، بحال `polltype`)، ورد المشرف مع `questiontype="reply"`. فالاستقبال كيبان فـ`newsletterMeta.questionType` (`question` ولا `reply`)، مع `pollType`/`contentType`/`messageAssociationType`/`isWamoSub` إلا جاو فـmeta.

<div dir="ltr">

```js
const qMsg = await sock.sendMessage(channelJid, { question: { text: 'What do you think?' } })
// media question: { question: { message: { videoMessage: { /* gif */ } } } }
console.log(qMsg.key.server_id)
```

</div>

**استطلاع بصور**

<div dir="ltr">

```js
// URL
await sock.sendMessage(jid, {
    photoPoll: {
        name: 'Choose one',
        values: [
            { name: 'Option A', image: { url: 'https://example.com/a.jpg' } },
            { name: 'Option B', image: fs.readFileSync('b.jpg') } // Buffer works too
        ],
        selectableCount: 1
    }
})
```

</div>

`photoPoll` مع `pollType: 1` و`correctAnswer` كيولي كويز بالصور (اختيار واحد مفروض)؛ فقناة كيمشي `pollCreationMessageV5` بـ`pollContentType: IMAGE` و`contenttype="image"`، والصور كيتبعوه كـ`MEDIA_POLL` children.

**التصويت على استطلاع**

خاص `getMessage` يكون مضبوط فالاتصال باش يجيب رسالة الاستطلاع الأصلية، ولا مرّرها بنفسك فـ`pollMessage`. التصويت الخاوي `votes: []` كيحيد صوتك.

<div dir="ltr">

```js
await sock.votePoll(pollMsg, ['Option A'])
// alias: sock.sendPollVote(pollMsg, 'Option A')
// withdraw: sock.votePoll(pollMsg, [])
// quiz (exactly one answer, cannot withdraw):
await sock.voteQuiz(quizMsg, 'Yes')
// alias: sock.sendQuizVote(quizMsg, 'Yes')
```

التصويت بـ`votePoll`/`voteQuiz` خدام فالشات والمجموعات بوحدو؛ التصويت على استطلاع/كويز فقناة `@newsletter` مازال ما مدعومش (شكل الـwire ديالو مازال ما متأكدش) وكيترفض بخطأ واضح بدل إرسال stanza غالطة.

</div>

**كود الأمان والتحقق من التشفير**

كيجيب كود الأمان ديال 60 رقم لمحادثة فردية، مع payload ديال QR (بايتات protobuf ترسمها QR ثنائي). كيجلب مفاتيح هوية جميع أجهزة الطرفين بلا ما يخلق جلسة.

<div dir="ltr">

```js
const { code, groups, qrPayload, qrBase64 } = await sock.getSecurityCode('212600000009@s.whatsapp.net')
console.log(groups.join(' '))
```

</div>

**إضافة خيار لاستطلاع**

كيخدم غير إلا كان الاستطلاع تخلق بـ`allowAdd: true`. إلا ما كانتش مفعّلة، كيترفض قبل الإرسال بخطأ 400 بدل ما السيرفر يقبل والهاتف يتجاهل بصمت.

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    addPollOption: { key: pollMsg.key, optionName: 'Option C' }
})
```

</div>

باش تعرف واش مفعّلة فاستطلاع وصلك، قرا `allowAddOption` من الرسالة:

<div dir="ltr">

```js
const poll = msg.message.pollCreationMessageV6
    || msg.message.pollCreationMessageV5
    || msg.message.pollCreationMessageV4
    || msg.message.pollCreationMessageV3
    || msg.message.pollCreationMessageV2
    || msg.message.pollCreationMessage
const canAdd = poll?.allowAddOption === true
```

</div>

**استقبال الأصوات**

الأصوات كتفك تلقائياً وكتوصل فـ`messages.update` مع `pollUpdates`، و`selectedOptions` فيها أسماء الخيارات المختارة:

<div dir="ltr">

```js
sock.ev.on('messages.update', updates => {
    for (const { key, update } of updates) {
        for (const pollUpdate of update.pollUpdates || []) {
            console.log(key.id, pollUpdate.vote.selectedOptions)
        }
    }
})
```

</div>

**تجميع النتائج**

<div dir="ltr">

```js
const { getAggregateVotesInPollMessage } = require('mbaileys')

const results = getAggregateVotesInPollMessage(
    { message: pollMsg.message, pollUpdates },
    sock.user.id
)
// [{ name: 'Option A', voters: ['2126...@s.whatsapp.net'] }, ...]
```

</div>

**إرسال نتيجة جاهزة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    pollResult: {
        name: 'Which do you prefer?',
        values: [['Option A', 5], ['Option B', 2]]
    }
})
```

</div>

### تفاعل، تعديل، حذف، تحويل

**تفاعل**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    react: { text: '❤️', key: msg.key }
})
```

</div>

**تعديل رسالة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Edited text',
    edit: msg.key
})
```

**تعديل تعليق صورة/فيديو/ملف بلا إعادة رفع**

<div dir="ltr">

```js
// "image" - "video" - "document"
await sock.sendMessage(jid, {
    editCaption: { key: msg.key, mediaType: 'image', caption: 'New caption' }
})
```

</div>

**حذف عند الجميع**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    delete: msg.key
})
```

</div>

**تحويل رسالة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    forward: msg
})
```

</div>

### تثبيت واحتفاظ واختفاء

المدد بالثواني: `86400` نهار، `604800` سيمانة، `2592000` شهر. `0` كيعني إيقاف الاختفاء.

**تثبيت رسالة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    pin: { key: msg.key, type: 1, time: 86400 }
})
```

</div>

**احتفاظ برسالة فالمحادثة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    keep: { key: msg.key, type: 1 }
})
```

</div>

**تفعيل اختفاء الرسائل فالمحادثة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    disappearingMessagesInChat: 86400
})
```

</div>

**رسالة بمدة اختفاء**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Secret'
}, { ephemeralExpiration: 86400 })
```

</div>

### حدث ودعوة مجموعة وألبوم

**حدث**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    event: {
        name: 'Meeting',
        description: 'Event description',
        startTime: Math.floor(Date.now() / 1000) + 86400
    }
})
```

</div>

**الجواب على حدث (RSVP)**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    eventResponse: {
        eventCreationMessageKey: eventMsg.key,
        response: 'going', // 'going' | 'not_going' | 'maybe'
        eventMessage: eventMsg // or configure getMessage
    }
})
```

</div>

**تعديل أو إلغاء حدث (المنشئ فقط)**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    eventEdit: {
        key: eventMsg.key,
        name: 'Meeting',
        startDate: new Date(Date.now() + 86400000),
        isCancelled: true // false/omitted = edit; description/endDate/location/joinLink/call/extraGuestsAllowed/isScheduleCall/reminderOffsetSec optional
        // messageSecret optional when getMessage/messageSecretStore has the event secret
    }
})
```

</div>

**دعوة مجموعة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    groupInvite: {
        jid: groupJid,
        code: inviteCode,
        expiration: 0,
        name: 'Group name',
        caption: 'Join us'
    }
})
```

</div>

**ألبوم صور وفيديوهات**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    album: [
        { image: { url } },
        { video: { url } },
        { image: fs.readFileSync('a.jpg') },
        { video: buffer }
    ]
})
```

</div>

### أزرار تفاعلية

**زر نسخ**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    copy: {
        code: 'ABC123',
        text: 'Your code: ABC123'
    }
})
```

</div>

**صيغة زر النسخ وبطاقة العرض**

<div dir="ltr">

```js
// Default copyButtonFormat: 'auto' — in 1:1 chats the primary phone gets a
// limited_time_offer copy card (no media needed), linked devices such as
// WhatsApp Web keep the cta_copy button. Explicit formats: 'offer',
// 'wrapped', 'interactive'. With 'auto' and no body/caption, an invisible
// zero-width body is added so WhatsApp does not show it as unsupported.
await sock.sendMessage(jid, {
    interactive: {
        header: { title: 'Copy code' },
        body: 'Your code is ready',
        nativeFlow: {
            buttons: [{ type: 'cta_copy', text: 'Copy code', code: 'ABC123' }],
            copyButtonFormat: 'auto'
        }
    }
})

// Offer card without a copy button:
await sock.sendMessage(jid, {
    interactive: {
        body: 'Special offer',
        nativeFlow: {
            buttons: [{ type: 'cta_url', text: 'Open', url: 'https://example.com' }],
            limitedTimeOffer: { text: 'ABC123', copyCode: 'ABC123' }
        }
    }
})
```

</div>

**أزرار رابط واتصال ورد سريع**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Choose:',
    interactiveButtons: [
        {
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
                display_text: 'Website',
                url: 'https://example.com'
            })
        },
        {
            name: 'cta_call',
            buttonParamsJson: JSON.stringify({
                display_text: 'Call us',
                phone_number: '+212600000000'
            })
        },
        {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
                display_text: 'Yes',
                id: 'yes'
            })
        }
    ]
})
```

</div>

**زر رابط كيتحل داخل واتساب webview**

<div dir="ltr">

```js
// webview: true (original #3470) is an alias of useWebview; it sets
// webview_interaction so the page opens inside WhatsApp instead of the
// browser. WhatsApp Web always opens the browser either way.
await sock.sendMessage(jid, {
    interactive: {
        body: 'Your table for two is ready to book',
        nativeFlow: {
            buttons: [{ type: 'cta_url', text: 'Book a table', url: 'https://example.com/book', webview: true }]
        }
    }
})
// shorthand form, same flag:
await sock.sendMessage(jid, {
    text: 'Choose:',
    nativeFlow: [{ text: 'Website', url: 'https://example.com', webview: true }]
})
```

</div>

**قائمة خيارات**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    list: {
        title: 'Menu',
        buttonText: 'Open',
        sections: [{
            title: 'Section',
            rows: [{ title: 'Option 1', rowId: '1' }]
        }]
    }
})
```

</div>

> الأزرار كتظهر **عمودية** فأندرويد؛ الأفقية ما مدعوماش من واتساب نفسه.

**استمارة form وقراءة الأجوبة**

<div dir="ltr">

```js
// step type: "choice" - "pills" - "text"
// shortcut:
await sock.sendForm(jid, {
    body: 'Survey',
    button: 'Open',
    steps: [ // 1 to 3 steps
        {
            type: 'choice', id: 'color', label: 'Color?',
            multiple: true, // false = one answer only
            allowCustomAnswer: true, // user can type his own answer
            default: ['red'], // one id, or many when multiple
            button: 'Next',
            options: [ // 1 to 100
                { id: 'red', title: 'Red' },
                { id: 'green', title: 'Green' }
            ]
        },
        {
            type: 'choice', id: 'size', label: 'Size?',
            default: 's',
            options: [{ id: 's', title: 'Small' }, { id: 'l', title: 'Large' }]
        },
        {
            type: 'pills', id: 'item', label: 'Item?', // 1 to 14 pills
            multiple: false, allowCustomAnswer: false, default: 'shirt',
            options: [
                { id: 'shirt', title: 'Shirt', followUps: [ // 1 to 3, not with multiple
                    { id: 'psize', label: 'Size?', multiple: false, allowCustomAnswer: false,
                      default: 's', options: [{ id: 's', title: 'Small' }, { id: 'l', title: 'Large' }] }
                ] },
                { id: 'mug', title: 'Mug' }
            ]
        }
    ]
})
await sock.sendForm(jid, {
    body: 'Info', button: 'Open',
    steps: [
        {
            type: 'text', label: 'Info', button: 'Send',
            fields: [ // 1 to 5
                { id: 'name', label: 'Name', required: true, default: 'Mid' },
                { id: 'city', label: 'City', required: false }
            ]
        }
    ]
})
// same thing, long form:
await sock.sendMessage(jid, {
    interactive: {
        body: 'Survey',
        form: {
            button: 'Open',
            steps: [
                { type: 'choice', id: 'color', label: 'Color?', options: [{ id: 'red', title: 'Red' }] },
                { type: 'text', label: 'Info', fields: [{ id: 'name', label: 'Name', required: true }] }
            ]
        }
    }
})
const answers = getInteractiveResponse(msg)?.answers
// { color: 'red', name: '...' }
```

</div>

**أجوبة WhatsApp Flow مسطحة flowResponse**

<div dir="ltr">

```js
// A galaxy_message (WhatsApp Flow) reply also gets a flattened flowResponse
// (original #3638): every answered component across screens (v2 `screens`
// and v1 `response`), plus answers keyed by field name. All the older
// fields (params, paramsJson, id, text) stay as they were.
const res = getInteractiveResponse(msg)
res.flowResponse
// {
//   flowId: '123', flowName: 'booking', title: 'Booking',
//   fields: [{ screenId, type, name, label, value, isSensitive }],
//   answers: { name: 'Mid', choice: 'a' } // duplicate names keep the last value
// }
```

</div>

**التفاعل بستيكر stickerReaction**

<div dir="ltr">

```js
const sent = await sock.sendMessage(jid, {
    stickerReaction: {
        key: message.key, // group: key.participant required
        sticker: { url: './heart.webp' }, // Buffer - { url } - { stream }
        isAnimated: false // true if animated
    }
})
if (sent) await sock.sendMessage(jid, { delete: sent.key }) // remove it
const reaction = getStickerReaction(msg.message) // { key, sticker } or undefined
```

</div>

**أزرار الدفع Pix وboleto**

<div dir="ltr">

```js
// button type: "pix_key" - "review_and_pay" - "order_status" - "payment_request" - "payment_reminder"
// method type: "pix_key" - "pix_code" - "boleto" - "payment_link" - "saved_card" - "account"
// amounts are hundredths: 4990 = 49.90
await sock.sendMessage(jid, {
    interactive: {
        body: 'Pay',
        nativeFlow: { buttons: [{
            type: 'review_and_pay', currency: 'BRL', total: 4990,
            methods: [{ type: 'boleto', digitableLine: '123' }]
        }] }
    }
})
const code = makePixCode({ name: 'Shop', key: 'a@b.com', total: 4990 })
```

</div>

### رسالة proto خام raw

**إرسال protobuf ديالك مع upload داخل proto**

<div dir="ltr">

```js
// { raw: { ...proto } } (original #3579) sends any proto.IMessage through
// sendMessage; the older { raw: true, ...proto } form keeps working.
// An `upload` on an image/video/ptv/audio/document/sticker message at any
// depth is uploaded for you and fills url, directPath, mediaKey, hashes,
// size, thumbnail and length; media without `upload` is sent as it is.
// upload values: Buffer, { url: 'https://...' }, { path: './photo.jpg' }
// (local files need { path }, a local { url } needs allowLocalFiles) or
// { stream }. Your object is not changed.
await sock.sendMessage(jid, {
    raw: {
        interactiveMessage: {
            header: { imageMessage: { upload: { path: './photo.jpg' } } },
            body: { text: 'Hi' },
            nativeFlowMessage: {
                buttons: [{ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Site', url: 'https://example.com', webview_interaction: true }) }],
                messageVersion: 1
            }
        }
    }
}, { quoted })

// jpegThumbnail: { upload } makes the thumbnail from an image; a document
// also gets its larger preview (except in channels). If the image cannot be
// read, the message is sent without a thumbnail and a warning is logged.
// View-once media is uploaded without a thumbnail, and media inside a
// view-once wrapper is always view-once. A header (or carousel card) with
// media gets hasMediaAttachment when you leave it out; two kinds of media
// in one header throw a 400 error, as does `upload` on a non-media message.
// Helper fields (text, buttons, ...) do not mix with raw: quotes, timers,
// scheduling and the other sendMessage options work as for other content.
await sock.sendMessage(jid, {
    raw: { documentMessage: { upload: { path: './a.pdf' }, fileName: 'a.pdf', mimetype: 'application/pdf' } }
})
```

</div>

### جدولة

**رسالة مجدولة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    text: 'Later'
}, { scheduleAt: Date.now() + 3600_000 })
```

</div>

---

## جلب جميع أنواع المعلومات

**واش الرقم عندو واتساب؟**

<div dir="ltr">

```js
const [res] = await sock.onWhatsApp('212600000000')
console.log(res?.exists, res?.jid)
```

</div>

**صورة البروفايل ('image' أو 'preview') والحالة (About)**

<div dir="ltr">

```js
// "image" - "preview"
const pic = await sock.profilePictureUrl(jid, 'image')
// "image" - "preview"; commonGid: a group you share with them, for a picture only visible through it
const picViaGroup = await sock.profilePictureUrl(jid, 'preview', { commonGid: groupJid })
const verified = await sock.fetchVerifiedName(jid) // [{ id, verifiedName, verifiedLevel, serial, issuer }]
await sock.reportSpam(jid) // flow: "overflow_menu_report" (default)
const { reportId } = await sock.reportChat(jid, { messages: [message] }) // person or group, up to 210 messages; group subject fetched when omitted
const disclosures = await sock.fetchAccountDisclosures() // [{ id, type?, stage?, version?, timestamp? }]
const threadCap = await sock.fetchNewChatThreadCap() // new-chat quota fields, nulls removed
await sock.reorderLabels([3, 1, 2]) // full display order, distinct label IDs (-1004 Meta AI list is dropped)
const noteId = await sock.upsertChatNote(jid, { content: 'Prefers morning deliveries' }) // { content, id?, createdAt? }, max 5000 chars
const users = await sock.resolveUsers([jid]) // Set with known PN+LID forms
const own = sock.getOwnJids() // [own PN?, own LID?] normalized
const [user] = await sock.fetchStatus(jid)
console.log(user?.status) // { status, setAt, emoji?, duration? }
```

</div>

**مجموعاتي كاملة ببياناتها**

<div dir="ltr">

```js
const groups = await sock.groupFetchAllParticipating()
```

</div>

**بيانات مجموعة وحدة (الاسم، الوصف، المشاركين، المشرفين)**

<div dir="ltr">

```js
const meta = await sock.groupMetadata(groupJid)
// group MEX info: username, membership form, group keys
const mexInfo = await sock.getGroupMexInfo(groupJid, { includeUsername: true, includeMembershipForm: false, includeGroupKeys: false })
```

</div>

**تاريخ رسائل محادثة**

<div dir="ltr">

```js
const history = await sock.fetchMessageHistory(50, msg.key, msg.messageTimestamp)
```

</div>

**آخر المحادثات مع آخر رسائلها (مثلا بعد مدة طويلة بلا اتصال) — الجواب كايوصل فـ `messaging-history.set`، والهاتف خاصو يكون متصل**

<div dir="ltr">

```js
// 10 chats with 10 messages each, which is also the default
await sock.fetchRecentConversations(10, 10)
```

</div>

**قائمة المحظورين وإعدادات الخصوصية الحالية**

<div dir="ltr">

```js
const blocked = await sock.fetchBlocklist()
const privacy = await sock.fetchPrivacySettings()
```

**استثناءات الخصوصية («جهات اتصالي إلا...»): قراءة القائمة وتعديلها، والـ dhash كايحمي من تعديل جهاز آخر**

<div dir="ltr">

```js
// "last" - "profile" - "status" - "groupadd" - "calladd" - "messages" - "online" - "readreceipts"
const exceptions = await sock.fetchPrivacyExceptions('last')
// exceptions: { category, addressingMode, dhash, users: [{ id, lid, phoneNumber, username }] }
const updated = await sock.updatePrivacyExceptions(exceptions, {
    add: ['212600000000@s.whatsapp.net'],
    remove: ['123456789012345@lid']
})
```

</div>

**واش هاد الشخص بلوكاني؟ (فحص صامت، بلا ما يتصيفط ميساج)**

<div dir="ltr">

```js
const blockedMe = await sock.isBlocked(jid)
// true = likely blocked, false = not indicated, null = inconclusive
```

</div>

**بروفايل وكتالوج Business**

<div dir="ltr">

```js
const biz = await sock.getBusinessProfile(jid)
// biz: wid, tag, address, description, website[], categories[], categoriesDetailed[{id,name}],
// email, category, business_hours{timezone,business_config[]}, commerceExperience, cartEnabled,
// botTypingIndicatorEnabled, businessCallingEnabled, memberSinceText, memberSinceTs, automatedType, callingAutomatedType,
// bizIdentityInfo{display_name,is_signed,phone_number,revoked,serial,type,vlevel}, pills[]
const catalog = await sock.getCatalog({ jid })
const collections = await sock.getCollections(jid)
const order = await sock.getOrderDetails(orderId, orderToken, sellerJid)

// Add / edit / delete a product in your own catalog (Business account).
// price is a normal amount: price: 1 shows as 1.00
const product = await sock.productCreate({
    name: 'Product name',
    price: 1,
    currency: 'MAD',
    description: 'Product description',
    images: [{ url: 'https://example.com/image.jpg' }], // or [fs.readFileSync('image.jpg')] / [buffer]
    url: 'https://example.com/product-1',
    code: 'TEST-1',
    isHidden: false
})
await sock.productUpdate(product.id, { price: 2 })
await sock.productDelete([product.id])
```

Quick replies (Business):

```js
const replies = await sock.getQuickReplies()
// [{ shortcut: 'hello', message: '...', timestamp: '1', keywords: [], count: 0, deleted: false }]
const all = await sock.getQuickReplies({ includeDeleted: true })
await sock.addOrEditQuickReply({ shortcut: 'hello', message: 'Hi!', timestamp: '1', keywords: ['hi'], associatedLabelIds: ['7'] })
await sock.removeQuickReply('1')
// edits/deletions from another device, by id (pass id back as timestamp):
sock.ev.on('quick-replies.update', ({ id, deleted, action }) => {})
```

Stickers of the account (favorite + recent):

```js
const favorites = await sock.getFavoriteStickers()
// [{ fileHash, url, directPath, mimetype, width, height, fileLength, mediaKey, fileEncSha256, isFavorite: true, isLottie, timestamp }]
const recents = await sock.getRecentStickers()
// [{ fileHash, url, directPath, mimetype, width, height, fileLength, mediaKey, fileEncSha256, weight, lastStickerSentTs, isLottie }]
const fresh = await sock.getRecentStickers({ refresh: true, timeoutMs: 15000 })
// expired media URL? ask the phone to re-upload (UPLOAD_STICKER), like WA Web:
const { stickers, missing } = await sock.requestStickerReupload(favorites)
// or automatically, only for the expired ones:
const favoritesFresh = await sock.getFavoriteStickers({ reuploadExpired: true, timeoutMs: 15000 })
const recentsFresh = await sock.getRecentStickers({ reuploadExpired: true })
sock.ev.on('stickers.reupload', ({ stanzaId, stickers }) => { /* fresh url/directPath/mediaKey */ })
```

Favorites are read live from app-state `regular_low`; recents arrive in
history sync at pairing. `getRecentStickers()` also asks the phone for a
recent-sticker bootstrap when it has no cache, but on an established
session the phone may not answer it (live-tested: no answer), so recents
are reliable from a fresh pairing. Both also arrive on
`messaging-history.set` as `favoriteStickers` / `recentStickers`.
Installed sticker packs are not synced to linked devices; a pack only
arrives as a `stickerPackMessage` in a chat. When a sticker media URL
expires (`oe=` in the past, or no url/directPath left), WA Web asks the
phone to re-upload it with the `UPLOAD_STICKER` peer-data operation;
`requestStickerReupload(stickers)` does the same manually (sticker
objects or fileHash strings, phone must be online) and resolves with
`{ requestId, requested, stickers, missing }`, while
`{ reuploadExpired: true }` on `getFavoriteStickers()` /
`getRecentStickers()` re-uploads only the expired ones automatically
and returns the list with fresh media fields (unchanged if the phone
does not answer).

Reading a sticker pack that arrived in a chat:

```js
const { normalizeMessageContent, readStickerPack } = require('mbaileys')
sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
        const received = normalizeMessageContent(msg.message)?.stickerPackMessage
        if (!received) continue
        const { downloadMediaMessage } = require('mbaileys')
        const archive = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage })
        const pack = await readStickerPack(archive, received)
        // pack: { packId, name, publisher, description, cover, stickers:
        //   [{ data, mimetype, emojis, accessibilityLabel, isAnimated, isLottie }] }
        console.log(pack.name, pack.stickers.length)
    }
})
```

The archive is unpacked in memory with WA Web's limits (at most 60
stickers of 1 MB); a damaged or oversized pack throws Boom 400.

Sending a pack whose stickers carry sound (`audioStickerPack`, or
`stickerPack` with an `audio` on any sticker — same shape as the original:
`stickers: [{ data, emojis?, audio? }]`; our older `{ sticker, audio, emojis }`
shape is still accepted): each sticker may add `audio`
(Buffer/URL/`{ audio, mimetype, waveform }`; non-Opus/M4A input is converted
to Opus, at most 256 KB). Any sticker with sound sends the pack inside
`audioStickerPackMessage` whichever key was used, a pack with no sound stays a
plain `stickerPackMessage`, and `audioStickerPack` with no sticker audio
throws. The sound
file goes inside the pack ZIP, `stickers[].audio`
(`fileName`/`fileSha256`/`mimetype`/`waveform`) points at it, and the sticker WebP
EXIF carries `sound-sha256` linking the two (WhatsApp rejects the
sound without it). Use at least 3 stickers, all static or all
animated, sound at most 10 seconds:

```js
await sock.sendMessage(jid, { audioStickerPack: {
    name: 'Pack', publisher: 'Me', cover: coverPng,
    stickers: [{ data: webpBuffer, audio: opusBuffer, emojis: ['🔊'] }]
} })
```

</div>

**كتالوج ديال حساب آخر / تفاصيل طلب: خاص توكن GraphQL ديال الكتالوج فالإعدادات (الكتالوج ديالك كيخدم بتوكن حساب الإعلانات بوحدو)**

<div dir="ltr">

```js
// إما فالإعدادات، إما بمتغير بيئة WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN
const sock = makeWASocket({ catalogGraphQLAccessToken: '...' })
// أو: WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN=... node bot.js
```

</div>

**حضور (متصل/يكتب) — الاشتراك ثم حدث presence.update**

<div dir="ltr">

```js
await sock.presenceSubscribe(jid)
```

</div>

الاشتراك برقم الهاتف كيمشي تلقائياً للـLID ديال الشخص (السيرفر ما كيجاوبش على الرقم)، وإلا فشل البحث كيبقى الرقم. حدث `presence.update` فيه `lastSeen` غير إلا كان وقت حقيقي (ماشي `deny`/`none`/`error`)، وفيه `groupOnlineCount` للگروبات (0 إلا حتى واحد ما متصل).

إعدادات السيرفر اللي كتستعملها المكتبة كتحفظ في `creds.serverProps` مع `creds.lastPropHash` وكترجع بعد إعادة الاتصال، ومنها مدة صلاحية توكنات الخصوصية (`sock.serverProps.tcTokenLifetime` و`tcTokenSentLifetime`؛ السيرفر صيفط 26 أسبوع في دجنبر 2026 بدل 4 الافتراضية). خاص `saveCreds` يحفظ `creds.update` كما هو باش ما تضيعش.

المحادثات وجهات الاتصال كيوصلو بالأحداث عند المزامنة: `chats.upsert`، `contacts.upsert`، `messaging-history.set` (انظر [الأحداث](#الأحداث-events)).

---

## الإعدادات وتغييرها

### الخصوصية

القيم: `all` الكل، `contacts` جهات الاتصال، `contact_blacklist` الكل إلا المستثنين، `none` حتى واحد.

**آخر ظهور**

<div dir="ltr">

```js
// "all" - "contacts" - "contact_blacklist" - "none"
await sock.updateLastSeenPrivacy('contacts')
```

</div>

**أي إعداد خصوصية بدالة وحدة**

<div dir="ltr">

```js
// name: "messages" - "call" - "lastSeen" - "online" - "profilePicture" - "status" - "readReceipts" - "groupsAdd"
await sock.updatePrivacySetting('lastSeen', 'contacts')
// 'defense' may be primary-device only
```

</div>

**تحويل الرقم/JID/LID لبعضياتهم**

<div dir="ltr">

```js
const pair = await sock.resolveJid('212600000000')
// { jid: '212600000000@s.whatsapp.net', lid: '123456789@lid' }
const pairs = await sock.resolveJids(['212600000000@s.whatsapp.net', '123456789@lid'])
```

</div>

**صورة البروفايل**

<div dir="ltr">

```js
// "all" - "contacts" - "contact_blacklist" - "none"
await sock.updateProfilePicturePrivacy('all')
```

</div>

**الستوري**

<div dir="ltr">

```js
// "all" - "contacts" - "contact_blacklist" - "none"
await sock.updateStatusPrivacy('contacts')
```

</div>

**التيك الأزرق: 'all' أو 'none'**

<div dir="ltr">

```js
// "all" - "none"
await sock.updateReadReceiptsPrivacy('all')
```

</div>

**شكون يزيدك للمجموعات**

<div dir="ltr">

```js
// "all" - "contacts" - "contact_blacklist"
await sock.updateGroupsAddPrivacy('contacts')
// "all" - "contacts" - "contact_blacklist" - "none"
await sock.updateStickersPrivacy('contacts')
```

</div>

**الظهور متصل: 'all' أو 'match_last_seen'**

<div dir="ltr">

```js
// "all" - "match_last_seen"
await sock.updateOnlinePrivacy('match_last_seen')
```

</div>

**شكون يتصل بيك**

<div dir="ltr">

```js
// "all" - "known"
await sock.updateCallPrivacy('all')
```

</div>

**شكون يصيفط ليك رسائل**

<div dir="ltr">

```js
// "all" - "contacts"
await sock.updateMessagesPrivacy('all')
```

</div>

### البروفايل

**الاسم**

<div dir="ltr">

```js
await sock.updateProfileName('New name')

// About
await sock.updateProfileStatus('My about text')
await sock.updateProfileStatus('At the beach', { emoji: '🏖️', duration: 86400 })
```

</div>

**صورة البروفايل**

<div dir="ltr">

```js
await sock.updateProfilePicture(
    sock.user.id,
    fs.readFileSync('me.jpg')
)
// or: await sock.updateProfilePicture(sock.user.id, { url: 'https://example.com/me.jpg' })
// or: await sock.updateProfilePicture(sock.user.id, buffer)
```

</div>

**حذف صورة البروفايل**

<div dir="ltr">

```js
await sock.removeProfilePicture(sock.user.id)
```

</div>

**صورة الغلاف (Business فقط)**

<div dir="ltr">

```js
const fbid = await sock.updateCoverPhoto(fs.readFileSync('cover.jpg'))
// or: await sock.updateCoverPhoto({ url: 'https://example.com/cover.jpg' })
// or: await sock.updateCoverPhoto(buffer)

await sock.removeCoverPhoto(fbid)
```

</div>

### الحظر والاختفاء الافتراضي

**حظر: 'block'، وفك الحظر: 'unblock'**

<div dir="ltr">

```js
// "block" - "unblock"
await sock.updateBlockStatus(jid, 'block')
```

</div>

**اختفاء افتراضي، 0 = إيقاف**

<div dir="ltr">

```js
// 0 (off) - 86400 (24h) - 604800 (7d) - 7776000 (90d)
await sock.updateDefaultDisappearingMode(86400)
```

**قراءة الاختفاء الافتراضي الحالي من الخادم**

<div dir="ltr">

```js
const mode = await sock.fetchDefaultDisappearingMode()
// mode: { duration, timestamp }
```

</div>

</div>

### المحادثة: كتم، أرشفة، تثبيت، قراءة

**كتم 8 ساعات، null = إلغاء**

<div dir="ltr">

```js
await sock.chatModify({
    mute: 8 * 60 * 60 * 1000
}, jid)
```

</div>

**أرشفة**

<div dir="ltr">

```js
await sock.chatModify({
    archive: true,
    lastMessages: [msg]
}, jid)
```

</div>

**تثبيت المحادثة**

<div dir="ltr">

```js
await sock.chatModify({ pin: true }, jid)
```

</div>

**تعليم كمقروءة**

<div dir="ltr">

```js
await sock.chatModify({
    markRead: true,
    lastMessages: [msg]
}, jid)
```

</div>

**ملاحظة على المحادثة (chat note) — الإنشاء كيرجع noteId، والحذف بنفس الـid**

<div dir="ltr">

```js
const noteId = await sock.setChatNote(jid, 'Follow up next week')
await sock.setChatNote(jid, 'Edited note', noteId)
await sock.deleteChatNote(jid, noteId)
// incoming: chats.update { id: jid, noteId, note } (note = null on delete)
```

</div>

**تيك أزرق لرسائل محددة**

<div dir="ltr">

```js
await sock.readMessages([msg.key])
```

**علامة تشغيل صوتية**

<div dir="ltr">

```js
await sock.markPlayed(msg.key)
```

</div>

**«يكتب…» — القيم: available / composing / recording / paused**

<div dir="ltr">

```js
// "available" - "unavailable" - "composing" - "recording" - "paused"
await sock.sendPresenceUpdate('composing', jid)
```

</div>

---

## القنوات (Newsletter)

**إنشاء ومتابعة**

<div dir="ltr">

```js
const channel = await sock.newsletterCreate('Channel name', 'Description')
await sock.newsletterFollow(channelJid)
await sock.newsletterUnfollow(channelJid)
```

</div>

**معلومات ومشتركين (Argo مفكوك فهوية أندرويد)**

<div dir="ltr">

```js
// type: "JID" - "INVITE" - "HANDLE" / role: "GUEST" - "FOLLOWER" - "ADMIN" - "OWNER"
const info = await sock.newsletterMetadata('JID', channelJid)
const subs = await sock.newsletterSubscribers(channelJid)
const mine = await sock.newsletterFetchAllParticipating()
```

</div>

**منشور نصي فقناة**

<div dir="ltr">

```js
await sock.sendMessage(channelJid, {
    text: 'New post'
})
```

</div>

**تفاعل مع منشور قناة**

<div dir="ltr">

```js
await sock.newsletterReactMessage(channelJid, serverId, '🔥')
```

</div>

**إحصائيات القناة والمنشورات (Insights)**

<div dir="ltr">

```js
const insights = await sock.newsletterInsights(channelJid, { count: 20 })
// { name, subscribers, role, posts: [{ server_id, views, reactions, reactionTotal, forwards, stars }], totals }
const post = await sock.newsletterPostInsights(channelJid, serverId)
// { server_id, views, reactions, reactionTotal, forwards, stars }
const analytics = await sock.newsletterAdminInsights(channelJid)
```

</div>

**إدارة**

<div dir="ltr">

```js
await sock.newsletterUpdateName(channelJid, 'New name')
await sock.newsletterUpdateDescription(channelJid, 'New description')
await sock.newsletterUpdatePicture(channelJid, fs.readFileSync('c.jpg'))
// or: await sock.newsletterUpdatePicture(channelJid, { url: 'https://example.com/c.jpg' })
// or: await sock.newsletterUpdatePicture(channelJid, buffer)
await sock.newsletterMute(channelJid)
await sock.newsletterDelete(channelJid)
```

</div>

---

## المجموعات

**إنشاء مجموعة**

<div dir="ltr">

```js
const group = await sock.groupCreate(
    'Group name',
    ['212600000000@s.whatsapp.net']
)

// with initial settings (original #3395); a participant WhatsApp
// could not add carries `error` in group.participants
const group2 = await sock.groupCreate('Announcements', [jid], {
    description: 'News from the team',
    announce: true, // only admins can send messages
    restrict: true, // only admins can change the settings
    joinApprovalMode: true,
    // "admin_add" - "all_member_add"
    memberAddMode: 'admin_add',
    // "admin_link" - "all_member_link"
    memberLinkMode: 'admin_link',
    ephemeralDuration: 7 * 24 * 60 * 60
})
```

</div>

**إدارة المشاركين**

<div dir="ltr">

```js
// add / remove / promote / demote
// "add" - "remove" - "promote" - "demote"
const results = await sock.groupParticipantsUpdate(groupJid, [jid], 'add')
// add only: results[0].addOutcome is 'invite_required' (send them an
// invite instead) or 'pending' (an admin has to approve them);
// results[0].requestError is set when the request itself failed
```

</div>

**مغادرة المجموعة**

<div dir="ltr">

```js
await sock.groupLeave(groupJid)
```

</div>

**رابط الدعوة**

<div dir="ltr">

```js
const code = await sock.groupInviteCode(groupJid)
await sock.groupRevokeInvite(groupJid)
await sock.groupAcceptInvite(code)

// tell admission apart from a pending approval request (#3395)
// outcome: "joined" - "pending"
const { jid: joinedJid, outcome } = await sock.groupJoinByCode(code)
```

</div>

**اسم المجموعة**

<div dir="ltr">

```js
await sock.groupUpdateSubject(groupJid, 'New name')
```

</div>

**وصف المجموعة**

<div dir="ltr">

```js
await sock.groupUpdateDescription(groupJid, 'New description')
```

</div>

**إعدادات المجموعة**

<div dir="ltr">

```js
// "announcement" - "not_announcement" - "locked" - "unlocked"
await sock.groupSettingUpdate(groupJid, 'announcement')
```

</div>

**اختفاء الرسائل، 0 = إيقاف**

<div dir="ltr">

```js
// 0 (off) - 86400 (24h) - 604800 (7d) - 7776000 (90d)
await sock.groupToggleEphemeral(groupJid, 86400)
```

</div>

**موافقة المشرف على الانضمام**

<div dir="ltr">

```js
// "on" - "off"
await sock.groupJoinApprovalMode(groupJid, 'on')
```

</div>

**طلبات الانضمام**

<div dir="ltr">

```js
const requests =
    await sock.groupRequestParticipantsList(groupJid)

// same requests as fixed-field objects: who asked, who submitted
// them (addedBy), when, and how
// method: "invite_link" - "linked_group_join" - "non_admin_add"
const pending = await sock.groupMembershipRequests(groupJid)
for (const { jid, addedBy, method, requestTime } of pending) {
    console.log(jid, method, addedBy, new Date(requestTime * 1000))
}

// withdraw requests you sent (for yourself or someone you suggested);
// status '200' = withdrawn, a missing person got no answer
const withdrawn = await sock.groupCancelMembershipRequests(groupJid, [jid])
```

</div>

**قبول طلب: 'approve'، رفض: 'reject'**

<div dir="ltr">

```js
// "approve" - "reject"
await sock.groupRequestParticipantsUpdate(
    groupJid, [jid], 'approve'
)
```

</div>

**بيانات بزاف ديال المجموعات فطلب واحد، وشكون يقدر يشارك رابط الدعوة**

<div dir="ltr">

```js
// up to 10000 groups in one query; errors = refused, truncated =
// very large (read with groupMetadata), missing = left out
const { groups, errors, truncated, missing } =
    await sock.groupMetadataBatch([groupJid1, groupJid2])

// "admin_link" - "all_member_link"
await sock.groupMemberLinkMode(groupJid, 'admin_link')
// block frequently forwarded messages: true - false
await sock.groupRestrictForwarded(groupJid, true)
// current values: metadata.memberLinkMode / metadata.noFrequentlyForwarded
```

</div>

---

## المكالمات

**رفض مكالمة واردة (من حدث call)**

<div dir="ltr">

```js
sock.ev.on('call', async ([call]) => {
  if (call.status === 'offer') await sock.rejectCall(call.id, call.from)
})
```

</div>

**رابط مكالمة صوتية أو 'video'**

<div dir="ltr">

```js
// "audio" - "video"
const link = await sock.createCallLink('audio')
```

</div>

**محادثة صوتية فالمجموعة (voice chat): بدء / دخول / wave / خروج**

<div dir="ltr">

```js
// Experimental, signaling only (no VoIP audio; use baileys-voip for media). Lightweight offer + phash like baileys-voip:
const { callId, creator } = await sock.startVoiceChat(groupJid)
// Join an existing one (callId/creator/groupJid from the incoming call event):
await sock.joinVoiceChat(callId, creator, groupJid)
// Wave = quiet "come join" notification: whole group, or only picked members:
await sock.waveAllVoiceChat(callId, creator, groupJid)
await sock.waveVoiceChat(callId, creator, groupJid, { users: [jid1, jid2] })
// Leave:
await sock.leaveVoiceChat(callId, creator, groupJid)
// Incoming: lightweight offers carry call.isVoiceChat + silenceReason vc_wave/vc_wave_all.
```

</div>

> ⚠️ الصوت فالمكالمات الصادرة ما خدامش من هاد المكتبة بوحدها (خاص محرك VoIP خارجي). الرفض والروابط خدامين. الـ voice chat تجريبي (signaling فقط) ومازال خاصو تجربة حية.

---

## الستوريات والحالة

**ستوري نص لجمهور محدد**

<div dir="ltr">

```js
await sock.sendMessage('status@broadcast', {
    text: 'Status text'
}, { statusJidList: [jid1, jid2] })
```

</div>

**ستوري صورة**

<div dir="ltr">

```js
await sock.sendMessage('status@broadcast', {
    image: { url },
    caption: 'Caption'
}, { statusJidList })
// same media forms as chat: image: fs.readFileSync('a.jpg') / image: buffer
// video status: { video: { url: 'https://example.com/v.mp4' } } /
// { video: fs.readFileSync('v.mp4') } / { video: buffer }
```

</div>

**ستوري بموسيقى (الصوت خاصو يتخلط فتراك الفيديو؛ الستيكر غير تعريف بالأغنية، وتقدر تدير صورة ألبوم من عندك)**

<div dir="ltr">

```js
// Path
await sock.sendMessage('status@broadcast', {
    video: fs.readFileSync('status-with-audio.mp4'),
    statusMusic: {
        songId: '27528021283461513',
        musicContentMediaId: '1890829848757869',
        title: 'ROUTINE',
        author: 'Stormy, MC PH',
        artwork: fs.readFileSync('album.jpg'), // or { url } or buffer
        overlapDurationInMs: 15000
    }
}, { statusJidList })
```

</div>

**تسجيل لائحة Close Friends 💜 (أرقام ولا JIDs، كيتنقاو بوحدهم)**

<div dir="ltr">

```js
await sock.setStatusPrivacy({
    name: 'Close friends',
    emoji: '💜',
    list: ['2126...', '2127...@s.whatsapp.net']
})

const closeFriends = await sock.getCloseFriends()
```

</div>

**ستوري Close Friends بلا statusJidList (اللائحة المسجلة ورقمك كيتزادو بوحدهم)**

<div dir="ltr">

```js
const status = await sock.sendMessage('status@broadcast', {
    text: 'Close friends only',
    closeFriends: true
})
```

</div>

**Advanced Chat Privacy (limit sharing: كيحبس export وحفظ الميديا وMeta AI فشات واحد) — فالكروبات غير الإطفاء خدام من الجهاز المرتبط، التشغيل خاصو الهاتف الأساسي (السيرفر كيرجع 426)**

<div dir="ltr">

```js
await sock.setAdvancedChatPrivacy(jid, true) // 1:1 chat
await sock.setAdvancedChatPrivacy(groupJid, false) // group: only turning off
const { enabled } = await sock.getAdvancedChatPrivacy(jid)
sock.ev.on('advanced-chat-privacy.update', (update) => {})
```

</div>

**حذف ستوريك (الجمهور لي تصيفطات ليه كيتفكر بوحدو)**

<div dir="ltr">

```js
await sock.deleteStatus(status.key.id)
```

</div>

**تفاعل مع ستوري**

<div dir="ltr">

```js
await sock.sendMessage('status@broadcast', {
    react: { text: '🔥', key: statusMsg.key }
}, { statusJidList: [authorJid] })
```

</div>

---

## التسميات (Labels)

**إنشاء تسمية**

<div dir="ltr">

```js
await sock.addLabel(jid, {
    name: 'VIP customer',
    color: 1
})
```

</div>

**ربط تسمية بمحادثة**

<div dir="ltr">

```js
await sock.addChatLabel(jid, labelId)
```

</div>

**فك تسمية من محادثة**

<div dir="ltr">

```js
await sock.removeChatLabel(jid, labelId)
```

</div>

**تسمية رسالة**

<div dir="ltr">

```js
await sock.addMessageLabel(jid, msgId, labelId)
```

</div>

**فك تسمية من رسالة**

<div dir="ltr">

```js
await sock.removeMessageLabel(jid, msgId, labelId)
```

</div>

---

## الأحداث (Events)

كل حدث كيتصنّت بـ `sock.ev.on('...', handler)`:

**كايجيب حالة الاتصال: QR، فتح، إغلاق وسبب الانقطاع**

<div dir="ltr">

```js
sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {})
```

**سبب رفض تسجيل الدخول بوضوح (حظر مؤقت، خروج، نسخة قديمة...)، كايجي قبل حدث الإغلاق**

<div dir="ltr">

```js
sock.ev.on('connection.update', ({ passkeyRequired }) => {
    // true ملي WhatsApp كيطلب passkey باش يكمل الربط (passkey_prologue_request)
    // mbaileys ما كيكملش passkey handshake بعد، غير كيعلمك مرة وحدة فكل اتصال
})
sock.ev.on('connection.update', ({ loginFailure }) => {
    // kind: "server-error" - "logged-out" - "temporarily-banned" - "locked" - "client-outdated" - "banned" - "bad-client" - "unknown"
    // loginFailure: { kind, reason, code, expiresAt, message, url, noticeTitle, noticeText }
})
```

</div>

</div>

**كايجيب تحديثات الاعتماد، خاص تحفظها بـ saveCreds**

<div dir="ltr">

```js
sock.ev.on('creds.update', saveCreds)
```

</div>

**كايجيب رسائل واردة/صادرة جديدة، ومنها الستوريات (remoteJid هو status@broadcast)**

<div dir="ltr">

```js
sock.ev.on('messages.upsert', ({ messages, type }) => {})
```

</div>

- `message.key.fromMe`: الرسالة من حسابك (من أي جهاز: الهاتف ولا جهاز مرتبط آخر).
- `message.key.device`: رقم جهاز المرسل بحال الأصلي (`0` هو الهاتف الرئيسي، `WADeviceId.PRIMARY`؛ `WADeviceId.COEXISTENCE` هو 99)، و`message.key.deviceId` نفس القيمة بالاسم ديالنا. القنوات والبوتات `undefined` ماشي 0، والرسالة المرسلة فيها رقم هاد الجهاز.
- `message.key.fromThis`: `true` غير إلا `fromMe` ورقم جهاز المرسل هو نفس رقم هاد الجهاز (`creds.me.id` / `creds.me.lid`، مثلا `:34`)؛ رسالة من الهاتف ولا جهاز مرتبط آخر كتكون `false`، ورسالة ماشي منك ديما `false`. كيتعمر فـ`messages.upsert` و`messaging-history.set` (بما فيه group history المستورد) وplaceholder resend؛ هوية المرسل كتتقارن حسب النوع (LID مع `me.lid` وPN مع `me.id`)، وجهاز ظرف التعديل/الحذف ما كيتنسخش على مفتاح الرسالة الأصلية (`false` تماك).

**كايجيب تحديثات رسائل: تيكات، تعديل، حالة**

<div dir="ltr">

```js
sock.ev.on('messages.update', (updates) => {})
```

</div>

**كايجيب حذف رسائل عند الجميع**

<div dir="ltr">

```js
sock.ev.on('messages.delete', ({ keys }) => {})
```

</div>

**كايجيب تفاعلات على الرسائل**

<div dir="ltr">

```js
sock.ev.on('messages.reaction', (reactions) => {})
```

</div>

**كايجيب تحديث ميديا رسالة (رابط تحميل جديد)**

<div dir="ltr">

```js
sock.ev.on('messages.media-update', (updates) => {})
```

</div>

**كايجيب إيصالات ما تعرفاتش رسالتها**

<div dir="ltr">

```js
sock.ev.on('messages.unknown-receipt', (receipt) => {})
```

</div>

**كايجيب رسالة من محادثة وهمية/غير معروفة**

<div dir="ltr">

```js
sock.ev.on('messages.fake-chat', (msg) => {})
```

</div>

**كايجيب إيصالات قراءة/استلام من المشاركين**

<div dir="ltr">

```js
sock.ev.on('message-receipt.update', (receipts) => {})
```

</div>

**كايجيب تاريخ المزامنة الأول: محادثات، جهات اتصال، رسائل، ستوريات**

<div dir="ltr">

```js
sock.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest }) => {})

// statuses from before you linked (not expired yet), oldest first;
// post.ignore = hide it. They are not in messages.upsert.
sock.ev.on('messaging-history.set', ({ statuses = [] }) => {
    for (const post of statuses) {
        if (!post.ignore) console.log(post.key.participant, post.message)
    }
})
// a history chunk that could not be downloaded/decoded (the initial
// bootstrap download is retried 3 times on network errors first):
sock.ev.on('messaging-history.error', ({ syncType, chunkOrder, retriable, attempts }) => {})
// An interrupted history chunk is kept in creds.pendingHistoryMessages and
// processed again after the next login (at most 3 starts, so it can arrive
// twice); save creds on every creds.update and keep unknown creds fields.
// Notifications over 64 KiB are not kept. The phone gets the history sync
// receipt when a chunk is finished, not when its notification arrives.
```

</div>

**كايجيب محادثات جديدة عند المزامنة**

<div dir="ltr">

```js
sock.ev.on('chats.upsert', (chats) => {})
```

</div>

**كايجيب تحديثات محادثات: كتم، أرشفة، تثبيت، غير مقروء**

<div dir="ltr">

```js
sock.ev.on('chats.update', (updates) => {})
```

</div>

**كايجيب حذف محادثات**

<div dir="ltr">

```js
sock.ev.on('chats.delete', (jids) => {})
```

</div>

**أحداث المجموعات الجديدة**

<div dir="ltr">

```js
// WhatsApp deleted a group/community
sock.ev.on('groups.delete', ({ id, reason, author, timestamp }) => {})
// these groups changed, WhatsApp did not say how: re-read them
sock.ev.on('groups.dirty', async (jids) => {
    const { groups } = await sock.groupMetadataBatch(jids)
})
// your account asked to join and waits for approval
sock.ev.on('group.membership-request', ({ id, method, timestamp }) => {})
// an admin cancelled a private invite
sock.ev.on('group.invite-revoked', ({ id, participant, expiration }) => {})
// a member reported a message to the admins
sock.ev.on('group.admin-report', ({ id, timestamp }) => {})
// groups linked to / unlinked from a community
// action: "link" - "unlink"
// direction: "sub_group" - "parent_group" - "sibling_group"
sock.ev.on('community.groups.update', ({ id, action, direction, groups }) => {})
// someone promoted/demoted in a linked group
// action: "promote" - "demote"
sock.ev.on('community-participants.update', ({ id, linkedGroupJid, action, participants }) => {})
// you muted/unmuted someone's statuses (also from your phone)
sock.ev.on('status-mute.update', ({ id, muted }) => {})
```

</div>

**كايجيب مسح محادثة من جهاز آخر: الرسائل حتى لآخر `messageRange` تمسحو، والنجوم كايبقاو إلا كان `keepStarred`**

<div dir="ltr">

```js
sock.ev.on('chats.clear', ({ id, keepStarred, messageRange }) => {})
```

</div>

**كايجيب إعدادات مجلد المحادثات المقفلة من جهاز آخر (بلا الكود السري نفسو)**

<div dir="ltr">

```js
sock.ev.on('chats.lock-settings', ({ hideLockedChats, hasSecretCode }) => {})
```

</div>

**كايجيب قائمة المحادثات المفضلة كاملة ومرتبة**

<div dir="ltr">

```js
sock.ev.on('favorites.update', ({ ids }) => {})
```

</div>

**كايجيب جهات اتصال جديدة**

<div dir="ltr">

```js
sock.ev.on('contacts.upsert', (contacts) => {})
```

</div>

**كايجيب تحديثات جهات اتصال: الاسم، الصورة، الحالة**

<div dir="ltr">

```js
sock.ev.on('contacts.update', (updates) => {})
```

**تغيير رقم جهة اتصال، تغيير LID، وطلب مزامنة جهات الاتصال**

<div dir="ltr">

```js
sock.ev.on('contacts.number-change', ({ oldJid, newJid, oldLid, newLid, timestamp }) => {})
sock.ev.on('contacts.lid-change', ({ oldLid, newLid }) => {})
sock.ev.on('contacts.sync-request', ({ after }) => {})
```

</div>

</div>

**كايجيب مجموعات جديدة**

<div dir="ltr">

```js
sock.ev.on('groups.upsert', (groups) => {})
```

</div>

**كايجيب تحديثات مجموعات: الاسم، الوصف، الإعدادات**

<div dir="ltr">

```js
sock.ev.on('groups.update', (updates) => {})
```

</div>

**كايجيب تغييرات مشاركي مجموعة: إضافة/حذف/ترقية/تنزيل/تغيير رقم**

<div dir="ltr">

```js
sock.ev.on('group-participants.update', ({ id, participants, action }) => {})
```

</div>

**كايجيب طلبات انضمام لمجموعة**

<div dir="ltr">

```js
sock.ev.on('group.join-request', (request) => {})
```

</div>

**كايجيب تحديث وسم عضو فمجموعة**

<div dir="ltr">

```js
sock.ev.on('group.member-tag.update', (update) => {})
```

</div>

**كايجيب حضور: متصل، يكتب، يسجل**

<div dir="ltr">

```js
sock.ev.on('presence.update', ({ id, presences }) => {})
```

</div>

**كايجيب مكالمات واردة وحالتها**

<div dir="ltr">

```js
sock.ev.on('call', (calls) => {})
```

</div>

**كايجيب إنشاء/تعديل/حذف تسمية**

<div dir="ltr">

```js
sock.ev.on('labels.edit', (label) => {})
```

</div>

**كايجيب ربط/فك تسمية بمحادثة أو رسالة**

<div dir="ltr">

```js
sock.ev.on('labels.association', (association) => {})
sock.ev.on('labels.reorder', ({ sortedLabelIds }) => {})
sock.ev.on('labels.sublist', (change) => {}) // { type: 'set'|'remove', predefinedId, chatId, subListId? }
sock.ev.on('chat-notes.update', (note) => {}) // { id, deleted, chatJid?, type?, content?, createdAt?, modifiedAt? }
sock.ev.on('stickers.favorite', ({ fileSha256, isFavorite, sticker }) => {})
sock.ev.on('stickers.remove-recent', ({ fileSha256, lastStickerSentTs }) => {})
sock.ev.on('call-log.sync', ({ record }) => {})
```

</div>

**كايجيب تفاعلات على منشورات قناة**

<div dir="ltr">

```js
sock.ev.on('newsletter.reaction', (reaction) => {})
```

</div>

**كايجيب عدد مشاهدات منشور قناة**

<div dir="ltr">

```js
sock.ev.on('newsletter.view', (view) => {})
```

</div>

**كايجيب تحديثات حية من قناة: منشورات جديدة**

<div dir="ltr">

```js
sock.ev.on('newsletter.live-update', (update) => {})
```

</div>

**كايجيب تغييرات مشتركي/مشرفي قناة**

<div dir="ltr">

```js
sock.ev.on('newsletter-participants.update', (update) => {})
```

</div>

**كايجيب تغييرات إعدادات قناة**

<div dir="ltr">

```js
sock.ev.on('newsletter-settings.update', (update) => {})
```

</div>

**كايجيب تحديثات قائمة الحظر**

<div dir="ltr">

```js
sock.ev.on('blocklist.update', ({ blocklist, type }) => {})
```

</div>

**كايجيب تحديثات إعدادات الحساب من app-state**

<div dir="ltr">

```js
sock.ev.on('settings.update', (settings) => {})
```

</div>

**كايجيب تحديثات مشاركة الموقع/الحدود**

<div dir="ltr">

```js
sock.ev.on('limit-sharing.update', (update) => {})
```

</div>

**كايجيب تقييد الحساب من واتساب، وكيجدد حالة timelock بعد خطأ 463**

<div dir="ltr">

```js
sock.ev.on('account.restricted', (info) => {})
sock.ev.on('connection.update', ({ reachoutTimeLock }) => {})
const reachoutTimeLock = await sock.fetchAccountReachoutTimelock()
```

</div>

**كايجيب تغيير مالك مجتمع**

<div dir="ltr">

```js
sock.ev.on('community-owner.update', (update) => {})
```

</div>

**Selecting an incoming business menu option**

<div dir="ltr">

```js
const { getInteractiveOptions, getMenuOptions, selectMenuOption } = require('mbaileys')

sock.ev.on('messages.upsert', async ({ messages }) => {
    const menu = messages[0]
    const options = getMenuOptions(menu) // [{ kind, id, label, description? }]
    if (!options.length) return
    const chosen = options.find(option => option.id === 'support') || options[0]
    await selectMenuOption(sock, menu, chosen.id) // real selection, quoted in the original chat
})

// getInteractiveOptions(menu) reads the same menu in the original's shape:
// [{ type, id, label, index? }] in display order, where type is one of
// 'list' | 'single_select' | 'buttons' | 'quick_reply' and index (buttons
// and quick_reply only) is the button's original position starting at 0.
// It skips malformed options, product lists, templates, carousels, forms,
// links and calls, and returns [] for replies and unsupported messages.
// Two rows can share a label: keep the id, sending the label as text does
// not select a row. Answer by id, quoting the menu:
//   list          -> { listReply: { title: label, listType: 1, singleSelectReply: { selectedRowId: id } } }
//   buttons       -> { type: 'plain', buttonReply: { id, displayText: label, index } }
//   quick_reply   -> { type: 'template', buttonReply: { id, displayText: label, index } }
//   single_select -> { nativeFlowResponse: { name: 'single_select', params: { id }, body: label } }
const choices = getInteractiveOptions(menu)
```

</div>

Supported: classic list rows (`listReply`), plain/template quick replies (`buttonReply`), and native-flow `quick_reply` / `single_select` rows. CTA URL/call/copy, catalog, payment and Galaxy/flow form buttons are not selections and are omitted; complete those through their own flow. Verify the business reply from the next incoming `messages.upsert` in the same chat; sending the label as plain text is not equivalent.

---

## مرجع دوال sock المفيدة

**غير الدوال المفيدة اللي ممكن تستعملها بنفسك، واللي ما تذكرتش فالأقسام اللي فوق، بمثال لكل وحدة. الدوال الداخلية اللي الكود كيستعملها لنفسه ما موثقاش هنا. المتغيرات المستعملة فالأمثلة:**

<div dir="ltr">

```js
const jid = '212600000000@s.whatsapp.net'
const groupJid = '120363000000000000@g.us'
const newsletterJid = '120363000000000000@newsletter'
const key = { remoteJid: jid, fromMe: false, id: 'MESSAGE_ID' }
```

</div>

### الاتصال

**حالة الاتصال**

<div dir="ltr">

```js
sock.logger // the logger passed in config
console.log(sock.getStatus()) // 'connecting' | 'open' | 'close'
console.log(sock.decodeJid('212600000000:12@s.whatsapp.net')) // strips the device part
```

</div>

**انتظار الاتصال والرسائل**

<div dir="ltr">

```js
await sock.waitForSocketOpen()
await sock.waitForConnectionUpdate(update => update.connection === 'open')
```

</div>


<div dir="ltr">

```js
// type: "get" - "set"
// type: "available" - "unavailable"
```

</div>

**إغلاق الجلسة**

<div dir="ltr">

```js
await sock.logout() // unlinks this device
sock.end(new Error('done')) // closes the socket without unlinking
```

</div>

### المحادثات وApp-State


<div dir="ltr">

</div>


<div dir="ltr">

```js
// "notify" - "append"
// "notify" - "append"
```

</div>

**App-State: إعادة مزامنة**

<div dir="ltr">

```js
// "critical_block" - "critical_unblock_low" - "regular_high" - "regular_low" - "regular"
// "critical_block" - "critical_unblock_low" - "regular_high" - "regular_low" - "regular"
await sock.resyncAppState(['regular'], false)
```

</div>

**جهات الاتصال والبوتات وLID**

<div dir="ltr">

```js
await sock.addOrEditContact(jid, { fullName: 'Ahmed', firstName: 'Ahmed' })
await sock.removeContact(jid)
const bots = await sock.getBotListV2()
const lidUser = await sock.getLidUser(jid)
```

</div>

**النجمة ومسح رسالة**

<div dir="ltr">

```js
await sock.star(jid, [{ id: 'MESSAGE_ID', fromMe: false }], true)
await sock.clearMessage(jid, key, Date.now())
```

</div>

**الحالة النصية وAbout والاختفاء**

<div dir="ltr">

```js
await sock.updateStatusText('Busy', '🔥')
await sock.updateTextStatus('Busy', '🔥')
const textStatuses = await sock.fetchTextStatus([jid])
const usyncTextStatuses = await sock.fetchTextStatusUsync(jid) // [{ id, status: { status, setAt, emoji?, duration? } }]
const about = await sock.fetchAbout(jid)
const durations = await sock.fetchDisappearingDuration(jid)
// true = turn off link previews - false = turn them back on
await sock.disableLinkPreview(true)
```

</div>

**تقرير بيانات الحساب والقنوات (GDPR)**

<div dir="ltr">

```js
// request: WhatsApp prepares the report over days, then notifies you
await sock.requestAccountReport()
await sock.requestNewsletterReport()
// status: read the current state of each report ('none' if never requested)
const accountReport = await sock.getAccountReportStatus()
const newsletterReport = await sock.getNewsletterReportStatus()
```

</div>

**سجل المجموعة**

<div dir="ltr">

```js
await sock.toggleGroupHistory(groupJid, true)
```

</div>

**المفضلة وإخفاء الستوري وقفل المحادثة**

<div dir="ltr">

```js
await sock.setFavorites([jid])
// guard against overwriting a change from another device: pass the
// last favorites.update list as expected; a mismatch rejects with 409
await sock.setFavorites([jid, groupJid], { expected: lastFavoriteIds })
await sock.muteStatus(jid, true) // hide this person's statuses; false to unhide
await sock.updateStatusMute(jid, true) // same thing, original #3394 name; true - false
await sock.lockChat(jid, true) // chat lock; false to unlock
```

</div>

**محادثات Meta AI**

<div dir="ltr">

```js
await sock.pinAiThread(jid, true)
await sock.renameAiThread(jid, 'My AI chat')
await sock.deleteAiThread(jid, [lastMessage])
```

</div>

**قوائم خصوصية الستوري**

<div dir="ltr">

```js
const lists = await sock.getCloseFriends()
// mode: "ALLOW_LIST" - "DENY_LIST" - "CONTACTS" - "CLOSE_FRIENDS" - "CUSTOM_LIST"
await sock.setCloseFriends({ mode: 'CUSTOM_LIST', customLists: [{ listId: 'close_friends', name: 'Close friends', emoji: '💜', isSelected: true, userJid: [jid] }] })
const sameLists = await sock.getStatusPrivacyLists() // alias of getCloseFriends
// mode: "ALLOW_LIST" - "DENY_LIST" - "CONTACTS" - "CLOSE_FRIENDS" - "CUSTOM_LIST"
await sock.setStatusPrivacyLists({ mode: 'CONTACTS', customLists: [] }) // alias of setCloseFriends
```

**قوائم الحالة: القراءة والتبديل والنشر (الأصلي #3365)**

القراءة: القوائم كيوصلو فـ`settings.update` وفـ`status.privacy`، و`getCloseFriends()` كيرجع آخر قيمة معروفة.

⚠️ `updateStatusAudience` كيبدل الإعداد كامل: واتساب كيخزنو كتلة وحدة، وأي لائحة ما دخلتيهاش غادي تتمسح حتى من الهاتف. ديما بدا من آخر قيمة وصلاتك، وبـ`expected` أي تبديل من جهاز آخر كيرجع خطأ 409 بلا ما يتكتب فوقو.

<div dir="ltr">

```js
sock.ev.on('settings.update', ({ statusPrivacy }) => {
    if (statusPrivacy) console.log(statusPrivacy.customLists)
})
sock.ev.on('status.privacy', (statusPrivacy) => {})

const current = await sock.getCloseFriends()
// mode: "ALLOW_LIST" - "DENY_LIST" - "CONTACTS" - "CLOSE_FRIENDS" - "CUSTOM_LIST"
await sock.updateStatusAudience({
    ...current,
    mode: 'CUSTOM_LIST',
    customLists: [{ listId: 'close_friends', name: 'Close friends', emoji: '💜', isSelected: true, userJid: [jid] }]
}, { expected: current })

// Purple ring + list name/emoji for viewers; statusJidList still
// decides who gets it (omit it to use the stored list).
await sock.sendMessage('status@broadcast', {
    text: 'Close friends only',
    statusAudience: { listId: 'close_friends', listName: 'Close friends', listEmoji: '💜' }
}, { statusJidList: [jid] })

// Group statuses have no custom-list audience: this throws 400.
await sock.sendMessage(groupJid, { text: 'hi', groupStatus: true, statusAudience: true })
```

**النشر لجمهور الإعدادات المحفوظة**

`resolveStatusAudience` كيحول الإعداد المحفوظ (من `settings.update` / `getCloseFriends()`) للائحة `statusJidList`، باش الستوري من هنا يوصل لنفس الناس بحال من الهاتف. ما كيسول واتساب على والو: خاصك تعطيه جهات الاتصال كاملة والروابط LID/PN، وإلا رمى خطأ بدل ما ينشر للناس الغلط.

<div dir="ltr">

```js
const { resolveStatusAudience } = require('mbaileys')

const current = await sock.getCloseFriends()
// mode: "ALLOW_LIST" - "DENY_LIST" - "CONTACTS" - "CLOSE_FRIENDS" - "CUSTOM_LIST"
const statusJidList = resolveStatusAudience(current, {
    isCurrent: true, // setting + contacts + mappings are up to date
    contacts: [jid1, jid2], // whole address book, without yourself
    contactsComplete: true,
    mappings: [{ lid, pn }] // LID of every phone number in the lists
})
await sock.sendMessage('status@broadcast', { text: 'hi' }, { statusJidList })
```

</div>

### المجموعات والمجتمعات


<div dir="ltr">

```js
// "get" - "set"
```

</div>

**دعوات V4 ومعلومات رابط الدعوة**

<div dir="ltr">

```js
await sock.groupRevokeInviteV4(groupJid, jid)
await sock.groupAcceptInviteV4(key, inviteMessage)
const inviteInfo = await sock.groupGetInviteInfo('INVITE_CODE')

// preview a private invite without joining, then join knowing
// whether you got in or wait for approval (#3395)
// outcome: "joined" - "pending"
// picture type: "preview" - "image"
const preview = await sock.groupGetInviteInfoV4(inviteMessage, inviterJid)
const picture = await sock.groupInvitePicture({ invite: inviteMessage, inviter: inviterJid })
const picture2 = await sock.groupInvitePicture({ jid: preview.id, code: 'INVITE_CODE' }, 'image')
const { outcome } = await sock.groupJoinByInvite(inviteMessage, key)
```

</div>

**إعدادات المجموعة**

<div dir="ltr">

```js
// "admin_add" - "all_member_add"
await sock.groupMemberAddMode(groupJid, 'admin_add')
// "admin_link" - "all_member_link"
await sock.groupMemberLinkMode(groupJid, 'admin_link')
await sock.groupRestrictForwarded(groupJid, true) // true - false
await sock.groupAdminReports(groupJid, true)
// "admin_share" - "all_member_share"
await sock.groupMemberShareHistoryMode(groupJid, 'admin_share')
```

</div>

**المجتمعات**

<div dir="ltr">

```js
const community = await sock.communityCreate('My community', { description: 'Hello' })
await sock.communityLinkGroup(community.id, groupJid)
await sock.communityUnlinkGroup(community.id, groupJid)
```

</div>

### القنوات Newsletter

**تحديث القناة وإجراءاتها**

<div dir="ltr">

```js
// "get" - "set"
await sock.newsletterUpdate(newsletterJid, { name: 'New name' })
// "follow" - "unfollow" - "mute" - "unmute"
await sock.newsletterAction(newsletterJid, 'follow')
```

</div>

**كتم، تفاعلات، وصورة القناة**

<div dir="ltr">

```js
await sock.newsletterUnmute(newsletterJid)
// "ALL" - "BASIC" - "NONE"
await sock.newsletterReactionMode(newsletterJid, 'ALL')
await sock.newsletterRemovePicture(newsletterJid)
```

</div>

**الإدارة والملكية**

<div dir="ltr">

```js
const adminCount = await sock.newsletterAdminCount(newsletterJid)
await sock.newsletterChangeOwner(newsletterJid, jid)
await sock.newsletterDemote(newsletterJid, jid)
const capabilities = await sock.newsletterAdminCapabilities(newsletterJid)
const allCapabilities = await sock.newsletterAdminCapabilities() // every managed channel: { [channelJid]: string[] }
const canPostStatus = await sock.newsletterCanPostStatus(newsletterJid)
const adminInfo = await sock.newsletterAdminInfo(newsletterJid)
```

</div>

**منشورات القناة وتحديثاتها**

<div dir="ltr">

```js
// "JID" - "INVITE"
const posts = await sock.newsletterFetchMessages('JID', newsletterJid, 20)
const updates = await sock.newsletterFetchUpdates(newsletterJid, 20)
await sock.subscribeNewsletterUpdates(newsletterJid)
const subscribed = await sock.newsletterSubscribed()
const messageUpdates = await sock.newsletterFetchMessageUpdates(newsletterJid)
const channelStatuses = await sock.newsletterFetchStatuses(newsletterJid, { count: 100, viewRole: 'owner' })
const channelStatusUpdates = await sock.newsletterFetchStatusUpdates(newsletterJid, { after: 99, count: 100 })
// "FOLLOWER_NOTIFICATIONS" - "ADMIN_NOTIFICATIONS"
await sock.newsletterUpdateUserSetting(newsletterJid, 'FOLLOWER_NOTIFICATIONS', true)
```

</div>

**أسئلة واستطلاعات وتفاعلات المنشورات**

<div dir="ltr">

```js
const responses = await sock.newsletterQuestionResponses(newsletterJid, '123')
const voters = await sock.newsletterPollVoters(newsletterJid, '123')
const senders = await sock.newsletterReactionSenderList(newsletterJid, '123')
await sock.newsletterQuestionResponseState(newsletterJid, '123')
```

</div>

**تثبيت منشورات القناة**

<div dir="ltr">

```js
await sock.newsletterPinMessages(newsletterJid, ['123'])
await sock.newsletterUnpinMessages(newsletterJid, ['123'])
```

</div>

**دعوات مشرفي القناة**

<div dir="ltr">

```js
await sock.newsletterCreateAdminInvite(newsletterJid, jid)
await sock.newsletterRevokeAdminInvite(newsletterJid, jid)
await sock.newsletterAcceptAdminInvite(newsletterJid, jid)
const pendingInvites = await sock.newsletterPendingAdminInvites(newsletterJid)
```

</div>

**وسوم المحتوى**

<div dir="ltr">

```js
await sock.newsletterLabelAiContent(newsletterJid, '123')
await sock.newsletterLabelPaidPartnership(newsletterJid, '123')
```

</div>

**اكتشاف القنوات**

<div dir="ltr">

```js
const found = await sock.newsletterDirectorySearch('football')
const followers = await sock.newsletterFollowers(newsletterJid)
const recommended = await sock.newsletterRecommended()
const similar = await sock.newsletterSimilar(newsletterJid)
const directory = await sock.newsletterDirectoryList({ view: 'RECOMMENDED' })
const categories = await sock.newsletterDirectoryCategories({ categories: ['NEWS'] })
const myAddOns = await sock.newsletterMyAddOns()
```

</div>

**تقارير القناة ومعاينة الروابط**

<div dir="ltr">

```js
const enforcements = await sock.newsletterEnforcements(newsletterJid)
const reports = await sock.newsletterReports(newsletterJid)
await sock.newsletterCreateReportAppeal(newsletterJid)
const linkPreview = await sock.newsletterLinkPreview(newsletterJid, { url: 'https://example.com' })
```

</div>

### أسماء المستخدمين Username

**التحقق والاقتراحات**

<div dir="ltr">

```js
const check = await sock.checkUsername('myname')
const checks = await sock.checkUsernameMulti(['myname', 'othername'])
const suggestions = await sock.getUsernameRecommendations()
```

</div>

**تعيين وحذف اسم المستخدم**

<div dir="ltr">

```js
await sock.setUsername('myname')
const mine = await sock.getUsername()
const myName = await sock.getMyUsername()
await sock.deleteUsername()
await sock.removeUsername() // alias of deleteUsername
```

</div>

**مفتاح اسم المستخدم PIN**

<div dir="ltr">

```js
await sock.setUsernamePin('1234')
await sock.setUsernameKey('1234') // alias of setUsernamePin
console.log(sock.isUsernameKey('1234'))
await sock.removeUsernamePin()
await sock.removeUsernameKey() // alias of removeUsernamePin
```

</div>

**حل الأسماء والبحث بها**

<div dir="ltr">

```js
const resolved = await sock.resolveUsername('myname')
const resolvedMany = await sock.resolveUsernames(['myname', 'othername'])
const onWhatsApp = await sock.onWhatsAppUsername('myname')
const foundUser = await sock.findUserByUsername('myname', '1234')
const contactNames = await sock.fetchContactUsernames(jid)
const sameNames = await sock.fetchUsernames(jid) // alias of fetchContactUsernames
```

</div>

**أسماء معروفة**

<div dir="ltr">

```js
console.log(sock.getKnownUsername(jid))
await sock.refreshUsername('myname')
```

</div>

### الإرسال والمكالمات والرسائل الغنية

**المكالمات**

<div dir="ltr">

```js
await sock.rejectCall(callId, jid)
// Signaling only: acceptCall does not carry VoIP audio.
await sock.acceptCall(callId, jid, creatorJid)
// true - false
await sock.muteCall(callId, jid, creatorJid, true)
await sock.endCall(callId, jid, 'rejected')
// With duration: terminate carries duration/audio_duration in ms, then
// the same duration is reported to @call like WA Web.
await sock.endCall(callId, jid, { durationMs: 9673, audioDurationMs: 9673, creator: creatorJid })
await sock.reportCallDuration(callId, jid, creatorJid, { audioDurationMs: 9693 })
await sock.raiseHand(callId, jid, creatorJid, true)
await sock.screenShare(callId, jid, creatorJid, true)
// Incoming call events: mute_v2 gives muted/muteState; terminate and
// duration give durationMs/audioDurationMs.
```

</div>

**الإيصالات**

<div dir="ltr">

```js
// trusted_contact token: issued to the peer automatically after a 1:1
// send, at most once per 7-day bucket; call it yourself only to force:
// true - false (already issued this bucket, or not a regular user)
// undefined (delivery) - "read" - "read-self" - "played"
await sock.sendReceipt(jid, undefined, ['MESSAGE_ID'], 'read')
// undefined (delivery) - "read" - "read-self" - "played"
await sock.sendReceipts([key], 'read')
```

</div>

**إرسال خاص لمجموعة**

<div dir="ltr">

```js
await sock.sendPrivateRelay(groupJid, [jid], { text: 'Hello' })
```

</div>

**الميديا**

<div dir="ltr">

```js
// mediaType: "image" - "video" - "audio" - "ptt" - "document" - "sticker" - "gif" - "ptv" - "product"
await sock.updateMediaMessage(message)
const file = await sock.getFile('https://example.com/file.jpg')
await sock.sendFile(jid, './file.pdf', 'file.pdf', 'caption')
// "image" - "video" - "audio" - "ptt" - "document" - "sticker" - "gif" - "ptv"
const downloaded = await sock.downloadM(message, 'image', './out.jpg')
```

</div>

**سجل المجموعة**

<div dir="ltr">

```js
await sock.uploadGroupHistory(encryptedFile, fileEncSha256)
await sock.sendGroupHistory(groupJid, jid, { media, metadata })
await sock.sendGroupHistoryToMembers(groupJid, [jid], messages)
await sock.importGroupHistoryBundle(message)
```

</div>

**ألبوم وملصق صوتي واسم ومنشن**

<div dir="ltr">

```js
await sock.sendAlbum(jid, [{ image: { url: './1.jpg' } }, { image: { url: './2.jpg' } }])
await sock.sendAlbum(jid, [{ image: fs.readFileSync('./1.jpg') }, { video: buffer }])
// audio sticker: sticker takes Buffer/{ url }; audio takes a Buffer (or an audioMessage object)
await sock.sendAudioSticker(jid, { url: './sticker.webp' }, fs.readFileSync('./audio.mp3'))
await sock.sendAudioStickerNaked(jid, fs.readFileSync('./sticker.webp'), buffer) // alias
console.log(sock.parseMention('Hello @212600000000'))
console.log(sock.getName(jid))
```

</div>

**ثيم وخلفية المحادثة**

<div dir="ltr">

```js
// Built-in color scheme: 'Name@Tonal' / 'Name@Minimal' (chatThemeId: 'Emerald' means 'Emerald@Tonal')
await sock.setChatTheme(jid, { colorSchemeId: 'Emerald@Tonal' })
await sock.setChatBubbles(jid, 'Emerald@Minimal')
// Solid background: '#RRGGBB' / '#AARRGGBB' string or ARGB integer (0xff112233)
await sock.setChatTheme(jid, { solidColor: { colorLight: '#e7f6ec', colorDark: '#0b141a', isDoodleEnabled: true } })
// Stock / animated wallpaper by id; dimLevel is 0..1 (opacity 0..100 also works)
await sock.setChatTheme(jid, { stockImage: { stockImageId: 'stock-id', dimLevel: 0.3 } })
await sock.setChatTheme(jid, { animatedWallpaper: { animatedWallpaperId: 'anim-id', opacity: 30 } })
// Custom wallpaper, Baileys media style like { image: Buffer } / { image: { url } }:
// wallpaper is a Buffer, { url } (URL or local path), or an uploaded object (below).
// wallpaper.type: "custom" - "solid" - "stock" - "animated" - "default"
await sock.setChatWallpaper(jid, { url: './wallpaper.jpg' }, { dimLevel: 0.3 })
await sock.setChatWallpaper(jid, fs.readFileSync('./wallpaper.jpg'))
await sock.setChatTheme(jid, { wallpaper: { url: './wallpaper.jpg' }, dimLevel: 0.3 })
await sock.setChatTheme(jid, { wallpaper: { type: 'solid', colorLight: '#e7f6ec', colorDark: '#0b141a' } })
await sock.setChatTheme(jid, { wallpaper: { type: 'stock', id: 'stock-id', dimLevel: 0.3 } })
// customImage/solidColor/stockImage/animatedWallpaper/defaultWallpaper still work as aliases
// Default wallpaper / clear the shared theme
await sock.setChatTheme(jid, { defaultWallpaper: true })
await sock.setChatTheme(jid, false) // clearTheme
await sock.setChatWallpaper(jid, null) // back to default wallpaper
// Same thing through sendMessage (customImage upload included); false clears
await sock.sendMessage(jid, { chatTheme: { colorSchemeId: 'Emerald@Tonal' } })
await sock.sendMessage(jid, { chatTheme: { wallpaper: { url: './wallpaper.jpg' }, dimLevel: 0.3 } })
await sock.sendMessage(jid, { chatTheme: { wallpaper: fs.readFileSync('./wallpaper.jpg'), dimLevel: 0.3 } })
await sock.sendMessage(jid, { chatTheme: { wallpaper: buffer, dimLevel: 0.3 } })
await sock.sendMessage(jid, { chatTheme: false })
// Reuse an uploaded wallpaper in many chats without re-uploading:
// upload once, then pass the returned object anywhere a custom image goes.
// mediaKey/fileEncSha256/fileSha256 may be Buffer/Uint8Array or base64
// strings, so the object can be JSON-persisted and reused later.
const wallpaper = await sock.uploadChatWallpaper({ url: './wallpaper.jpg' }, { dimLevel: 0.3 })
// wallpaper = { directPath, mediaKey, fileEncSha256, fileSha256, dimLevel }
await sock.setChatWallpaper(groupJid, wallpaper)
await sock.setChatTheme(jid, { wallpaper })
await sock.sendMessage(jid, { chatTheme: { wallpaper, dimLevel: 0.5 } })
// Receiving: emitted for 1:1/group changes; newsletter/status/broadcast,
// malformed settings, and timestamps >5min in the future are ignored.
// Sending to newsletter/status/broadcast throws a 400 error.
sock.ev.on('chat-theme.update', change => {
    // { id, jid, author, fromMe, key, settingTimestampMs, clearTheme,
    //   colorSchemeId, defaultWallpaper, solidColor, stockImage,
    //   animatedWallpaper, customImage, wallpaper, chatThemeSetting, message }
    console.log(change.jid, change.author, change.colorSchemeId, change.clearTheme)
})
const change = sock.getChatThemeChange(message) // same parse, or null
const ephemeral = await sock.getEphemeralGroup(groupJid)
```

</div>

**تسمية العضو وشارة المشرف ومشاركة الحدود**

<div dir="ltr">

```js
await sock.updateMemberLabel(groupJid, 'VIP', true)
await sock.updateMemberLabel(groupJid, 'VIP', { showAdminBadge: true }) // original #3363 options form
await sock.addAdminTag(groupJid, true, 'Admin')
await sock.setLimitSharing(jid, true) // alias of setAdvancedChatPrivacy
const limitSharing = await sock.getLimitSharing(jid) // alias of getAdvancedChatPrivacy
```

</div>

**رسائل غنية وMarkdown**

<div dir="ltr">

```js
await sock.sendMarkdown(jid, '**bold** text')
await sock.sendMarkdownQuote(jid, { text: 'quoted' })
await sock.sendTable(jid, ['Name', 'Age'], [['Ahmed', '30']])
await sock.sendList(jid, [{ title: 'One' }], null, { title: 'Menu' })
await sock.sendCode(jid, 'console.log(1)')
await sock.sendEquation(jid, 'x^2 + y^2 = z^2')
await sock.sendHtml(jid, '<b>Hello</b>')
// Table submessage (messageType 4); text = 2, code = 5
await sock.sendRichMessage(jid, [
    { messageType: 2, messageText: 'Results' },
    { messageType: 4, tableMetadata: { title: 'Scores', rows: [
        { items: ['Name', 'Score'], isHeading: true },
        { items: ['Ahmed', '30'] }
    ] } }
])
// Same table via sendMessage content:
await sock.sendMessage(jid, { title: 'Scores', table: [['Name', 'Score'], ['Ahmed', '30']] })
await sock.sendRichAIResponse(jid, { text: 'Hello' })
await sock.sendRichMediaMessage(jid, { text: 'Hello' })
await sock.sendMenuButtonCard(jid, { title: 'Menu' })
```

</div>

كل دوال rich (`sendRichMessage`/`sendTable`/`sendList`/`sendCode`/`sendMarkdown`/`sendRichAIResponse`/`sendHtml` و`sendMessage({ table })`) كتصيفط `botForwardedMessage → richResponseMessage` مع `messageContextInfo` (`deviceListMetadataVersion: 2`). الـwrapper ضروري للوصول: `richResponseMessage` بوحدو فالأعلى كيقبلو السرفر ولكن ما كيوصلش للمستقبلين (تجربة حية 2027-01-01: بلا receipts، وبالـwrapper وصلو delivery/read receipts). الشكل اللي كيبان فالهاتف: `botMetadata.botResponseId` برا + علامات forwarded لداخل (`isForwarded`/`forwardingScore: 1`/`forwardOrigin: 4`) بلا `forwardedAiBotMessageInfo`/botJid؛ بلا العلامات كيبان unsupported. **الجدول خاصو variant P: submessages بوحدهم بلا `unifiedResponse`** — بيه كيبقى الجدول ورا تحذير «can't verify the security of this media / Download»، وبلا بيه كيبان مباشرة (تجربة حية P مقابل I/N/O/Q/R/S). داكشي علاش أي رسالة فيها table submessage كيتحيد منها unifiedResponse تلقائياً، حتى إلا عطيتيه بـ`options.unifiedResponse`. النص والكود وHTML كيبقى عندهم `unifiedResponse` مبني تلقائياً من submessages، و`options.useMarkdown: false` كيلغي بناءه ليهم، و`options.unifiedResponse` كيخليك تعطي payload ديالك. الـbotJid بوحدو هو انتحال Meta AI وكيبقى غير بـ`{ allowBotAttribution: true }` صريح.

**ردود Meta AI**

<div dir="ltr">

```js
await sock.fakeReply(jid, 'fake text', 'real text', jid)
```

</div>

**أنواع خاصة**

<div dir="ltr">

```js
await sock.sendInstantImage(jid, { url: './image.jpg' })
await sock.sendInstantImage(jid, fs.readFileSync('./image.jpg'))
await sock.sendInstantVideo(jid, { url: './video.mp4' })
await sock.sendInstantVideo(jid, buffer)
await sock.sendPaymentDetails(jid, content)
await sock.sendCarousel(jid, cards)
await sock.sendStatusMentions({ text: 'Hello' }, [jid])
```

</div>

**الجدولة**

<div dir="ltr">

```js
const scheduled = await sock.scheduleMessage(jid, { text: 'Later' }, Date.now() + 3600000)
await sock.unscheduleMessage(jid, scheduled.key)
```

</div>

### الستوريات والحالة

**الاستماع للستوريات**

<div dir="ltr">

```js
sock.onStatusMessage(status => {})
sock.onGroupStatusMessage(status => {})
```

</div>

**التفاعل مع الستوريات**

<div dir="ltr">

```js
await sock.likeStatus(status, '❤️')
await sock.viewStatus(status)
await sock.commentStatus(status, 'Nice!')
const statusMedia = await sock.downloadStatus(status)
await sock.deleteStory('STATUS_ID', [jid]) // alias of deleteStatus
await sock.sendNewsletterStatus(newsletterJid, { text: 'Hello' })
```

</div>

**ستوريات المجموعات**

<div dir="ltr">

```js
await sock.likeGroupStatus(status, '❤️')
await sock.viewGroupStatus(status)
await sock.deleteGroupStatus(groupJid, key)
```

</div>

### الاستقبال والأعمال


<div dir="ltr">

</div>

**بروفايل الأعمال**

<div dir="ltr">

```js
const { BUSINESS_CATEGORIES, searchBusinessCategories } = require('mbaileys')
const found = searchBusinessCategories('travel') // [{ id: '128232937246338', name: 'Travel Transportation' }, ...]
const alsoOnSock = sock.searchBusinessCategories('bakery')
await sock.updateBusinessProfile({ description: 'My shop', categories: found.map(c => c.id) }) // categories: category IDs (old spelling updateBussinesProfile still works, deprecated)
const features = await sock.getBusinessFeatures() // { bbPro: { status, eligible }, marketingMessages: { status, eligible } }
const onlyMarketing = await sock.getBusinessFeatures({ bbPro: false })
const optOut = await sock.getOptOutList() // { dhash, list: [jid, ...], items: [{ jid, ... }] }
```

</div>

---


**رد وتفاعل وتحويل بسرعة**

<div dir="ltr">

```js
await sock.reply(jid, 'Hello', quotedMessage) // reply, optionally quoting a message
await sock.react(jid, key, '❤️') // react to a message by key (or pass the message)
await sock.forward(jid, message) // forward a received message to another chat
```

</div>

**اسم فئة الأعمال وخصوصية معاينة الروابط**

<div dir="ltr">

```js
console.log(sock.getBusinessCategoryName('128232937246338')) // category name by id
await sock.updateDisableLinkPreviewsPrivacy(true) // same as disableLinkPreview(true)
```

</div>


---

## Builders: CFC وAIRich وA2UI

**CFC / CFCBuilder — حزمة تاريخ مجموعة (group history bundle)**

<div dir="ltr">

```js
const { CFC } = require('mbaileys')
const builder = new CFC(sock).builder()
builder.addText('Hello', { participant: '212600000000@s.whatsapp.net', timestamp: 1700000000 })
await builder.send(groupJid, targetJid)
```

</div>

**AIRich — رد غني (rich response) بعناوين ونص وجداول**

<div dir="ltr">

```js
const { AIRich } = require('mbaileys')
await new AIRich(sock).addHeading('Title').addText('Body').send(jid)
```

</div>

**A2UI / sendA2UIWidget — ويدجت تفاعلي بصيغة A2UI**

<div dir="ltr">

```js
const { A2UI, sendA2UIWidget } = require('mbaileys')
const a2ui = new A2UI()
a2ui.only(a2ui.text('Hello'))
await sendA2UIWidget(sock, jid, { a2ui, bodyText: 'Hello' })
```

</div>

**extractAudioStickerMessage — استخراج الملصق والصوت من رسالة ملصق صوتي**

<div dir="ltr">

```js
const { extractAudioStickerMessage } = require('mbaileys')
const parts = extractAudioStickerMessage(msg.message)
// parts: { stickerMessage, audioMessage } or undefined
```

</div>

---

## الاعتماديات الاختيارية ومتغيرات البيئة والتطوير

المكتبة كتخدم بلا حتى peer dependency. هادو اختيارية (`peerDependenciesMeta.optional`)، كتثبت غير اللي محتاج، والميزة اللي كتعتمد عليها كتطيح بخطأ واضح إلا ما كانتش:

<div dir="ltr">

| Package | Needed for |
|---|---|
| `sharp` or `jimp` | image thumbnails / resizing, PDF & document previews |
| `qrcode-terminal` | printing the pairing QR in the terminal |
| `music-metadata` | audio duration / metadata |
| `audio-decode` | audio waveform generation (plus system `ffmpeg` for some audio paths) |
| `mathjax-full` | LaTeX rendering (`renderLatexToPng` etc.) |
| `cache-manager` | `makeCacheManagerStore` |
| `better-sqlite3` | `useSqliteAuthState` on Node < 22.5 (Node >= 22.5 uses built-in `node:sqlite`; Bun uses `bun:sqlite`) |
| `pg` | `openPostgresAuthStore` with a connection string (not needed when you pass your own `{ pool }`) |

```bash
npm install sharp qrcode-terminal   # example: only what you use
```

Environment variables:

| Variable | Effect |
|---|---|
| `WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN` | Catalog GraphQL access token, used when `catalogGraphQLAccessToken` is not set in the socket config |
| `WA_PROTO_OUTPUT_DIR` | Maintainers only: dry-run output directory for `scripts/` proto generation |

TypeScript declarations are bundled in `index.d.ts` (core surface typed:
makeWASocket, SocketConfig, auth-state helpers, JID helpers,
DisconnectReason, Browsers; the remaining named exports are declared as
`any` for now). `WAProto/index.d.ts` is the generated protobuf surface.
Import from `mbaileys` or `mbaileys/WAProto`; deep imports
(`mbaileys/lib/...`) still resolve through the exports map but are
deprecated and may be removed in 8.0.0. Regenerate declarations after
changing the public surface: `node scripts/generate-types.js`.

Developing / verifying a checkout (Node `^20.19.0 || >=22.12.0`):

```bash
npm ci          # exact install from the committed package-lock.json
npm test        # token-dictionary check + node --test offline suite in test/
npm run lint    # ESLint 8 over lib/ and test/ (bug-catching rules, no formatting rules)
```


Security defaults: fetching media from a URL refuses non-public
addresses (localhost/LAN/link-local, revalidated on every redirect),
embedded credentials and non-standard ports, unless the caller
explicitly passes `allowNonPublicUrl: true` / `allowUrlCredentials: true`
/ `allowNonStandardPort: true` in the media options. Local files are
only read through the explicit `{ path: '...' }` media form (or
`allowLocalFiles: true` in the media/send options): a `{ url }` value
that is a path or `file://` is refused, so untrusted input cannot read
local files. App-state MAC verification is on by default
(`appStateMacVerification: { patch: true, snapshot: true }`; record and
patch MAC failures reject the sync, an LTHash mismatch is logged).
Contact identity keys are pinned on first use; a change logs and emits
`identity.changed`, and `strictIdentity: true` in the socket config
rejects the session instead of accepting the new key. Private-relay
(SPR) sends verify targets are group members
and persist the retry-audience restriction before sending; pass
`skipMembershipCheck: true` only if you intentionally relay to
non-members.

Releases are manual: the GitHub release and GitHub Packages workflows run
only from `workflow_dispatch` and are gated on `npm test` + `npm run lint`.
There is no `release`/`changelog` npm script.

---


## الحدود (شنو ماشي مضمون)

- مكتبة غير رسمية: استعمالها يقدر يخالف شروط WhatsApp ويعرض الرقم للحظر، خصوصاً مع الإرسال الجماعي.
- ماشي كل دالة مختبرة حياً؛ `npm test` اختبارات offline (هوية JID، binary، auth، builders، سطح API) وما كتثبتش سلوك الخادم. جرّب على رقم تجريبي قبل الإنتاج.
- ملفات الجلسة (auth) مخزنة بصلاحيات 0600 ولكن **ماشي مشفرة**: أي واحد وصل للملفات يقدر يسرق الهوية. قيّد الوصول، وما ترفعهمش لـ Git، واستعمل TLS+AUTH إلا خزنتي في Mongo/Redis.
- `acceptCall` إشارة فقط (signaling): ما كاينش صوت VoIP.
- الأنواع: السطح الأساسي مكتوب في `index.d.ts`، وباقي الصادرات `any` حالياً؛ deep imports مهجورة (deprecated) وتقدر تحيد في 8.0.0.
- التغييرات والتوافق: شوف `CHANGELOG.md`؛ الأسماء القديمة (aliases) مهجورة من 7.7.0 وما تحيدش قبل 8.0.0.

## فروق على الأصلي (Upstream differences)

هادو عقود API مقصودة ومختبرة في `test/`، ماشي أخطاء:

- `DisconnectReason`: ‏`connectionClosed: 428` (انقطاع مؤقت، عاود بنفس الجلسة)، `connectionLost`/`timedOut: 408`، `unavailableService: 503`، `restartRequired: 515`، `loggedOut: 401` (مسح auth وعاود الربط).
- سبب إغلاق WebSocket (الأصلي #3679): ملي كيتسد الاتصال، `lastDisconnect.error.data` كيحفظ `wsCloseCode` و`wsCloseReason` و`wsCloseKind` (وزيد عليهم `wsCode`/`wsReason` بنفس القيم، أسماء الأصلي #3694) (`normal`/`going-away`/`service-restart`/`server-error`/`try-again-later`/`application`/`abnormal`) و`wsError` إلا سبق خطأ ws الإغلاق. كود الحالة كيتبع الإغلاق الحقيقي: `1012` كيولي `515 restartRequired`، و`1001`/`1011`/`1013`/`1014` كيوليو `503`، و`1000` كيبقى `428`، والقطع غير العادي `1006` كيولي `408` — إلا كان خطأ handshake محدد (بحال `403`) كيبقى هو كود الحالة مع حفظ `wsCloseCode: 1006`.
- WebSocket: ‏`waWebSocketUrl` خاصو يكون `wss://`؛ `ws://` مرفوض إلا بـ `allowInsecureWebSocket: true` (خادم تجريبي محلي فقط). خيارات ws غير عبر `webSocketOptions` بقائمة مسموحة (`headers`, `agent`, `origin`, `perMessageDeflate`, `maxPayload`, `handshakeTimeout`, `protocol`)؛ أي مفتاح آخر كيرمي خطأ، و`rejectUnauthorized` ما كيتقبلش أبداً.
- JID صارم: `isPnUser`/`isLidUser`/`isHostedPnUser`/`isHostedLidUser` كيقبلو غير مستخدم رقمي على الخادم الصحيح؛ الصيغ الفاسدة (`abc@s.whatsapp.net`) مرفوضة. `isValidJid`/`isUserJid` جداد، والمشاركون في المجموعات كيقبلو hosted/hosted.lid.
- `Browsers.android(isBusiness)`: boolean، ماشي نسخة أندرويد.
- أزرار تفاعلية: اختيار native-flow كيتبع شكل WA Web الحالي (mixed v9 للنسخ/العروض)، ويقدر يختلف على الأصلي؛ `getBizNodeForMessage` كيعطي عقدة `<biz>` الصحيحة لهاد الشكل.
- أحداث محمية (الأصلي #3561–#3563، #3567): listener كيرمي خطأ ما كيحبسش باقي listeners فنفس الحدث، ونسخة رسالة فاشلة ففك التشفير ما كتبدلش النسخة المقروءة، ورسالة مجموعة تقرات ما كتضيعش بسبب أجزاء مكررة. `jidAddressKind(jid)` كيرجع `pn` لرقم الهاتف (حتى hosted)، و`lid` لـLID (حتى hosted.lid)، وإلا اسم الخادم (`g.us`/`newsletter`/`broadcast`...)، و`flushEvents(ev, logger)` كيفرغ الأحداث المحتجزة بلا ما خطأ listener يوقف الخدمة.
- سرعة وموثوقية (الأصلي #3444–#3497، #3572، #3575–#3577، #3582–#3586، #3591–#3595، #3608، #3610–#3611): ترحيل الجلسة ما كيمسحش النسخة، إيقاف ترحيل الجلسة إلا تدمر الـsocket، منشور القناة كيوصل حتى إلا فشل ack، `receivedPendingNotifications` بعد آخر رسالة معلقة (سقف 20 ثانية)، والـsocket الجديد بنفس الاعتماد كيتسنى حتى دقيقة تسليم الرسائل اللي كتتسجل قبل ما يتصل باش يبقى الترتيب. أول retry كيعاود إنشاء جلسة التشفير بدل الإرسال بنفس الجلسة الخاسرة (مرة في الساعة لكل جهاز)، `newsletterMetadata('invite', code)` كيقرا الرد المدفون تحت `xwa2_newsletter`، وأول دخول بعد الربط كيرفع pre-keys بلا ما يسول على العدد والـLID كيتحفظ غير إلا تبدل. ترميز وفك النودات الثنائية أسرع بنفس البايتات والنتيجة، وHKDF على Bun كيستعمل `hkdfSync` المدمج (Node كيبقى كما هو). حدود أمان سخية: فحص روابط بلا ReDoS، وسقوف للـretry/الرسائل المجدولة/الميديا ما كتكسرش المجموعات الكبيرة.
- مفاتيح الأجهزة وترتيب الرسائل وLID (الأصلي #3578، #3618، #3692، #3693): مفاتيح جهاز ناقصة أو JID فاسد (بحال device 99 ماشي hosted) كتفشل غير لداك الجهاز بخطأ `INVALID_BUNDLE` وباقي الأجهزة كتاخد جلساتها، و`assertCompleteBundle(bundle)` كيدير نفس الفحص قبل إنشاء الجلسة. جواب مفاتيح قديم ما كيبدلش جلسة بداتها تسجيلة جديدة من بعد الطلب (رسالة offline ما كتحسبش جديدة). رسائل نفس المحادثة كيبقاو بترتيب الوصول، وhandler عالق من اتصال سالا ما كيحبسش الاتصال اللي بعدو. بحث LID داخل transaction ما كيعمرش الـcache المشترك، وزوج LID/PN تسجل داخل transaction كيتنشر ويتعلن بـ`lid-mapping.update` غير من بعد commit ديال transaction الخارجية (rollback: والو)؛ `keys.afterTransaction(onCommit, onRollback)` كيسجل خدمة بحال هادي وكيرد `false` برا transaction.
- `libsignal` مثبت بـ `~6.0.1` حيت المكتبة كتستعمل deep imports (`libsignal/src/...`)؛ ترقية minor خاصها مراجعة. `protobufjs` في الجذر `^8.8.0` للتشغيل، وفي `scripts/` مثبت `7.6.6` لتوليد WAProto فقط (الكود المولّد خدام مع 7 و8).

## أنواع JID وكيفاش تفرق بيناتهم

<div dir="ltr">

```js
const { isJidGroup, isJidNewsletter, isLidUser, isPnUser, jidNormalizedUser } = require('mbaileys')

isJidGroup('120363000000000000@g.us')        // true: group
isJidNewsletter('120363000000000000@newsletter') // true: channel
isPnUser('212600000000@s.whatsapp.net')       // true: phone-number user
isLidUser('123456789012345@lid')              // true: LID user
jidNormalizedUser('212600000000:5@s.whatsapp.net') // '212600000000@s.whatsapp.net'
```

</div>

- `@s.whatsapp.net`: مستخدم برقم الهاتف (PN).
- `@lid`: مستخدم بـ LID، ماشي رقم هاتف؛ ما تحاولش تستخرج منو رقم.
- `@g.us`: مجموعة، و`@newsletter`: قناة، و`status@broadcast`: الستوريات.

## تحميل الميديا من رسالة واردة

<div dir="ltr">

```js
const { downloadMediaMessage } = require('mbaileys')

sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0]
    if (!msg.message?.imageMessage && !msg.message?.videoMessage) return

    // Buffer
    const buffer = await downloadMediaMessage(msg, 'buffer', {})
    require('fs').writeFileSync('downloaded-media', buffer)
})
```

</div>

## Store: حفظ المحادثات والرسائل في الذاكرة

إلا بغيتي تتبع chats/contacts/messages بلا قاعدة بيانات ديالك، ربط الأحداث مع store ديالك أو استعمل الأحداث مباشرة (`chats.upsert`، `contacts.upsert`، `messages.upsert`). للإنتاج الطويل، خزن في قاعدة بيانات خاصة بيك وما تعتمدش غير على الذاكرة، حيت إعادة التشغيل كتمسحها.

<div dir="ltr">

```js
const chats = new Map()
sock.ev.on('chats.upsert', list => {
    for (const chat of list) chats.set(chat.id, chat)
})
sock.ev.on('chats.update', list => {
    for (const chat of list) chats.set(chat.id, { ...chats.get(chat.id), ...chat })
})
```

</div>

## أخطاء الاتصال وإعادة الاتصال (428 وغيرها)

<div dir="ltr">

```js
const { DisconnectReason } = require('mbaileys')

sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection !== 'close') return
    const code = lastDisconnect?.error?.output?.statusCode
    if (code === DisconnectReason.loggedOut) {
        // Session is dead: delete auth and pair again. Do not reconnect-loop.
        console.log('Logged out, pair again')
    } else if (code === 428) {
        // Temporary close (network/server): reconnect with the same auth,
        // with backoff, and only one reconnect attempt at a time.
        setTimeout(start, 3000)
    } else {
        setTimeout(start, 5000)
    }
})
```

</div>

| Code | المعنى | شنو تدير |
|---|---|---|
| 401 / loggedOut | الجلسة تسدات | مسح auth وعاود الربط |
| 408 | timeout | عاود الاتصال بـ backoff |
| 428 | انقطاع مؤقت | عاود الاتصال بنفس الجلسة، بلا ما تمسح auth |
| 440 | اتصال آخر بدلك | وقف النسخة الأخرى أو عاود الربط |
| 515 | restart required | عاود الاتصال مباشرة بنفس الجلسة |

قواعد مهمة: محاولة إعادة اتصال وحدة في نفس الوقت، backoff متزايد مع jitter، وما تمسحش auth إلا في loggedOut.

## الأمان والخصوصية

- مجلد auth فيه مفاتيح الجلسة: ما ترفعوش لـ Git، ما تشاركوش، وقيّد صلاحيات الملفات.
- ما تسجلش creds ولا مفاتيح التشفير ولا محتوى الرسائل في logs الإنتاج.
- روابط الميديا من عند المستخدم: المكتبة كترفض العناوين غير العامة (localhost/LAN) وcredentials والports غير القياسية افتراضياً؛ `allowNonPublicUrl: true` غير إلا كنت فاهم الخطر.
- الملفات المحلية كتقرا غير بـ `{ path: '...' }` الصريح أو `allowLocalFiles: true`؛ `{ url: '/path' }` و`file://` مرفوضين افتراضياً باش مدخل مستخدم ما يقراش ملفات السيرفر.
- الإرسال الجماعي العشوائي كيسبب حظر الرقم؛ احترم حدود WhatsApp وموافقة المستقبلين.
- هادي مكتبة غير رسمية؛ استعمالها يقدر يخالف شروط WhatsApp ويعرض الرقم للحظر.

## FAQ وحل المشاكل

**QR ما كيبانش؟** تأكد أنك كتسمع `connection.update` وكتطبع `qr`، وأن auth خاوي أو صالح. إلا كان loggedOut، مسح auth وعاود.

**Pairing code كيرفض؟** الرقم خاصو يكون بصيغة دولية بلا `+` وبلا مسافات، والكود كيطلب مرة وحدة بعد فتح الاتصال.

**428 كيتعاود؟** شوف الشبكة والـ proxy والـ egress؛ عاود الاتصال بـ backoff وما تخلقش sockets متوازية لنفس الجلسة.

**الرسالة ما وصلاتش للمجموعة؟** تأكد من JID ديال المجموعة (`@g.us`)، أنك عضو، وأن الاتصال `open` قبل الإرسال.

**الميديا من URL فشلات؟** تأكد أن الرابط https عام وكيوصل مباشرة للملف؛ روابط localhost/LAN مرفوضة افتراضياً للأمان.

**Node قديم كيرفض التثبيت؟** خاص Node `^20.19.0 || >=22.12.0` كما في `engines`.

**TypeScript؟** كاينة declarations مدمجة في `index.d.ts` للسطح الأساسي؛ باقي الصادرات `any` حالياً. استورد من `mbaileys` ماشي من deep imports.

## الدعم والمساهمة

- المشاكل والاقتراحات: [GitHub Issues](https://github.com/midsoune/mbaileys/issues)
- قبل فتح issue: جرّب آخر نسخة، واذكر نسخة Node، ونسخة mbaileys، ورسالة الخطأ بلا creds ولا أرقام خاصة.
- الترخيص: MIT، مع إشعار الأصل في `NOTICE`.

</div>

</div>

- `newsletterFetchPinnedMessages(jid)`, `newsletterQuizVoters(jid, serverId)`, `fetchContactPrivacyFeatures(jid,{queryId})`; privacy categories channelcreation/groupcreation/channelview/dependentaccountmessages/linked_profiles/statusview.

### MEX features: events, communities, channels, business, discovery

```js
await sock.sharableEventCreate({ name: 'Meetup', start_ts_sec: '1893456000' })
await sock.sharableEventList()
await sock.sharableEventRsvp(eventId, 'GOING') // GOING | MAYBE | NOT_GOING
await sock.sharableEventInviteLink(eventId)
await sock.communityFetchSubgroups(communityJid)
await sock.communityFetchSubgroupSuggestions(communityJid)
await sock.communityTransferOwnership(communityJid, newOwnerJid)
await sock.fetchUserFeatures([jid]) // USync features protocol
await sock.newsletterDomainPreviewability(['example.com'])
await sock.newsletterStarIncrement(channelJid, serverId)
await sock.newsletterLabelAiContent(channelJid, serverId)
await sock.newsletterLabelPaidPartnership(channelJid, serverId) // paid-partnership label, owner/admin
await sock.businessProfileShimlinks(bizJid)
await sock.businessPriceTiers(bizJid)
await sock.businessAddressAutocomplete('Casablanca')
await sock.businessCreateOrder({ /* raw checkout input */ })
await sock.contactDiscovery(['212600000000', 'username'])
await sock.fetchContactPrivacyFeatures(jid) // features: LAST ONLINE PROFILE ABOUT READRECEIPTS GROUPADD CALLADD STICKERS MESSAGES DEFENSE
```

All sharable-event helpers exist: create/get/update/delete/list, RSVP,
add/remove invitations, join/leave, invite-link get/rotate/invalidate/preview,
reconcile, place search and preset covers. Raw variables can be sent with
via `sock.mexFeaturesQuery(name, variables)`; IDs are in
`sock.MEX_FEATURE_IDS`.

### Protocol doctor, send queue, replay fixtures

```js
const { diagnoseProtocol, makeSendQueue, anonymizeReplayFixture } = require('mbaileys')

diagnoseProtocol({ creds, version, browser }) // shape-only health checks, no secret values
const queue = makeSendQueue({ concurrency: 2, retries: 2, retryDelayMs: 500 })
await queue.enqueue(() => sock.sendMessage(jid, { text: 'hi' }), { key: jid }) // per-chat order kept
anonymizeReplayFixture(stanza) // JIDs hashed, keys redacted, buffers -> { __bytes: n }
```
