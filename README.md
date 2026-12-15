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

التثبيت من GitHub:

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
    if (connection === 'open') console.log('متصل ✅')
  })

  await sock.sendMessage('212600000000@s.whatsapp.net', { text: 'سلام!' })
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

```js
const { state, saveCreds } = await useMultiFileAuthState('auth') // مجلد الجلسة
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds) // ضروري: حفظ الاعتماد عند كل تحديث
```

### الربط بـ QR

الـ QR كيجي فحدث `connection.update` فحقل `qr`. صوّرو من واتساب: **الأجهزة المرتبطة ← ربط جهاز**.

### الربط بكود (Pairing Code)

> ⚠️ كود الربط كيخدم غير بهوية **Chrome**. بهوية أندرويد الطلب كيترفض. اربط بـ Chrome أول مرة، ومن بعد بدّل الهوية عند إعادة الاتصال.

```js
const { Browsers } = require('baileys')
const sock = makeWASocket({ auth: state, browser: Browsers.ubuntu('Chrome') })
if (!sock.authState.creds.registered) {
  const code = await sock.requestPairingCode('212600000000', 'MIDSOUNE') // الرقم بلا +، وكود ربط مخصص من 8 حروف
  console.log('كود الربط:', code)
}
```

### إعادة الاتصال

```js
const { DisconnectReason } = require('baileys')
sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'close') {
    const code = lastDisconnect?.error?.output?.statusCode
    if (code === DisconnectReason.loggedOut) {
      // 401: الجلسة ماتت، خاص ربط جديد — ما تعاودش بنفس الجلسة
    } else {
      start() // 428 وغيرها: إعادة اتصال عادية
    }
  }
})
```

- **428**: انقطاع مؤقت (شبكة/خادم) — عاود الاتصال بنفس الجلسة.
- **401 loggedOut**: الجهاز تحيّد من الهاتف — مسح الجلسة واربط من جديد.
- ما تخدمش **نفس الجلسة فجوج بلايص** فنفس الوقت: غادي يطيحو بجوج.

### استرجاع كاش الريتراي بعد إعادة الاتصال

```js
const groupReconnectScope = {} // نفس الـ object يتعاود فكل إعادة اتصال
const sock = makeWASocket({
  auth: state,
  recentMessageCache: { groupReconnectScope }
})
```

---

## الأندرويد: العادي و Business

الهوية كتتحدد بـ `browser` وكتقرر شنو واتساب كيسمح ليك:

| الهوية | الكود | شنو كتفتح |
|---|---|---|
| Chrome (افتراضي) | `Browsers.ubuntu('Chrome')` | الربط بكود، ردود MEX بـ JSON |
| WhatsApp العادي | `Browsers.android('13')` | هوية أندرويد عادية، قنوات (Argo)، تفاعلات ستوري |
| WhatsApp Business (SMBA) | `Browsers.android('14')` | هوية Business، كتالوج ومنتجات |

```js
// WhatsApp العادي
const sock = makeWASocket({ auth: state, browser: Browsers.android('13') })
// WhatsApp Business أي SMBA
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

```js
await sock.sendMessage(jid, { text: 'سلام 👋' })
// اقتباس
await sock.sendMessage(jid, { text: 'رد' }, { quoted: msg })
await sock.sendMessage(jid, { text: 'سلام @212600000000', mentions: ['212600000000@s.whatsapp.net'] })
// منشن الكل
await sock.sendMessage(groupJid, { text: 'سلام للجميع', mentionAll: true })
```

### ميديا

```js
// …/a.jpg' }, caption: 'وصف' })
await sock.sendMessage(jid, { image: { url: 'https:
await sock.sendMessage(jid, { video: fs.readFileSync('v.mp4'), caption: 'فيديو' })
await sock.sendMessage(jid, { audio: { url: 'a.mp3' }, mimetype: 'audio/mpeg' })
// رسالة صوتية
await sock.sendMessage(jid, { audio: buffer, ptt: true })
await sock.sendMessage(jid, { document: { url: 'f.pdf' }, fileName: 'f.pdf', mimetype: 'application/pdf' })
await sock.sendMessage(jid, { sticker: fs.readFileSync('s.webp') })
// مشاهدة مرة وحدة
await sock.sendMessage(jid, { image: { url }, viewOnce: true })
await sock.sendMessage(jid, { video: { url }, gifPlayback: true })           // GIF
```

### موقع وجهة اتصال

```js
await sock.sendMessage(jid, { location: { degreesLatitude: 33.57, degreesLongitude: -7.59, name: 'الدار البيضاء', address: 'المغرب' } })
await sock.sendMessage(jid, { contacts: { displayName: 'فلان', contacts: [{ vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:فلان\nTEL;type=CELL:+212600000000\nEND:VCARD' }] } })
```

### استطلاع

```js
await sock.sendMessage(jid, { poll: { name: 'شنو تفضل؟', values: ['أ', 'ب'], selectableCount: 1 } })
await sock.sendMessage(jid, { photoPoll: { name: 'اختار', values: [{ name: 'أ', image: { url } }, { name: 'ب', image: { url } }] } })
```

### تفاعل، تعديل، حذف، تحويل

```js
await sock.sendMessage(jid, { react: { text: '❤️', key: msg.key } })
await sock.sendMessage(jid, { text: 'نص مصحح', edit: msg.key })
// حذف عند الجميع
await sock.sendMessage(jid, { delete: msg.key })
await sock.sendMessage(jid, { forward: msg })
```

### تثبيت واحتفاظ واختفاء

```js
await sock.sendMessage(jid, { pin: { key: msg.key, type: 1, time: 86400 } })  // 86400/604800/2592000
// احتفاظ فالمحادثة
await sock.sendMessage(jid, { keep: { key: msg.key, type: 1 } })
// 0 = إيقاف
await sock.sendMessage(jid, { disappearingMessagesInChat: 86400 })
await sock.sendMessage(jid, { text: 'سرّي' }, { ephemeralExpiration: 86400 })
```

### حدث ودعوة مجموعة وألبوم

```js
await sock.sendMessage(jid, { event: { name: 'اجتماع', description: '…', startTime: Math.floor(Date.now()/1000) + 86400 } })
await sock.sendMessage(jid, { groupInvite: { jid: groupJid, code: inviteCode, expiration: 0, name: 'المجموعة', caption: 'انضم' } })
await sock.sendMessage(jid, { album: [{ image: { url } }, { video: { url } }] })
```

### أزرار تفاعلية

```js
// نسخ
await sock.sendMessage(jid, { copy: { code: 'ABC123', text: 'كودك: ABC123' } })
// رابط / اتصال / رد سريع
await sock.sendMessage(jid, {
  text: 'اختار:',
  interactiveButtons: [
    { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'الموقع', url: 'https://example.com' }) },
    { name: 'cta_call', buttonParamsJson: JSON.stringify({ display_text: 'اتصل', phone_number: '+212600000000' }) },
    { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'نعم', id: 'yes' }) }
  ]
})
// قائمة
await sock.sendMessage(jid, { list: { title: 'القائمة', buttonText: 'افتح', sections: [{ title: 'قسم', rows: [{ title: 'خيار 1', rowId: '1' }] }] } })
```

> الأزرار كتظهر **عمودية** فأندرويد؛ الأفقية ما مدعوماش من واتساب نفسه.

### جدولة

```js
await sock.sendMessage(jid, { text: 'من بعد' }, { scheduleAt: Date.now() + 3600_000 })
```

---

## جلب جميع أنواع المعلومات

```js
// واش الرقم عندو واتساب؟
const [res] = await sock.onWhatsApp('212600000000')
console.log(res?.exists, res?.jid)

// صورة البروفايل والحالة (About)
const pic = await sock.profilePictureUrl(jid, 'image') // أو 'preview'
const about = await sock.fetchStatus(jid)

// مجموعاتي كاملة ببياناتها
const groups = await sock.groupFetchAllParticipating()

// بيانات مجموعة وحدة (الاسم، الوصف، المشاركين، المشرفين)
const meta = await sock.groupMetadata(groupJid)

// تاريخ رسائل محادثة
const history = await sock.fetchMessageHistory(50, msg.key, msg.messageTimestamp)

// قائمة المحظورين وإعدادات الخصوصية الحالية
const blocked = await sock.fetchBlocklist()
const privacy = await sock.fetchPrivacySettings()

// بروفايل وكتالوج Business
const biz = await sock.getBusinessProfile(jid)
const catalog = await sock.getCatalog({ jid })

// حضور (متصل/يكتب) — الاشتراك ثم حدث presence.update
await sock.presenceSubscribe(jid)
```

المحادثات وجهات الاتصال كيوصلو بالأحداث عند المزامنة: `chats.upsert`، `contacts.upsert`، `messaging-history.set` (انظر [الأحداث](#الأحداث-events)).

---

## الإعدادات وتغييرها

### الخصوصية

```js
await sock.updateLastSeenPrivacy('contacts')       // all | contacts | contact_blacklist | none
await sock.updateProfilePicturePrivacy('all')
await sock.updateStatusPrivacy('contacts')
await sock.updateReadReceiptsPrivacy('all')        // all | none (التيك الأزرق)
await sock.updateGroupsAddPrivacy('contacts')      // شكون يزيدك للمجموعات
await sock.updateOnlinePrivacy('match_last_seen')  // all | match_last_seen
await sock.updateCallPrivacy('all')                // شكون يتصل بيك
await sock.updateMessagesPrivacy('all')
```

### البروفايل

```js
await sock.updateProfileName('الاسم الجديد')
await sock.updateProfileStatus('الحالة ديالي')     // About عبر MEX
await sock.updateProfilePicture(sock.user.id, fs.readFileSync('me.jpg'))
await sock.removeProfilePicture(sock.user.id)
```

### الحظر والاختفاء الافتراضي

```js
await sock.updateBlockStatus(jid, 'block')         // أو 'unblock'
await sock.updateDefaultDisappearingMode(86400)    // 0 = إيقاف
```

### المحادثة: كتم، أرشفة، تثبيت، قراءة

```js
await sock.chatModify({ mute: 8 * 60 * 60 * 1000 }, jid)  // كتم 8 ساعات (null = إلغاء)
await sock.chatModify({ archive: true, lastMessages: [msg] }, jid)
await sock.chatModify({ pin: true }, jid)
await sock.chatModify({ markRead: true, lastMessages: [msg] }, jid)
await sock.readMessages([msg.key])                        // تيك أزرق لرسائل محددة
await sock.sendPresenceUpdate('composing', jid)           // «يكتب…» (available/recording/paused)
```

---

## القنوات (Newsletter)

```js
// إنشاء ومتابعة
const channel = await sock.newsletterCreate('اسم القناة', 'الوصف')
await sock.newsletterFollow(channelJid)
await sock.newsletterUnfollow(channelJid)

// معلومات ومشتركين (Argo مفكوك فهوية أندرويد)
const info = await sock.newsletterMetadata('jid', channelJid)
const subs = await sock.newsletterSubscribers(channelJid)
const mine = await sock.newsletterFetchAllParticipating()

// إرسال وتفاعل
await sock.sendMessage(channelJid, { text: 'منشور جديد' })
await sock.newsletterReactMessage(channelJid, serverId, '🔥')

// إدارة
await sock.newsletterUpdateName(channelJid, 'اسم جديد')
await sock.newsletterUpdateDescription(channelJid, 'وصف جديد')
await sock.newsletterUpdatePicture(channelJid, fs.readFileSync('c.jpg'))
await sock.newsletterMute(channelJid)
await sock.newsletterDelete(channelJid)
```

---

## المجموعات

```js
// إنشاء وإدارة المشاركين
const group = await sock.groupCreate('اسم المجموعة', ['212600000000@s.whatsapp.net'])
await sock.groupParticipantsUpdate(groupJid, [jid], 'add')     // add | remove | promote | demote
await sock.groupLeave(groupJid)

// رابط الدعوة
const code = await sock.groupInviteCode(groupJid)
await sock.groupRevokeInvite(groupJid)
await sock.groupAcceptInvite(code)

// إعدادات
await sock.groupUpdateSubject(groupJid, 'اسم جديد')
await sock.groupUpdateDescription(groupJid, 'وصف جديد')
await sock.groupSettingUpdate(groupJid, 'announcement')        // announcement | not_announcement | locked | unlocked
await sock.groupToggleEphemeral(groupJid, 86400)               // اختفاء الرسائل (0 = إيقاف)
await sock.groupJoinApprovalMode(groupJid, 'on')               // موافقة المشرف على الانضمام

// طلبات الانضمام
const requests = await sock.groupRequestParticipantsList(groupJid)
await sock.groupRequestParticipantsUpdate(groupJid, [jid], 'approve') // approve | reject
```

---

## المكالمات

```js
// رفض مكالمة واردة (من حدث call)
sock.ev.on('call', async ([call]) => {
  if (call.status === 'offer') await sock.rejectCall(call.id, call.from)
})

// رابط مكالمة
const link = await sock.createCallLink('audio') // أو 'video'
```

> ⚠️ الصوت فالمكالمات الصادرة ما خدامش من هاد المكتبة بوحدها (خاص محرك VoIP خارجي). الرفض والروابط خدامين.

---

## الستوريات والحالة

```js
// نشر ستوري نص/صورة لجمهور محدد
await sock.sendMessage('status@broadcast', { text: 'ستوري' }, { statusJidList: [jid1, jid2] })
await sock.sendMessage('status@broadcast', { image: { url }, caption: '…' }, { statusJidList })

// تفاعل مع ستوري
await sock.sendMessage('status@broadcast', { react: { text: '🔥', key: statusMsg.key } }, { statusJidList: [authorJid] })
```

---

## التسميات (Labels)

```js
await sock.addLabel(jid, { name: 'زبون مهم', color: 1 }) // إنشاء تسمية
await sock.addChatLabel(jid, labelId)                    // ربطها بمحادثة
await sock.removeChatLabel(jid, labelId)
await sock.addMessageLabel(jid, msgId, labelId)          // تسمية رسالة
await sock.removeMessageLabel(jid, msgId, labelId)
```

---

## الأحداث (Events)

كل حدث كيتصنّت بـ `sock.ev.on('...', handler)`:

```js
// كايجيب حالة الاتصال: QR، فتح، إغلاق وسبب الانقطاع
sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {})
// كايجيب تحديثات الاعتماد، خاص تحفظها بـ saveCreds
sock.ev.on('creds.update', saveCreds)
// كايجيب رسائل واردة/صادرة جديدة، ومنها الستوريات (remoteJid هو status@broadcast)
sock.ev.on('messages.upsert', ({ messages, type }) => {})
// كايجيب تحديثات رسائل: تيكات، تعديل، حالة
sock.ev.on('messages.update', (updates) => {})
// كايجيب حذف رسائل عند الجميع
sock.ev.on('messages.delete', ({ keys }) => {})
// كايجيب تفاعلات على الرسائل
sock.ev.on('messages.reaction', (reactions) => {})
// كايجيب تحديث ميديا رسالة (رابط تحميل جديد)
sock.ev.on('messages.media-update', (updates) => {})
// كايجيب إيصالات ما تعرفاتش رسالتها
sock.ev.on('messages.unknown-receipt', (receipt) => {})
// كايجيب رسالة من محادثة وهمية/غير معروفة
sock.ev.on('messages.fake-chat', (msg) => {})
// كايجيب إيصالات قراءة/استلام من المشاركين
sock.ev.on('message-receipt.update', (receipts) => {})
// كايجيب تاريخ المزامنة الأول: محادثات، جهات اتصال، رسائل، ستوريات
sock.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest }) => {})
// كايجيب محادثات جديدة عند المزامنة
sock.ev.on('chats.upsert', (chats) => {})
// كايجيب تحديثات محادثات: كتم، أرشفة، تثبيت، غير مقروء
sock.ev.on('chats.update', (updates) => {})
// كايجيب حذف محادثات
sock.ev.on('chats.delete', (jids) => {})
// كايجيب جهات اتصال جديدة
sock.ev.on('contacts.upsert', (contacts) => {})
// كايجيب تحديثات جهات اتصال: الاسم، الصورة، الحالة
sock.ev.on('contacts.update', (updates) => {})
// كايجيب مجموعات جديدة
sock.ev.on('groups.upsert', (groups) => {})
// كايجيب تحديثات مجموعات: الاسم، الوصف، الإعدادات
sock.ev.on('groups.update', (updates) => {})
// كايجيب تغييرات مشاركي مجموعة: إضافة/حذف/ترقية/تنزيل/تغيير رقم
sock.ev.on('group-participants.update', ({ id, participants, action }) => {})
// كايجيب طلبات انضمام لمجموعة
sock.ev.on('group.join-request', (request) => {})
// كايجيب تحديث وسم عضو فمجموعة
sock.ev.on('group.member-tag.update', (update) => {})
// كايجيب حضور: متصل، يكتب، يسجل
sock.ev.on('presence.update', ({ id, presences }) => {})
// كايجيب مكالمات واردة وحالتها
sock.ev.on('call', (calls) => {})
// كايجيب إنشاء/تعديل/حذف تسمية
sock.ev.on('labels.edit', (label) => {})
// كايجيب ربط/فك تسمية بمحادثة أو رسالة
sock.ev.on('labels.association', (association) => {})
// كايجيب تفاعلات على منشورات قناة
sock.ev.on('newsletter.reaction', (reaction) => {})
// كايجيب عدد مشاهدات منشور قناة
sock.ev.on('newsletter.view', (view) => {})
// كايجيب تحديثات حية من قناة: منشورات جديدة
sock.ev.on('newsletter.live-update', (update) => {})
// كايجيب تغييرات مشتركي/مشرفي قناة
sock.ev.on('newsletter-participants.update', (update) => {})
// كايجيب تغييرات إعدادات قناة
sock.ev.on('newsletter-settings.update', (update) => {})
// كايجيب تحديثات قائمة الحظر
sock.ev.on('blocklist.update', ({ blocklist, type }) => {})
// كايجيب تحديثات إعدادات الحساب من app-state
sock.ev.on('settings.update', (settings) => {})
// كايجيب تحديثات مشاركة الموقع/الحدود
sock.ev.on('limit-sharing.update', (update) => {})
// كايجيب تقييد الحساب من واتساب
sock.ev.on('account.restricted', (info) => {})
// كايجيب تغيير مالك مجتمع
sock.ev.on('community-owner.update', (update) => {})
```

---
