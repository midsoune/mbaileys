<div dir="rtl">

<div align="center">

# Mbaileys

مكتبة WhatsApp API بـ Node.js — فورك مطوّر من [Baileys](https://github.com/WhiskeySockets/Baileys) بهوية أندرويد، أزرار تفاعلية، قنوات كاملة، وإصلاحات إنتاج مجرّبة حياً.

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

---

## تقديم سريع

التثبيت من npm:

<div dir="ltr">

```bash
npm install mbaileys
```

</div>

كيخدم بـ Node.js 20+، وكيتعرف على Bun (>=1.0): `useSqliteAuthState` كيستعمل `bun:sqlite` تلقائياً تحت Bun بلا حتى dependency زايدة.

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
    "baileys": "github:midsoune/mbaileys"
  }
}
```

</div>

أصغر مثال اتصال:

<div dir="ltr">

```js
const { default: makeWASocket, useMultiFileAuthState } = require('baileys')

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth')
  const sock = makeWASocket({ auth: state })

  sock.ev.on('creds.update', saveCreds)
  sock.ev.on('connection.update', ({ connection, qr }) => {
    if (qr) console.log('QR:', qr)
    if (connection === 'open') console.log('Connected')
  })

  await sock.sendMessage('212600000000@s.whatsapp.net', {
    text: 'Hello!'
  })
}
start()
```

</div>

---

## شناهي Mbaileys

فورك من Baileys الأصلي، كيبقى متوافق مع API ديالو وكيزيد فوقو:

- **هوية أندرويد**: العادي (`Browsers.android('13')`) و Business أي SMBA (`Browsers.android('14')`)، وقنوات بـ MEX/Argo.
- **أزرار تفاعلية**: نسخ، رابط، اتصال، رد سريع، قوائم — بصيغة bare-biz بلا شارة معلومات.
- **كاش إعادة الإرسال**: رسائل المجموعات كتبقى لطلبات أجهزة أخرى وكتسترجع بعد إعادة الاتصال (خاص scope).
- **فك Argo/MEX**: ردود القنوات الثنائية فهوية أندرويد (بيانات، مشتركين، اشتراكات).
- **إصلاحات أبستريم مهمة** مدمجة ومجرّبة: placeholder resend، إيصالات المرسل، تفاعلات الستوري والقنوات، تثبيت app-state، About بـ MEX، username من stanza.
- **أنواع إضافية**: ألبوم، حدث Event، استطلاع بصور، ملصق صوتي، جدولة إرسال.
- **أمان**: إصلاح GHSA ديال تسميم LID→PN عبر مكالمات مزيفة.

> كل مثال فهاد الملف مؤكد من كود المكتبة.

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

**الجلسة فـ SQLite (بديل المجلد، كيخدم فـ Termux بلا بناء)**

<div dir="ltr">

```js
const { useSqliteAuthState } = require('baileys')

const { state, saveCreds } = useSqliteAuthState('auth.db')
const sock = makeWASocket({ auth: state })
```

</div>

**ضروري: حفظ الاعتماد عند كل تحديث**

<div dir="ltr">

```js
sock.ev.on('creds.update', saveCreds)
```

</div>

### الربط بـ QR

الـ QR كيجي فحدث `connection.update` فحقل `qr`. صوّرو من واتساب: **الأجهزة المرتبطة ← ربط جهاز**.

### الربط بكود (Pairing Code)

> ⚠️ كود الربط كيخدم غير بهوية **Chrome**. بهوية أندرويد الطلب كيترفض. اربط بـ Chrome أول مرة، ومن بعد بدّل الهوية عند إعادة الاتصال.

<div dir="ltr">

```js
const { Browsers } = require('baileys')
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
const { DisconnectReason } = require('baileys')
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
const { default: makeWASocket, useMultiFileAuthState, withRestartRetry } = require('baileys')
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
const sock = makeWASocket({ auth: state, browser: 'android' })
```

</div>

&#x200F;**WhatsApp Business أي SMBA**

<div dir="ltr">

```js
const sockBiz = makeWASocket({ auth: state, browser: 'android' })
```

</div>

- **الربط الأول** دائماً بـ Chrome (الكود)، من بعد بدّل لأندرويد عند إعادة الاتصال — الجلسة نفسها.
- فهوية أندرويد ردود MEX كتجي **Argo ثنائية**؛ المكتبة كتفكها داخلياً للقنوات (بيانات/مشتركين/اشتراكات).
- `browser: 'android'` كيتبع `creds.platform`: ‏`smba` كيتصل **Business**، و`android` كيتصل بالعادي. الربط الأول ديما Chrome تلقائياً.
- الكتالوج والمنتجات خاصهم حساب **Business** حقيقي؛ بحساب عادي الطلبات كترجع خاوية أو خطأ.

---

## إرسال جميع أنواع الرسائل

كلشي كيدوز من `sock.sendMessage(jid, content, options?)`. الـ jid: رقم `2126...@s.whatsapp.net`، مجموعة `...@g.us`، قناة `...@newsletter`، ستوري `status@broadcast`.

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

**صورة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    caption: 'Caption'
})

// Annotation on the image/video, not necessarily a channel: without
// polygonVertices it covers the full frame; pass [{ x, y }, ...] for a region
// Live-tested: location, newsletter and add annotations work in chat;
// url annotation did not render/tap in chat or status in our tests
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    caption: 'Caption',
    annotation: { url: 'https://example.com/product-1', title: 'Open' }
})
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    annotation: { location: { latitude: 33.5731, longitude: -7.5898, name: 'Casablanca' } }
})
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    annotation: {
        newsletterJid: '120363000000000000@newsletter',
        serverMessageId: 123,
        newsletterName: 'Channel name'
    }
})
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    annotation: { accessibilityText: 'A test image' }
})
```

</div>

**فيديو**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    video: fs.readFileSync('v.mp4'),
    caption: 'Video caption'
})
```

</div>

**GIF**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    video: { url: 'https://example.com/a.mp4' },
    gifPlayback: true
})
```

</div>

**صوت**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    audio: { url: 'https://example.com/a.mp3' },
    mimetype: 'audio/mpeg'
})
```

</div>

**رسالة صوتية**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    audio: buffer,
    ptt: true
})
```

</div>

**مستند**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    document: { url: 'https://example.com/f.pdf' },
    fileName: 'f.pdf',
    mimetype: 'application/pdf'
})
```

</div>

**ملصق**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    sticker: fs.readFileSync('s.webp')
})
```

</div>

**مشاهدة مرة وحدة**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    viewOnce: true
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

**استطلاع بصور**

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    photoPoll: {
        name: 'Choose one',
        values: [
            { name: 'Option A', image: { url: 'https://example.com/a.jpg' } },
            { name: 'Option B', image: { url: 'https://example.com/b.jpg' } }
        ],
        selectableCount: 1
    }
})
```

</div>

**التصويت على استطلاع**

خاص `getMessage` يكون مضبوط فالاتصال باش يجيب رسالة الاستطلاع الأصلية، ولا مرّرها بنفسك فـ`pollMessage`. التصويت الخاوي `votes: []` كيحيد صوتك.

<div dir="ltr">

```js
await sock.sendMessage(jid, {
    pollUpdate: {
        pollCreationMessageKey: pollMsg.key,
        votes: ['Option A']
    }
})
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
        { video: { url } }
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
const pic = await sock.profilePictureUrl(jid, 'image')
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
    images: [{ url: 'https://example.com/image.jpg' }],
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
await sock.addOrEditQuickReply({ shortcut: 'hello', message: 'Hi!', timestamp: '1' })
await sock.removeQuickReply('1')
```

</div>

**كتالوج ديال حساب آخر / تفاصيل طلب: خاص توكن GraphQL ديال الكتالوج فالإعدادات (الكتالوج ديالك كيخدم بتوكن حساب الإعلانات بوحدو)**

<div dir="ltr">

```js
const sock = makeWASocket({ catalogGraphQLAccessToken: '...' })
```

</div>

**حضور (متصل/يكتب) — الاشتراك ثم حدث presence.update**

<div dir="ltr">

```js
await sock.presenceSubscribe(jid)
```

</div>

المحادثات وجهات الاتصال كيوصلو بالأحداث عند المزامنة: `chats.upsert`، `contacts.upsert`، `messaging-history.set` (انظر [الأحداث](#الأحداث-events)).

---

## الإعدادات وتغييرها

### الخصوصية

القيم: `all` الكل، `contacts` جهات الاتصال، `contact_blacklist` الكل إلا المستثنين، `none` حتى واحد.

**آخر ظهور**

<div dir="ltr">

```js
await sock.updateLastSeenPrivacy('contacts')
```

</div>

**أي إعداد خصوصية بدالة وحدة**

<div dir="ltr">

```js
await sock.updatePrivacySetting('lastSeen', 'contacts')
// names: messages, call, lastSeen, online, profilePicture, status, readReceipts, groupsAdd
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
await sock.updateProfilePicturePrivacy('all')
```

</div>

**الستوري**

<div dir="ltr">

```js
await sock.updateStatusPrivacy('contacts')
```

</div>

**التيك الأزرق: 'all' أو 'none'**

<div dir="ltr">

```js
await sock.updateReadReceiptsPrivacy('all')
```

</div>

**شكون يزيدك للمجموعات**

<div dir="ltr">

```js
await sock.updateGroupsAddPrivacy('contacts')
```

</div>

**الظهور متصل: 'all' أو 'match_last_seen'**

<div dir="ltr">

```js
await sock.updateOnlinePrivacy('match_last_seen')
```

</div>

**شكون يتصل بيك**

<div dir="ltr">

```js
await sock.updateCallPrivacy('all')
```

</div>

**شكون يصيفط ليك رسائل**

<div dir="ltr">

```js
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

await sock.removeCoverPhoto(fbid)
```

</div>

### الحظر والاختفاء الافتراضي

**حظر: 'block'، وفك الحظر: 'unblock'**

<div dir="ltr">

```js
await sock.updateBlockStatus(jid, 'block')
```

</div>

**اختفاء افتراضي، 0 = إيقاف**

<div dir="ltr">

```js
await sock.updateDefaultDisappearingMode(86400)
```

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

</div>

**«يكتب…» — القيم: available / composing / recording / paused**

<div dir="ltr">

```js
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
const info = await sock.newsletterMetadata('jid', channelJid)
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
```

</div>

**إدارة المشاركين**

<div dir="ltr">

```js
// add / remove / promote / demote
await sock.groupParticipantsUpdate(groupJid, [jid], 'add')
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
// announcement / not_announcement
// locked / unlocked
await sock.groupSettingUpdate(groupJid, 'announcement')
```

</div>

**اختفاء الرسائل، 0 = إيقاف**

<div dir="ltr">

```js
await sock.groupToggleEphemeral(groupJid, 86400)
```

</div>

**موافقة المشرف على الانضمام**

<div dir="ltr">

```js
await sock.groupJoinApprovalMode(groupJid, 'on')
```

</div>

**طلبات الانضمام**

<div dir="ltr">

```js
const requests =
    await sock.groupRequestParticipantsList(groupJid)
```

</div>

**قبول طلب: 'approve'، رفض: 'reject'**

<div dir="ltr">

```js
await sock.groupRequestParticipantsUpdate(
    groupJid, [jid], 'approve'
)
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
const link = await sock.createCallLink('audio')
```

</div>

> ⚠️ الصوت فالمكالمات الصادرة ما خدامش من هاد المكتبة بوحدها (خاص محرك VoIP خارجي). الرفض والروابط خدامين.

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
```

</div>

**ستوري بموسيقى (الصوت خاصو يتخلط فتراك الفيديو؛ الستيكر غير تعريف بالأغنية، وتقدر تدير صورة ألبوم من عندك)**

<div dir="ltr">

```js
await sock.sendMessage('status@broadcast', {
    video: fs.readFileSync('status-with-audio.mp4'),
    statusMusic: {
        songId: '27528021283461513',
        musicContentMediaId: '1890829848757869',
        title: 'ROUTINE',
        author: 'Stormy, MC PH',
        artwork: fs.readFileSync('album.jpg'), // or { url }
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
const { getMenuOptions, selectMenuOption } = require('mbaileys')

sock.ev.on('messages.upsert', async ({ messages }) => {
    const menu = messages[0]
    const options = getMenuOptions(menu) // [{ kind, id, label, description? }]
    if (!options.length) return
    const chosen = options.find(option => option.id === 'support') || options[0]
    await selectMenuOption(sock, menu, chosen.id) // real selection, quoted in the original chat
})
```

</div>

Supported: classic list rows (`listReply`), plain/template quick replies (`buttonReply`), and native-flow `quick_reply` / `single_select` rows. CTA URL/call/copy, catalog, payment and Galaxy/flow form buttons are not selections and are omitted; complete those through their own flow. Verify the business reply from the next incoming `messages.upsert` in the same chat; sending the label as plain text is not equivalent.

---

</div>
