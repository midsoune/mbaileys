const test=require('node:test');const assert=require('node:assert');const fs=require('node:fs');
test('sniffer privacy categories + pinned/quiz/privacy_features surface',()=>{
 const chats=fs.readFileSync(__dirname+'/../lib/Socket/chats.js','utf8');
 for(const k of ['channelcreation','groupcreation','channelview','dependentaccountmessages','linked_profiles','statusview','fetchContactPrivacyFeatures']) assert.ok(chats.includes(k),k);
 const nl=fs.readFileSync(__dirname+'/../lib/Socket/newsletter.js','utf8');
 for(const k of ['newsletterFetchPinnedMessages','fetch_pinned_messages','newsletterQuizVoters']) assert.ok(nl.includes(k),k);
 const srv=fs.readFileSync(process.env.HOME+'/workspace/hosting/incoming/App/src/server-api-chats.mjs','utf8');
 for(const k of ['channelcreation','on_standard','statusview']) assert.ok(srv.includes(k),k);
});
test('quiz voters + pinned use captured MEX shapes',()=>{
 const fs=require('fs'); const nl=fs.readFileSync('lib/Socket/newsletter.js','utf8');
 assert.ok(nl.includes('vote_hash')); assert.ok(nl.includes('limit: 10'));
 assert.ok(nl.includes('NEWSLETTER_CAPTURED_27456920720571478'));
});
