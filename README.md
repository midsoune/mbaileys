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

```bash
npm install mbaileys
```

أو التثبيت من GitHub:

```bash
npm install github:midsoune/mbaileys
```

أو زيدها فـ `package.json` ديال المشروع ومن بعد `npm install`:

```json
{
  "dependencies": {
    "baileys": "github:midsoune/mbaileys"
  }
}
```

أصغر مثال اتصال:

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

```js
const { state, saveCreds } = await useMultiFileAuthState('auth')
const sock = makeWASocket({ auth: state })
```

**ضروري: حفظ الاعتماد عند كل تحديث**

```js
sock.ev.on('creds.update', saveCreds)
```

### الربط بـ QR

الـ QR كيجي فحدث `connection.update` فحقل `qr`. صوّرو من واتساب: **الأجهزة المرتبطة ← ربط جهاز**.

### الربط بكود (Pairing Code)

> ⚠️ كود الربط كيخدم غير بهوية **Chrome**. بهوية أندرويد الطلب كيترفض. اربط بـ Chrome أول مرة، ومن بعد بدّل الهوية عند إعادة الاتصال.

```js
const { Browsers } = require('baileys')
const sock = makeWASocket({ auth: state, browser: Browsers.ubuntu('Chrome') })
if (!sock.authState.creds.registered) {
  const code = await sock.requestPairingCode('212600000000', 'MIDSOUNE')
  console.log('Pairing code:', code)
}
```

### إعادة الاتصال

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

- **428**: انقطاع مؤقت (شبكة/خادم) — عاود الاتصال بنفس الجلسة.
- **401 loggedOut**: الجهاز تحيّد من الهاتف — مسح الجلسة واربط من جديد.
- ما تخدمش **نفس الجلسة فجوج بلايص** فنفس الوقت: غادي يطيحو بجوج.

### استرجاع كاش الريتراي بعد إعادة الاتصال

**نفس الـ object يتعاود فكل إعادة اتصال**

```js
const groupReconnectScope = {}
const sock = makeWASocket({
  auth: state,
  recentMessageCache: { groupReconnectScope }
})
```

---

## الأندرويد: العادي و Business

الهوية كتتحدد بـ `browser` وكتقرر شنو واتساب كيسمح ليك:

| شنو كتفتح | الكود | الهوية |
|:---:|:---:|:---:|
| الربط بكود، ردود MEX بـ JSON | `Browsers.ubuntu('Chrome')` | Chrome (افتراضي) |
| هوية أندرويد عادية، قنوات (Argo)، تفاعلات ستوري | `Browsers.android('13')` | WhatsApp العادي |
| هوية Business، كتالوج ومنتجات | `Browsers.android('14')` | WhatsApp Business (SMBA) |

&#x200F;**WhatsApp العادي**

```js
const sock = makeWASocket({ auth: state, browser: Browsers.android('13') })
```

&#x200F;**WhatsApp Business أي SMBA**

```js
const sockBiz = makeWASocket({ auth: state, browser: Browsers.android('14') })
```

- **الربط الأول** دائماً بـ Chrome (الكود)، من بعد بدّل لأندرويد عند إعادة الاتصال — الجلسة نفسها.
- فهوية أندرويد ردود MEX كتجي **Argo ثنائية**؛ المكتبة كتفكها داخلياً للقنوات (بيانات/مشتركين/اشتراكات).
- `Browsers.android('14')` كتعني **SMBA** أي WhatsApp Business، و`'13'` كتعني WhatsApp العادي.
- الكتالوج والمنتجات خاصهم حساب **Business** حقيقي؛ بحساب عادي الطلبات كترجع خاوية أو خطأ.

---

## إرسال جميع أنواع الرسائل

كلشي كيدوز من `sock.sendMessage(jid, content, options?)`. الـ jid: رقم `2126...@s.whatsapp.net`، مجموعة `...@g.us`، قناة `...@newsletter`، ستوري `status@broadcast`.

### نص ورد ومنشن

**نص**

```js
await sock.sendMessage(jid, {
    text: 'Hello'
})
```

**رد باقتباس**

```js
await sock.sendMessage(jid, {
    text: 'Reply'
}, { quoted: msg })
```

**نص بمنشن**

```js
await sock.sendMessage(jid, {
    text: 'Hello @212600000000',
    mentions: ['212600000000@s.whatsapp.net']
})
```

**منشن الكل فالمجموعة**

```js
await sock.sendMessage(groupJid, {
    text: 'Hello everyone',
    mentionAll: true
})
```

### ميديا

**صورة**

```js
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    caption: 'Caption'
})
```

**فيديو**

```js
await sock.sendMessage(jid, {
    video: fs.readFileSync('v.mp4'),
    caption: 'Video caption'
})
```

**GIF**

```js
await sock.sendMessage(jid, {
    video: { url: 'https://example.com/a.mp4' },
    gifPlayback: true
})
```

**صوت**

```js
await sock.sendMessage(jid, {
    audio: { url: 'https://example.com/a.mp3' },
    mimetype: 'audio/mpeg'
})
```

**رسالة صوتية**

```js
await sock.sendMessage(jid, {
    audio: buffer,
    ptt: true
})
```

**مستند**

```js
await sock.sendMessage(jid, {
    document: { url: 'https://example.com/f.pdf' },
    fileName: 'f.pdf',
    mimetype: 'application/pdf'
})
```

**ملصق**

```js
await sock.sendMessage(jid, {
    sticker: fs.readFileSync('s.webp')
})
```

**مشاهدة مرة وحدة**

```js
await sock.sendMessage(jid, {
    image: { url: 'https://example.com/a.jpg' },
    viewOnce: true
})
```

### موقع وجهة اتصال

**موقع**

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

**جهة اتصال**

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

### استطلاع

**استطلاع**

```js
await sock.sendMessage(jid, {
    poll: {
        name: 'Which do you prefer?',
        values: ['Option A', 'Option B'],
        selectableCount: 1
    }
})
```

**استطلاع بصور**

```js
await sock.sendMessage(jid, {
    photoPoll: {
        name: 'Choose one',
        values: [
            { name: 'Option A', image: { url } },
            { name: 'Option B', image: { url } }
        ]
    }
})
```

### تفاعل، تعديل، حذف، تحويل

**تفاعل**

```js
await sock.sendMessage(jid, {
    react: { text: '❤️', key: msg.key }
})
```

**تعديل رسالة**

```js
await sock.sendMessage(jid, {
    text: 'Edited text',
    edit: msg.key
})
```

**حذف عند الجميع**

```js
await sock.sendMessage(jid, {
    delete: msg.key
})
```

**تحويل رسالة**

```js
await sock.sendMessage(jid, {
    forward: msg
})
```

### تثبيت واحتفاظ واختفاء

المدد بالثواني: `86400` نهار، `604800` سيمانة، `2592000` شهر. `0` كيعني إيقاف الاختفاء.

**تثبيت رسالة**

```js
await sock.sendMessage(jid, {
    pin: { key: msg.key, type: 1, time: 86400 }
})
```

**احتفاظ برسالة فالمحادثة**

```js
await sock.sendMessage(jid, {
    keep: { key: msg.key, type: 1 }
})
```

**تفعيل اختفاء الرسائل فالمحادثة**

```js
await sock.sendMessage(jid, {
    disappearingMessagesInChat: 86400
})
```

**رسالة بمدة اختفاء**

```js
await sock.sendMessage(jid, {
    text: 'Secret'
}, { ephemeralExpiration: 86400 })
```

### حدث ودعوة مجموعة وألبوم

**حدث**

```js
await sock.sendMessage(jid, {
    event: {
        name: 'Meeting',
        description: 'Event description',
        startTime: Math.floor(Date.now() / 1000) + 86400
    }
})
```

**دعوة مجموعة**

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

**ألبوم صور وفيديوهات**

```js
await sock.sendMessage(jid, {
    album: [
        { image: { url } },
        { video: { url } }
    ]
})
```

### أزرار تفاعلية

**زر نسخ**

```js
await sock.sendMessage(jid, {
    copy: {
        code: 'ABC123',
        text: 'Your code: ABC123'
    }
})
```

**أزرار رابط واتصال ورد سريع**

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

**قائمة خيارات**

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

> الأزرار كتظهر **عمودية** فأندرويد؛ الأفقية ما مدعوماش من واتساب نفسه.

### جدولة

**رسالة مجدولة**

```js
await sock.sendMessage(jid, {
    text: 'Later'
}, { scheduleAt: Date.now() + 3600_000 })
```

---

## جلب جميع أنواع المعلومات

**واش الرقم عندو واتساب؟**

```js
const [res] = await sock.onWhatsApp('212600000000')
console.log(res?.exists, res?.jid)
```

**صورة البروفايل ('image' أو 'preview') والحالة (About)**

```js
const pic = await sock.profilePictureUrl(jid, 'image')
const about = await sock.fetchStatus(jid)
```

**مجموعاتي كاملة ببياناتها**

```js
const groups = await sock.groupFetchAllParticipating()
```

**بيانات مجموعة وحدة (الاسم، الوصف، المشاركين، المشرفين)**

```js
const meta = await sock.groupMetadata(groupJid)
```

**تاريخ رسائل محادثة**

```js
const history = await sock.fetchMessageHistory(50, msg.key, msg.messageTimestamp)
```

**قائمة المحظورين وإعدادات الخصوصية الحالية**

```js
const blocked = await sock.fetchBlocklist()
const privacy = await sock.fetchPrivacySettings()
```

**بروفايل وكتالوج Business**

```js
const biz = await sock.getBusinessProfile(jid)
const catalog = await sock.getCatalog({ jid })
```

**حضور (متصل/يكتب) — الاشتراك ثم حدث presence.update**

```js
await sock.presenceSubscribe(jid)
```

المحادثات وجهات الاتصال كيوصلو بالأحداث عند المزامنة: `chats.upsert`، `contacts.upsert`، `messaging-history.set` (انظر [الأحداث](#الأحداث-events)).

---

## الإعدادات وتغييرها

### الخصوصية

القيم: `all` الكل، `contacts` جهات الاتصال، `contact_blacklist` الكل إلا المستثنين، `none` حتى واحد.

**آخر ظهور**

```js
await sock.updateLastSeenPrivacy('contacts')
```

**صورة البروفايل**

```js
await sock.updateProfilePicturePrivacy('all')
```

**الستوري**

```js
await sock.updateStatusPrivacy('contacts')
```

**التيك الأزرق: 'all' أو 'none'**

```js
await sock.updateReadReceiptsPrivacy('all')
```

**شكون يزيدك للمجموعات**

```js
await sock.updateGroupsAddPrivacy('contacts')
```

**الظهور متصل: 'all' أو 'match_last_seen'**

```js
await sock.updateOnlinePrivacy('match_last_seen')
```

**شكون يتصل بيك**

```js
await sock.updateCallPrivacy('all')
```

**شكون يصيفط ليك رسائل**

```js
await sock.updateMessagesPrivacy('all')
```

### البروفايل

**الاسم**

```js
await sock.updateProfileName('New name')

// About
await sock.updateProfileStatus('My about text')
```

**صورة البروفايل**

```js
await sock.updateProfilePicture(
    sock.user.id,
    fs.readFileSync('me.jpg')
)
```

**حذف صورة البروفايل**

```js
await sock.removeProfilePicture(sock.user.id)
```

### الحظر والاختفاء الافتراضي

**حظر: 'block'، وفك الحظر: 'unblock'**

```js
await sock.updateBlockStatus(jid, 'block')
```

**اختفاء افتراضي، 0 = إيقاف**

```js
await sock.updateDefaultDisappearingMode(86400)
```

### المحادثة: كتم، أرشفة، تثبيت، قراءة

**كتم 8 ساعات، null = إلغاء**

```js
await sock.chatModify({
    mute: 8 * 60 * 60 * 1000
}, jid)
```

**أرشفة**

```js
await sock.chatModify({
    archive: true,
    lastMessages: [msg]
}, jid)
```

**تثبيت المحادثة**

```js
await sock.chatModify({ pin: true }, jid)
```

**تعليم كمقروءة**

```js
await sock.chatModify({
    markRead: true,
    lastMessages: [msg]
}, jid)
```

**تيك أزرق لرسائل محددة**

```js
await sock.readMessages([msg.key])
```

**«يكتب…» — القيم: available / composing / recording / paused**

```js
await sock.sendPresenceUpdate('composing', jid)
```

---

## القنوات (Newsletter)

**إنشاء ومتابعة**

```js
const channel = await sock.newsletterCreate('Channel name', 'Description')
await sock.newsletterFollow(channelJid)
await sock.newsletterUnfollow(channelJid)
```

**معلومات ومشتركين (Argo مفكوك فهوية أندرويد)**

```js
const info = await sock.newsletterMetadata('jid', channelJid)
const subs = await sock.newsletterSubscribers(channelJid)
const mine = await sock.newsletterFetchAllParticipating()
```

**منشور نصي فقناة**

```js
await sock.sendMessage(channelJid, {
    text: 'New post'
})
```

**تفاعل مع منشور قناة**

```js
await sock.newsletterReactMessage(channelJid, serverId, '🔥')
```

**إدارة**

```js
await sock.newsletterUpdateName(channelJid, 'New name')
await sock.newsletterUpdateDescription(channelJid, 'New description')
await sock.newsletterUpdatePicture(channelJid, fs.readFileSync('c.jpg'))
await sock.newsletterMute(channelJid)
await sock.newsletterDelete(channelJid)
```

---

## المجموعات

**إنشاء مجموعة**

```js
const group = await sock.groupCreate(
    'Group name',
    ['212600000000@s.whatsapp.net']
)
```

**إدارة المشاركين**

```js
// add / remove / promote / demote
await sock.groupParticipantsUpdate(groupJid, [jid], 'add')
```

**مغادرة المجموعة**

```js
await sock.groupLeave(groupJid)
```

**رابط الدعوة**

```js
const code = await sock.groupInviteCode(groupJid)
await sock.groupRevokeInvite(groupJid)
await sock.groupAcceptInvite(code)
```

**اسم المجموعة**

```js
await sock.groupUpdateSubject(groupJid, 'New name')
```

**وصف المجموعة**

```js
await sock.groupUpdateDescription(groupJid, 'New description')
```

**إعدادات المجموعة**

```js
// announcement / not_announcement
// locked / unlocked
await sock.groupSettingUpdate(groupJid, 'announcement')
```

**اختفاء الرسائل، 0 = إيقاف**

```js
await sock.groupToggleEphemeral(groupJid, 86400)
```

**موافقة المشرف على الانضمام**

```js
await sock.groupJoinApprovalMode(groupJid, 'on')
```

**طلبات الانضمام**

```js
const requests =
    await sock.groupRequestParticipantsList(groupJid)
```

**قبول طلب: 'approve'، رفض: 'reject'**

```js
await sock.groupRequestParticipantsUpdate(
    groupJid, [jid], 'approve'
)
```

---

## المكالمات

**رفض مكالمة واردة (من حدث call)**

```js
sock.ev.on('call', async ([call]) => {
  if (call.status === 'offer') await sock.rejectCall(call.id, call.from)
})
```

**رابط مكالمة صوتية أو 'video'**

```js
const link = await sock.createCallLink('audio')
```

> ⚠️ الصوت فالمكالمات الصادرة ما خدامش من هاد المكتبة بوحدها (خاص محرك VoIP خارجي). الرفض والروابط خدامين.

---

## الستوريات والحالة

**ستوري نص لجمهور محدد**

```js
await sock.sendMessage('status@broadcast', {
    text: 'Status text'
}, { statusJidList: [jid1, jid2] })
```

**ستوري صورة**

```js
await sock.sendMessage('status@broadcast', {
    image: { url },
    caption: 'Caption'
}, { statusJidList })
```

**تسجيل لائحة Close Friends 💜 (أرقام ولا JIDs، كيتنقاو بوحدهم)**

```js
await sock.setStatusPrivacy({
    name: 'Close friends',
    emoji: '💜',
    list: ['2126...', '2127...@s.whatsapp.net']
})

const closeFriends = await sock.getCloseFriends()
```

**ستوري Close Friends بلا statusJidList (اللائحة المسجلة ورقمك كيتزادو بوحدهم)**

```js
const status = await sock.sendMessage('status@broadcast', {
    text: 'Close friends only',
    closeFriends: true
})
```

**حذف ستوريك (الجمهور لي تصيفطات ليه كيتفكر بوحدو)**

```js
await sock.deleteStatus(status.key.id)
```

**تفاعل مع ستوري**

```js
await sock.sendMessage('status@broadcast', {
    react: { text: '🔥', key: statusMsg.key }
}, { statusJidList: [authorJid] })
```

---

## التسميات (Labels)

**إنشاء تسمية**

```js
await sock.addLabel(jid, {
    name: 'VIP customer',
    color: 1
})
```

**ربط تسمية بمحادثة**

```js
await sock.addChatLabel(jid, labelId)
```

**فك تسمية من محادثة**

```js
await sock.removeChatLabel(jid, labelId)
```

**تسمية رسالة**

```js
await sock.addMessageLabel(jid, msgId, labelId)
```

**فك تسمية من رسالة**

```js
await sock.removeMessageLabel(jid, msgId, labelId)
```

---

## الأحداث (Events)

كل حدث كيتصنّت بـ `sock.ev.on('...', handler)`:

**كايجيب حالة الاتصال: QR، فتح، إغلاق وسبب الانقطاع**

```js
sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {})
```

**كايجيب تحديثات الاعتماد، خاص تحفظها بـ saveCreds**

```js
sock.ev.on('creds.update', saveCreds)
```

**كايجيب رسائل واردة/صادرة جديدة، ومنها الستوريات (remoteJid هو status@broadcast)**

```js
sock.ev.on('messages.upsert', ({ messages, type }) => {})
```

**كايجيب تحديثات رسائل: تيكات، تعديل، حالة**

```js
sock.ev.on('messages.update', (updates) => {})
```

**كايجيب حذف رسائل عند الجميع**

```js
sock.ev.on('messages.delete', ({ keys }) => {})
```

**كايجيب تفاعلات على الرسائل**

```js
sock.ev.on('messages.reaction', (reactions) => {})
```

**كايجيب تحديث ميديا رسالة (رابط تحميل جديد)**

```js
sock.ev.on('messages.media-update', (updates) => {})
```

**كايجيب إيصالات ما تعرفاتش رسالتها**

```js
sock.ev.on('messages.unknown-receipt', (receipt) => {})
```

**كايجيب رسالة من محادثة وهمية/غير معروفة**

```js
sock.ev.on('messages.fake-chat', (msg) => {})
```

**كايجيب إيصالات قراءة/استلام من المشاركين**

```js
sock.ev.on('message-receipt.update', (receipts) => {})
```

**كايجيب تاريخ المزامنة الأول: محادثات، جهات اتصال، رسائل، ستوريات**

```js
sock.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest }) => {})
```

**كايجيب محادثات جديدة عند المزامنة**

```js
sock.ev.on('chats.upsert', (chats) => {})
```

**كايجيب تحديثات محادثات: كتم، أرشفة، تثبيت، غير مقروء**

```js
sock.ev.on('chats.update', (updates) => {})
```

**كايجيب حذف محادثات**

```js
sock.ev.on('chats.delete', (jids) => {})
```

**كايجيب جهات اتصال جديدة**

```js
sock.ev.on('contacts.upsert', (contacts) => {})
```

**كايجيب تحديثات جهات اتصال: الاسم، الصورة، الحالة**

```js
sock.ev.on('contacts.update', (updates) => {})
```

**كايجيب مجموعات جديدة**

```js
sock.ev.on('groups.upsert', (groups) => {})
```

**كايجيب تحديثات مجموعات: الاسم، الوصف، الإعدادات**

```js
sock.ev.on('groups.update', (updates) => {})
```

**كايجيب تغييرات مشاركي مجموعة: إضافة/حذف/ترقية/تنزيل/تغيير رقم**

```js
sock.ev.on('group-participants.update', ({ id, participants, action }) => {})
```

**كايجيب طلبات انضمام لمجموعة**

```js
sock.ev.on('group.join-request', (request) => {})
```

**كايجيب تحديث وسم عضو فمجموعة**

```js
sock.ev.on('group.member-tag.update', (update) => {})
```

**كايجيب حضور: متصل، يكتب، يسجل**

```js
sock.ev.on('presence.update', ({ id, presences }) => {})
```

**كايجيب مكالمات واردة وحالتها**

```js
sock.ev.on('call', (calls) => {})
```

**كايجيب إنشاء/تعديل/حذف تسمية**

```js
sock.ev.on('labels.edit', (label) => {})
```

**كايجيب ربط/فك تسمية بمحادثة أو رسالة**

```js
sock.ev.on('labels.association', (association) => {})
```

**كايجيب تفاعلات على منشورات قناة**

```js
sock.ev.on('newsletter.reaction', (reaction) => {})
```

**كايجيب عدد مشاهدات منشور قناة**

```js
sock.ev.on('newsletter.view', (view) => {})
```

**كايجيب تحديثات حية من قناة: منشورات جديدة**

```js
sock.ev.on('newsletter.live-update', (update) => {})
```

**كايجيب تغييرات مشتركي/مشرفي قناة**

```js
sock.ev.on('newsletter-participants.update', (update) => {})
```

**كايجيب تغييرات إعدادات قناة**

```js
sock.ev.on('newsletter-settings.update', (update) => {})
```

**كايجيب تحديثات قائمة الحظر**

```js
sock.ev.on('blocklist.update', ({ blocklist, type }) => {})
```

**كايجيب تحديثات إعدادات الحساب من app-state**

```js
sock.ev.on('settings.update', (settings) => {})
```

**كايجيب تحديثات مشاركة الموقع/الحدود**

```js
sock.ev.on('limit-sharing.update', (update) => {})
```

**كايجيب تقييد الحساب من واتساب**

```js
sock.ev.on('account.restricted', (info) => {})
```

**كايجيب تغيير مالك مجتمع**

```js
sock.ev.on('community-owner.update', (update) => {})
```

---
