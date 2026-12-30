import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { chromium, devices } from '@playwright/test';
import sharp from 'sharp';
import service from '../server/team-chat.cjs';
import { createRequire } from 'node:module';
const { createHandler, digest } = service;
const require = createRequire(import.meta.url);
const webpush = require('web-push');
const cfg = require('../vercel.json');
let storage, server, base, dir;
const vapid = webpush.generateVAPIDKeys();
const delivered = [];
let invite = randomBytes(32).toString('base64url');
const screenshotDir = process.env.CHAT_SCREENSHOTS;
const active = () => `${base}/team-chat/`;
const link = () => `${active()}#invite=${invite}`;
const roomHeaders = cfg.headers.find(h=>h.source === '/team-chat/(.*)').headers;

before(async () => {
  dir = await mkdtemp(join(tmpdir(),'bmc-room-'));
  storage = new PGlite(); await storage.waitReady;
  await storage.exec(`create role anon; create role authenticated; create role local_chat_login login;
    create table public.booking_test (student_contact text);
    insert into public.booking_test values ('synthetic data only');`);
  await storage.exec(await readFile('supabase/migrations/20261226020000_team_chat.sql','utf8'));
  await storage.query(`insert into bmc_team_chat.room(id,invite_digest) values (1,$1)`,[digest(invite)]);
  await storage.exec(await readFile('supabase/migrations/20261228020000_team_chat_groups.sql','utf8'));
  await storage.exec(await readFile('supabase/migrations/20261228030000_team_chat_media.sql','utf8'));
  await storage.exec(await readFile('supabase/migrations/20261228040000_team_chat_pins.sql','utf8'));
  await storage.exec(await readFile('supabase/migrations/20261228050000_team_chat_extras.sql','utf8'));
  await storage.exec(await readFile('supabase/migrations/20261228060000_team_chat_storage_budget.sql','utf8'));
  await storage.exec(await readFile('supabase/migrations/20261230010000_team_chat_invite_control.sql','utf8'));
  await storage.exec(await readFile('supabase/migrations/20261230020000_team_chat_push.sql','utf8'));
  await storage.exec(`grant bmc_chat_runtime to local_chat_login`);
  const db = {
    query: (sql,args) => storage.transaction(async tx => { await tx.exec('set local role local_chat_login'); return tx.query(sql,args); }),
    transaction: f => storage.transaction(async tx => { await tx.exec('set local role local_chat_login'); return f((sql,args) => tx.query(sql,args)); })
  };
  const handler = createHandler(db,{pepper:randomBytes(32).toString('base64url'),fileBudget:1024*1024,ipFor:req => req.headers['x-test-source'] || 'local-browser',
    vapid, deliver:async (subscription,payload) => { delivered.push({subscription,payload}); }});
  const key = join(dir,'key.pem'), cert = join(dir,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  server = createServer({key:await readFile(key),cert:await readFile(cert)},async(req,res) => {
    const path = new URL(req.url,'https://localhost').pathname;
    if (path === '/api/team-chat') return handler(req,res);
    const files = {'/team-chat/':['team-chat/index.html','text/html'],'/team-chat/chat.js':['team-chat/chat.js','text/javascript'],'/team-chat/qr.js':['team-chat/qr.js','text/javascript'],
      '/team-chat/chat.css':['team-chat/chat.css','text/css'],
      '/team-chat/sw.js':['team-chat/sw.js','text/javascript'],'/team-chat/manifest.webmanifest':['team-chat/manifest.webmanifest','application/manifest+json'],
      '/favicon.ico':['favicon.ico','image/x-icon'],'/':['index.html','text/html']};
    const file = files[path];
    if (!file) { res.statusCode=404; return res.end(); }
    if (path.startsWith('/team-chat/')) for (const {key,value} of roomHeaders) res.setHeader(key,value);
    res.setHeader('Content-Type',file[1]); res.end(await readFile(file[0]));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  base = `https://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (storage) await storage.close();
  if (dir) await rm(dir,{recursive:true,force:true});
});

test('migration restricts room and booking access to their own roles',async () => {
  const {rows} = await storage.query(`select cls.relname,cls.relrowsecurity from pg_class cls join pg_namespace ns on ns.oid=cls.relnamespace
   where ns.nspname='bmc_team_chat' and cls.relkind='r'`);
  assert.equal(rows.length,18); assert.ok(rows.every(r=>r.relrowsecurity));
  for (const candidate of ['anon','authenticated','local_chat_login']) {
    for (const table of ['message','chat_group','group_member','group_log','message_hidden','attachment','message_pin','message_star','ballot','ballot_vote','group_join_request','push_subscription']) {
      const access = (await storage.query(`select has_table_privilege($1,$2,'select') as chat,
        has_table_privilege($1,'public.booking_test','select') as booking`,[candidate,`bmc_team_chat.${table}`])).rows[0];
      assert.deepEqual(access,{chat:candidate==='local_chat_login',booking:false});
    }
  }
  await assert.rejects(storage.transaction(tx => tx.exec(`set local role anon; select * from bmc_team_chat.message`)),/permission denied/);
  await assert.rejects(storage.transaction(tx => tx.exec(`set local role anon; select * from bmc_team_chat.chat_group`)),/permission denied/);
  await assert.rejects(storage.transaction(tx => tx.exec(`set local role local_chat_login; select * from public.booking_test`)),/permission denied/);
  const group = (await storage.query(`select name,invite_digest from bmc_team_chat.chat_group where id=1`)).rows[0];
  assert.equal(group.name,'Team Room');
  assert.equal(group.invite_digest,digest(invite));
});

test('every element the room script looks up exists in the markup', async () => {
  const [script, html] = await Promise.all([
    readFile(new URL('../team-chat/chat.js', import.meta.url),'utf8'),
    readFile(new URL('../team-chat/index.html', import.meta.url),'utf8')
  ]);
  const looked = new Set([...script.matchAll(/\$\('([A-Za-z][\w-]*)'\)/g)].map(m => m[1]));
  const made = new Set([...script.matchAll(/\.id\s*=\s*'([\w-]+)'|setAttribute\('id',\s*'([\w-]+)'\)/g)].map(m => m[1] || m[2]));
  const markup = new Set([...html.matchAll(/id="([\w-]+)"/g)].map(m => m[1]));
  const missing = [...looked].filter(id => !markup.has(id) && !made.has(id));
  assert.deepEqual(missing, [], `chat.js looks up ids the page does not have: ${missing.join(', ')}`);
});

test('two-person mobile and desktop room, groups, roles and permissions', {timeout:180000}, async () => {
  const browser = await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  const desktop = await browser.newContext({viewport:{width:1365,height:900},ignoreHTTPSErrors:true,colorScheme:'light'});
  const phone = await browser.newContext({...devices['iPhone 13'],ignoreHTTPSErrors:true,colorScheme:'light'});
  const fresh = await browser.newContext({viewport:{width:1100,height:790},ignoreHTTPSErrors:true});
  const x = await desktop.newPage(), y = await phone.newPage();
  x.setDefaultTimeout(10000); y.setDefaultTimeout(10000);
  const issues=[];
  for (const p of [x,y]) {
    p.on('pageerror',e => issues.push(e.message));
    p.on('console',msg => { if (/violates.+Content Security Policy/i.test(msg.text())) issues.push(msg.text()); });
  }
  const post = (ctx, action, data={}, extra={}) => ctx.request.post(`${base}/api/team-chat`,{data:{action,...data},headers:{origin:base,...extra}});
  const get = (ctx, suffix='') => ctx.request.get(`${base}/api/team-chat${suffix}`);
  const open = async (page,name,pin,returning=false) => {
    // A cache-busting query keeps every visit a full document load: a hash-only change does not reload.
    await page.goto(`${active()}?visit=${Math.random().toString(36).slice(2)}#invite=${invite}`);
    if (returning) await page.getByRole('button',{name:'Returning'}).click();
    await page.getByLabel('Username',{exact:true}).fill(name);
    await page.getByLabel('4-digit PIN').fill(pin);
    await page.getByRole('button',{name:returning ? 'Return to room' : 'Create profile'}).click();
    await page.getByRole('button',{name:'More'}).waitFor();
  };
  const send = async (page,text) => {
    await page.waitForFunction(() => { const b=document.getElementById('send'); return b && !b.disabled && !document.getElementById('composer').hidden; });
    await page.getByRole('textbox',{name:'Message',exact:true}).fill(text);
    await page.getByRole('button',{name:'Send message'}).click();
    try { await msg(page,text).waitFor(); }
    catch (error) { console.log('SEND FAILED:', text, '| status:', await page.locator('#status').textContent(), '| group:', await page.locator('#groupName').textContent()); throw error; }
  };
  const msg = (page,text) => page.getByRole('list',{name:'Messages'}).getByText(text,{exact:true});
  const openGroup = async (page,name) => {
    await page.getByRole('button',{name:new RegExp(`^Open ${name}`)}).click();
    await page.getByRole('heading',{name,exact:true}).waitFor();
  };
  try {
    const d = await get(fresh);
    assert.equal(d.status(),401); assert.match(d.headers()['cache-control'],/no-store/);
    assert.equal((await get(fresh,'?avatar=1')).status(),401);
    assert.equal((await get(fresh,'?gavatar=1')).status(),401);
    assert.equal((await post(fresh,'register',{invite,username:'Visitor',pin:'1435'},{origin:'https://other.example'})).status(),403);
    assert.equal((await post(fresh,'register',{invite:randomBytes(32).toString('base64url'),username:'Visitor',pin:'1435'})).status(),401);
    await x.goto(active()); await x.getByText('Enter your username and PIN to return to your room, or open the invitation link to join.').waitFor();
    await open(x,'Nadia','0164');
    assert.equal(new URL(x.url()).hash,'');
    assert.ok((await desktop.cookies()).some(c => c.name==='__Host-bmc-team' && c.httpOnly && c.secure && c.sameSite==='Strict'));
    await open(y,'Omar','8320');
    const memberNames = (await (await get(desktop)).json()).members.map(m=>m.username);
    assert.deepEqual(memberNames,['Nadia','Omar']);
    assert.equal((await post(fresh,'register',{invite,username:'nADIA',pin:'1234'})).status(),409);
    await x.bringToFront();
    await x.getByText('2 members · 2 online').waitFor();
    await x.getByRole('textbox',{name:'Message',exact:true}).fill('Hello team! Let’s use this room for weekly updates.');
    await y.bringToFront(); await y.getByText(/Nadia is typing/).waitFor();
    await x.getByRole('button',{name:'Send message'}).click();
    const hello='Hello team! Let’s use this room for weekly updates.';
    await y.bringToFront();
    await msg(y,hello).waitFor();
    // On a phone the quick reactions come from a long press (right-click in the test browser).
    const longPress = async (page,text) => {
      await page.getByRole('list',{name:'Messages'}).getByText(text,{exact:true}).click({button:'right',force:true});
      await page.locator('.reaction-bar').waitFor();
    };
    await longPress(y,hello);
    await y.locator('.reaction-bar').getByRole('button',{name:'Thumbs up',exact:true}).click();
    await y.getByRole('button',{name:'Thumbs up: 1 reaction'}).waitFor();
    await y.getByRole('button',{name:'Thumbs up: 1 reaction'}).click();
    await y.getByRole('button',{name:'Thumbs up: 1 reaction'}).waitFor({state:'hidden'});
    await longPress(y,hello);
    await y.locator('.reaction-bar').getByRole('button',{name:'Thumbs up',exact:true}).click();
    // A phone fires pointerdown, then the browser's contextmenu: the bar must not be rebuilt.
    await y.locator('.message .bubble').first().dispatchEvent('pointerdown',{bubbles:true,clientX:60,clientY:320,button:0,pointerType:'touch'});
    await y.locator('.reaction-bar').waitFor();
    const firstOpened = await y.locator('.reaction-bar').getAttribute('data-opened');
    await y.locator('.message .bubble').first().dispatchEvent('contextmenu',{bubbles:true});
    await y.waitForTimeout(150);
    assert.equal(await y.locator('.reaction-bar').getAttribute('data-opened'),firstOpened,'the bar is not rebuilt when the context menu follows a long press');
    await y.locator('#history').click({position:{x:6,y:6}});
    await y.locator('.reaction-bar').waitFor({state:'detached'});
    await x.bringToFront();
    // Read receipts are two ticks now, and the reader list is one tap away.
    await x.getByRole('button',{name:'Seen by 1'}).waitFor();
    assert.equal(await x.locator('.foot .ticks.read svg path').count(), 2);
    await x.getByRole('button',{name:'Seen by 1'}).click();
    await x.getByRole('dialog').getByText('Omar',{exact:true}).waitFor();
    await x.getByRole('button',{name:'Close'}).click();
    await y.bringToFront();
    await send(y,'Sounds good. I’ll post the agenda here on Monday.');
    await x.bringToFront();
    await send(x,'Perfect. See you all there!');
    await y.bringToFront();
    await send(y,'I’ve got the first draft ready for us to review.');
    await x.bringToFront();
    await msg(x,'I’ve got the first draft ready for us to review.').waitFor();
    const draw = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#285957"/><circle cx="65" cy="48" r="27" fill="#ffc98d"/><path d="M16 128a49 50 0 0 1 98 0" fill="#e59b86"/><path d="M37 49a28 28 0 0 1 54-13l-18 4-11-10-12 15z" fill="#1e333b"/></svg>`)).png().toBuffer();
    await x.getByRole('button',{name:'More'}).click();
    await x.getByRole('button',{name:'My profile'}).click();
    await x.getByLabel('Choose a profile picture').setInputFiles({name:'avatar.png',mimeType:'image/png',buffer:draw});
    await x.getByRole('dialog').waitFor({state:'hidden'});
    await y.bringToFront();
    await y.locator('.message .avatar img').first().waitFor();
    await y.waitForFunction(() => [...document.querySelectorAll('.message .avatar img')].some(i=>i.complete && i.naturalWidth===128));
    const photo = await get(phone,'?avatar=1'); assert.equal(photo.status(),200); assert.equal(photo.headers()['content-type'],'image/webp');
    // Pictures, documents and their access rules
    const picture = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#cfe8dd"/><circle cx="450" cy="300" r="180" fill="#126f61"/></svg>`)).png().toBuffer();
    await x.bringToFront();
    await x.setInputFiles('#fileInput',{name:'plan.png',mimeType:'image/png',buffer:picture});
    await x.locator('.msg-image').first().waitFor();
    await x.setInputFiles('#fileInput',{name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('Agenda for Monday')});
    await x.locator('.file-card').first().waitFor();
    await x.setInputFiles('#fileInput',{name:'note.webm',mimeType:'audio/webm',buffer:Buffer.alloc(2400,9)});
    await x.locator('.voice').first().waitFor();
    assert.equal(await x.locator('.voice audio').count(),1);
    // Holding the mic: slide left throws it away, slide up locks it hands-free.
    const micBox = await y.locator('#voiceButton').boundingBox();
    const cx = micBox.x + micBox.width / 2, cy = micBox.y + micBox.height / 2;
    const press = (type,px,py) => y.evaluate(({type,px,py}) => {
      document.getElementById('voiceButton').dispatchEvent(new PointerEvent(type,{pointerId:11,pointerType:'touch',clientX:px,clientY:py,bubbles:true}));
    },{type,px,py});
    await press('pointerdown',cx,cy);
    await y.locator('div.recording').waitFor();
    await y.getByText('← Slide to cancel').waitFor();
    await press('pointermove',cx - 100,cy);
    await y.getByText('Release to cancel').waitFor();
    await press('pointerup',cx - 100,cy);
    await y.locator('div.recording').waitFor({state:'hidden'});
    await press('pointerdown',cx,cy);
    await y.locator('div.recording').waitFor();
    await press('pointermove',cx,cy - 80);
    await y.getByText('Hands-free').waitFor();
    await y.waitForTimeout(260);
    if (screenshotDir) { await mkdir(screenshotDir,{recursive:true}); await y.screenshot({path:join(screenshotDir,'Team Room - recording locked.png')}); }
    await press('pointerup',cx,cy - 80);
    await y.locator('div.recording').waitFor();
    await y.getByRole('button',{name:'Send voice note'}).click();
    await y.locator('div.recording').waitFor({state:'hidden'});
    await y.bringToFront();
    await y.locator('.msg-image').first().waitFor();
    if (screenshotDir) {
      await mkdir(screenshotDir,{recursive:true});
      await y.locator('.msg-image').first().click();
      await y.locator('.lightbox').waitFor();
      await y.waitForTimeout(350);
      const fit = await y.evaluate(() => {
        const box = document.querySelector('.lightbox').getBoundingClientRect();
        const image = document.querySelector('.lightbox-image').getBoundingClientRect();
        return { box, image };
      });
      assert.equal(Math.round(fit.box.width),390);
      assert.ok(fit.image.width <= 390 && fit.image.height <= fit.box.height, 'the picture fits the screen');
      await y.screenshot({path:join(screenshotDir,'Team Room - picture.png')});
      await y.getByRole('button',{name:'Close picture'}).click();
      await y.locator('.lightbox').waitFor({state:'detached'});
    }
    await y.locator('.file-card').first().waitFor();
    const imageSrc = await y.locator('.msg-image').first().getAttribute('src');
    const served = await get(phone,imageSrc.replace('/api/team-chat',''));
    assert.equal(served.status(),200); assert.equal(served.headers()['content-type'],'image/webp');
    const anonymous = await browser.newContext({ignoreHTTPSErrors:true});
    assert.equal((await get(anonymous,imageSrc.replace('/api/team-chat',''))).status(),401);
    await anonymous.close();
    assert.equal((await post(phone,'attach',{group:1,name:'big.pdf',mime:'application/pdf',data:Buffer.alloc(3300000).toString('base64'),clientId:randomUUID()})).status(),413);
    assert.equal((await post(phone,'attach',{group:1,name:'bad.exe',mime:'application/x-msdownload',data:'QQ==',clientId:randomUUID()})).status(),400);
    // Storage budget: the oldest files are released, the messages stay.
    const chunk = Buffer.alloc(512000,7).toString('base64');
    const clip = async name => {
      const answer = await post(phone,'attach',{group:1,name,mime:'text/plain',data:chunk,clientId:randomUUID()});
      assert.equal(answer.status(),200);
      return (await answer.json()).id;
    };
    const clip1 = await clip('clip-1.txt'), clip2 = await clip('clip-2.txt'), clip3 = await clip('clip-3.txt');
    const roomNow = await (await get(phone,'?group=1')).json();
    const first = roomNow.messages.find(m => m.id === clip1)?.file;
    const last = roomNow.messages.find(m => m.id === clip3)?.file;
    assert.ok(roomNow.messages.some(m => m.id === clip1), 'the message stays when its file is released');
    assert.equal(first.removed,true);
    assert.equal(first.name,'clip-1.txt');
    assert.equal(last.removed,false);
    assert.equal((await get(phone,`?file=${first.id}`)).status(),404);
    assert.equal((await get(phone,`?file=${last.id}`)).status(),200);
    if (screenshotDir) {
      await y.getByText('Removed to save space').first().waitFor({timeout:8000});
      await mkdir(screenshotDir,{recursive:true});
      await y.bringToFront();
      await y.screenshot({path:join(screenshotDir,'5-file-removed.png')});
    }
    await y.reload(); await y.getByRole('button',{name:'More'}).waitFor();
    await msg(y,'Perfect. See you all there!').waitFor();
    const z=await fresh.newPage();
    await open(z,'Omar','8320',true);
    try { await msg(z,hello).waitFor({timeout:12000}); }
    catch (error) {
      console.log('DEBUG gate=',await z.locator('#gateCopy').textContent(),'err=',await z.locator('#gateError').textContent(),
        'status=',await z.locator('#status').textContent(),'body=',(await z.locator('body').innerText()).slice(0,400));
      throw error;
    }
    const stored=(await (await get(fresh)).json()); assert.equal(stored.me,2);
    assert.ok(stored.members.find(m=>m.id===2).lastRead >= 1);
    const pinDb=(await storage.query(`select pin_hash from bmc_team_chat.member where id=2`)).rows[0].pin_hash;
    assert.match(pinDb,/^[a-f0-9]{32}:[a-f0-9]{64}$/); assert.notEqual(pinDb,'8320');
    assert.equal((await post(phone,'avatar',{image:'dGhpcyBpcyBub3QgYSBwaG90bw=='})).status(),400);
    assert.equal((await post(phone,'send',{group:1,text:'a'.repeat(2001),clientId:randomUUID()})).status(),400);
    const clientId = randomUUID();
    const response = await post(phone,'send',{group:1,text:'A plain-text <example> tag stays plain.',clientId}); assert.equal(response.status(),200);
    assert.equal((await (await post(phone,'send',{group:1,text:'A plain-text <example> tag stays plain.',clientId})).json()).id,(await response.json()).id);
    await msg(y,'A plain-text <example> tag stays plain.').waitFor();
    assert.equal(await y.locator('example').count(),0);

    // ---- Groups, invitation links, roles, permissions ----
    await x.bringToFront();
    await x.getByRole('button',{name:'New group'}).click();
    await x.getByLabel('New group name').fill('Grade 6');
    await x.getByLabel('New group description').fill('Grade 6 planning');
    await x.getByRole('button',{name:'Create group'}).click();
    await x.getByRole('heading',{name:'Group info'}).waitFor();
    const groupLink = await x.getByLabel('Invitation link').inputValue();
    await x.getByLabel('Invitation QR code').waitFor();
    assert.match(groupLink,/\/team-chat\/#invite=[\w-]{43}$/);
    const groupInvite = groupLink.split('#invite=')[1];
    assert.equal(await x.getByLabel('Who can send messages').inputValue(),'all');
    await x.getByRole('button',{name:'Close'}).click();
    await x.getByRole('heading',{name:'Grade 6',exact:true}).waitFor();

    await y.bringToFront();
    await y.goto(groupLink);
    await y.getByRole('heading',{name:'Grade 6',exact:true}).waitFor();
    await send(y,'Hello grade six');
    await x.bringToFront();
    await openGroup(x,'Grade 6');
    await msg(x,'Hello grade six').waitFor();
    await openGroup(x,'Team Room');
    await msg(x,hello).waitFor();
    assert.equal(await msg(x,'Hello grade six').count(),0);
    await openGroup(x,'Grade 6');

    // Reply, edit, delete for everyone
    await x.getByRole('button',{name:'Actions for message from Omar'}).click();
    await x.getByRole('button',{name:'Reply'}).click();
    await x.getByLabel('Cancel reply').waitFor();
    await x.getByRole('textbox',{name:'Message',exact:true}).fill('Reply from Nadia');
    await x.getByRole('button',{name:'Send message'}).click();
    await msg(x,'Reply from Nadia').waitFor();
    assert.equal(await x.locator('.quoted b').last().textContent(),'Omar');
    await x.getByRole('button',{name:'Actions for message from Nadia'}).last().click();
    await x.getByRole('button',{name:'Edit message'}).click();
    await x.getByRole('textbox',{name:'Edit message'}).fill('Reply from Nadia, corrected');
    await x.getByRole('button',{name:'Save changes'}).click();
    await msg(x,'Reply from Nadia, corrected').waitFor();
    await msg(x,'edited').first().waitFor();
    await x.getByRole('button',{name:'Actions for message from Nadia'}).last().click();
    await x.getByRole('button',{name:'Delete for everyone'}).click();
    await msg(x,'This message was deleted').waitFor();
    await y.bringToFront();
    await msg(y,'This message was deleted').waitFor();

    // Mentions, drafts and the emoji panel
    await x.bringToFront();
    await send(x,'@Omar can you check the timetable?');
    await y.bringToFront();
    await y.locator('.mention').first().waitFor();
    assert.equal(await y.locator('.mention').first().textContent(),'@Omar');
    await x.bringToFront();
    await openGroup(x,'Team Room');
    await x.getByRole('textbox',{name:'Message'}).fill('draft in progress');
    await openGroup(x,'Grade 6');
    await x.waitForFunction(() => document.getElementById('text').value === '');
    await openGroup(x,'Team Room');
    await x.waitForFunction(() => document.getElementById('text').value === 'draft in progress');
    await x.getByRole('textbox',{name:'Message'}).fill('');
    await x.getByRole('button',{name:'Emoji'}).click();
    await x.getByRole('button',{name:'Insert 🎉'}).click();
    assert.ok((await x.getByRole('textbox',{name:'Message'}).inputValue()).includes('🎉'));
    await x.getByRole('button',{name:'Close emoji'}).click();
    await x.getByRole('button',{name:'Insert 🎉'}).waitFor({state:'hidden'});
    await x.getByRole('button',{name:'Emoji'}).click();
    await x.keyboard.press('Escape');
    await x.getByRole('button',{name:'Insert 🎉'}).waitFor({state:'hidden'});
    await x.getByRole('button',{name:'Emoji'}).click();
    await x.getByRole('textbox',{name:'Message'}).click();
    await x.getByRole('button',{name:'Insert 🎉'}).waitFor({state:'hidden'});
    // The paperclip holds photo, document and camera; the round button swaps mic for send.
    await x.getByRole('button',{name:'Attach a file'}).click();
    await x.getByRole('button',{name:'Take a photo'}).waitFor();
    await x.getByRole('button',{name:'Document'}).waitFor();
    await x.getByRole('button',{name:'Close'}).click();
    assert.equal(await x.locator('.compose-row.has-text').count(),0,'empty box shows the mic');
    await x.getByRole('textbox',{name:'Message'}).fill('draft');
    await x.locator('.compose-row.has-text').waitFor();
    await x.waitForTimeout(320);
    if (screenshotDir) await x.screenshot({path: join(screenshotDir,'Team Room - composer typing.png')});
    await x.getByRole('textbox',{name:'Message'}).fill('');
    // Searchable emoji panel, big emoji messages and the long-press reaction bar.
    await x.getByRole('button',{name:'Emoji'}).click();
    await x.getByLabel('Search emoji').fill('coffee');
    assert.equal(await x.getByRole('button',{name:'Insert ☕'}).count(),1);
    assert.equal(await x.getByRole('button',{name:'Insert 🎉'}).count(),0);
    await x.getByRole('button',{name:'Close emoji'}).click();
    await x.getByRole('textbox',{name:'Message',exact:true}).fill('🎉');
    await x.getByRole('button',{name:'Send message'}).click();
    await x.locator('.message-text.jumbo').last().waitFor();
    await x.locator('.message .bubble').first().click({button:'right',force:true});
    await x.locator('.reaction-bar').waitFor();
    await x.locator('.reaction-bar').getByRole('button',{name:'Heart',exact:true}).click();
    await x.locator('.reaction-bar').waitFor({state:'hidden'});
    await x.getByRole('button',{name:'Heart: 1 reaction'}).waitFor();
    assert.equal(await x.locator('link[rel=manifest]').getAttribute('href'),'/team-chat/manifest.webmanifest');
    await x.getByRole('textbox',{name:'Message'}).fill('');
    await openGroup(x,'Grade 6');

    // Pinned messages, forwarding and the admin activity log
    await x.bringToFront();
    await x.getByRole('button',{name:'Actions for message from Omar'}).first().click();
    await x.getByRole('button',{name:'Pin message'}).click();
    await x.getByRole('button',{name:'Pinned message'}).waitFor();
    await x.getByRole('button',{name:'Pinned message'}).click();
    await x.getByRole('button',{name:'Actions for message from Omar'}).first().click();
    await x.getByRole('button',{name:'Unpin message'}).click();
    await x.getByRole('button',{name:'Pinned message'}).waitFor({state:'hidden'});
    await x.getByRole('button',{name:'Actions for message from Omar'}).first().click();
    await x.getByRole('button',{name:'Forward'}).click();
    await x.getByRole('button',{name:'Forward to Team Room'}).click();
    await x.getByText('Forwarded to Team Room').waitFor();
    const roomState = await (await get(desktop,'?group=1')).json();
    assert.ok(roomState.messages.some(m => m.forwarded && m.body === 'Hello grade six'));
    const gradeIdNow = (await (await get(desktop)).json()).groups.find(g => g.name === 'Grade 6').id;
    const gradeLog = await get(desktop,`?log=${gradeIdNow}`);
    assert.equal(gradeLog.status(),200);
    assert.ok((await gradeLog.json()).entries.length >= 2);
    assert.equal((await get(phone,`?log=${gradeIdNow}`)).status(),403);

    // Polls, events, stars, disappearing messages and join requests
    const gradeId2 = (await (await get(desktop)).json()).groups.find(g => g.name === 'Grade 6').id;
    const pollRes = await post(desktop,'poll',{group:gradeId2,question:'Which day suits everyone?',options:['Monday','Tuesday'],clientId:randomUUID()});
    assert.equal(pollRes.status(),200);
    const pollId = (await pollRes.json()).id;
    await x.bringToFront();
    await x.getByText('Which day suits everyone?',{exact:true}).waitFor();
    await x.getByRole('button',{name:'Monday, 0 votes'}).click();
    await x.getByRole('button',{name:'Monday, 1 vote'}).waitFor();
    await y.bringToFront();
    await y.getByRole('button',{name:'Monday, 1 vote'}).click();
    await y.getByRole('button',{name:'Monday, 2 votes'}).waitFor();
    const eventRes = await post(desktop,'event',{group:gradeId2,question:'Staff meeting',startsAt:new Date(Date.now()+86400000).toISOString(),place:'Room 4',clientId:randomUUID()});
    assert.equal(eventRes.status(),200);
    await msg(y,'Staff meeting').waitFor();
    await y.getByRole('button',{name:'Going, 0 votes',exact:true}).click();
    await y.getByRole('button',{name:'Going, 1 vote',exact:true}).waitFor();
    await x.bringToFront();
    await x.getByRole('button',{name:'Actions for message from Omar'}).first().click();
    await x.getByRole('button',{name:'Star message'}).click();
    await x.getByRole('button',{name:'Search this group'}).click();
    await x.getByRole('button',{name:'Show starred messages'}).click();
    await x.getByRole('button',{name:'Go to starred message from Omar'}).first().waitFor();
    await x.getByRole('button',{name:'Close search'}).click();
    assert.equal((await post(desktop,'disappear',{group:gradeId2,seconds:86400})).status(),200);
    const tmpId = (await (await post(desktop,'send',{group:gradeId2,text:'This one disappears',clientId:randomUUID()})).json()).id;
    const afterSend = await (await get(desktop,`?group=${gradeId2}`)).json();
    assert.ok(afterSend.messages.find(m => m.id === tmpId)?.expiresAt);
    assert.equal((await post(desktop,'joinrule',{group:gradeId2,rule:'approval'})).status(),200);
    const layla = await browser.newContext({ignoreHTTPSErrors:true});
    const laylaPage = await layla.newPage();
    await open(laylaPage,'Layla','9182');
    const joinRes = await post(layla,'join',{invite:groupInvite});
    assert.equal((await joinRes.json()).pending,true);
    assert.equal((await get(layla,`?group=${gradeId2}`)).status(),403);
    const withRequests = await (await get(desktop,`?group=${gradeId2}`)).json();
    const request = withRequests.group.requests.find(r => r.username === 'Layla');
    assert.ok(request);
    assert.equal((await post(layla,'approve',{group:gradeId2,member:request.id,on:true})).status(),403);
    assert.equal((await post(desktop,'approve',{group:gradeId2,member:request.id,on:true})).status(),200);
    assert.equal((await get(layla,`?group=${gradeId2}`)).status(),200);
    await layla.close();
    assert.equal((await post(desktop,'joinrule',{group:gradeId2,rule:'open'})).status(),200);

    // Server-side permissions: only admins may send, then Omar is promoted.
    const desktopState = await (await get(desktop)).json();
    const grade = desktopState.groups.find(g => g.name === 'Grade 6');
    assert.ok(grade && grade.role === 'owner');
    const omarId = desktopState.members.find(m => m.username === 'Omar').id;
    assert.equal((await post(phone,'permissions',{group:grade.id,permissions:{send:'admins'}})).status(),403);
    assert.equal((await post(desktop,'permissions',{group:grade.id,permissions:{send:'admins'}})).status(),200);
    assert.equal((await post(phone,'send',{group:grade.id,text:'Should be refused',clientId:randomUUID()})).status(),403);
    assert.equal((await post(desktop,'role',{group:grade.id,member:omarId,role:'admin'})).status(),200);
    assert.equal((await post(phone,'send',{group:grade.id,text:'Admin message',clientId:randomUUID()})).status(),200);
    const nadiaId = desktopState.members.find(m => m.username === 'Nadia').id;
    assert.equal((await post(phone,'owner',{group:grade.id,member:nadiaId})).status(),403);
    assert.equal((await post(desktop,'permissions',{group:grade.id,permissions:{send:'all'}})).status(),200);

    // A member of one group cannot read or write another group.
    const saraCtx = await browser.newContext({viewport:{width:1100,height:790},ignoreHTTPSErrors:true});
    const saraPage = await saraCtx.newPage();
    await open(saraPage,'Sara','4417');
    const saraState = await (await get(saraCtx)).json();
    assert.deepEqual(saraState.groups.map(g => g.name),['Team Room']);
    assert.equal((await get(saraCtx,`?group=${grade.id}`)).status(),403);
    assert.equal((await post(saraCtx,'send',{group:grade.id,text:'Not allowed',clientId:randomUUID()})).status(),403);
    assert.equal((await post(saraCtx,'join',{invite:groupInvite})).status(),200);
    assert.deepEqual((await (await get(saraCtx)).json()).groups.map(g => g.name).sort(),['Grade 6','Team Room']);
    await saraCtx.close();

    if (screenshotDir) {
      await mkdir(screenshotDir,{recursive:true});
      await x.bringToFront();
      await x.getByRole('button',{name:'Group info'}).click();
      await x.getByRole('dialog').waitFor();
      await x.getByRole('heading',{name:'Invitation'}).waitFor();
      await x.screenshot({path:join(screenshotDir,'Team Room - group info.png')});
      await x.getByRole('button',{name:'Close'}).click();
      await x.screenshot({path:join(screenshotDir,'Team Room - desktop.png')});
      await y.bringToFront(); await y.screenshot({path:join(screenshotDir,'Team Room - phone.png')});
      await y.getByRole('button',{name:'Emoji'}).click();
      await y.getByRole('button',{name:'Insert 🎉'}).waitFor();
      await y.waitForTimeout(260);
      await y.screenshot({path:join(screenshotDir,'Team Room - emoji.png')});
      await y.getByRole('button',{name:'Close emoji'}).click();
      await y.getByRole('button',{name:'More'}).click();
      await y.screenshot({path:join(screenshotDir,'Team Room - menu.png')});
      await y.keyboard.press('Escape');
    }

    // Unread divider and jump-to-latest, with a live session.
    await storage.exec(`update bmc_team_chat.group_member set last_read=3 where group_id=1 and member_id=2;
      insert into bmc_team_chat.message(member_id,client_id,body,group_id)
      select 1, gen_random_uuid(), 'Fixture '||n, 1 from generate_series(1,56) as n;`);
    const unreadState = await (await get(fresh)).json();
    const teamRoom = unreadState.groups.find(g => g.name === 'Team Room');
    assert.ok(teamRoom.unread >= 50, `unread badge should count the fixtures, got ${teamRoom.unread}`);
    await z.reload();
    await z.getByLabel('Open Team Room, ' + teamRoom.unread + ' unread').waitFor();
    await z.getByRole('button',{name:'More'}).click();
    await z.getByRole('button',{name:'My profile'}).click();
    await z.getByRole('button',{name:'Sign out',exact:true}).click();
    await z.getByRole('button',{name:'Sign out on this device'}).click();
    await z.getByText('Signed out. Come back with your username and PIN.').waitFor();
    // Back at the way in, with the room gone: the tap actually did something.
    await z.getByLabel('Username',{exact:true}).waitFor();
    await z.getByRole('button',{name:'Return to room'}).waitFor();
    assert.equal(await z.locator('#room').getAttribute('hidden'), '');
    assert.equal((await get(fresh)).status(),401);
    // The plain address with no invitation in it: a member still gets back in with name and PIN.
    await z.goto(active());
    await z.getByRole('button',{name:'Return to room'}).waitFor();
    await z.getByLabel('Username',{exact:true}).fill('Omar');
    await z.getByLabel('4-digit PIN').fill('8320');
    await z.getByRole('button',{name:'Return to room'}).click();
    await z.getByRole('button',{name:'More'}).waitFor();
    // And from the invitation link, the Returning switch does the same.
    const back = await browser.newContext({ignoreHTTPSErrors:true});
    const backPage = await back.newPage();
    await backPage.goto(`${active()}?visit=${Math.random().toString(36).slice(2)}#invite=${invite}`);
    await backPage.getByRole('button',{name:'Returning'}).click();
    await backPage.getByLabel('Username',{exact:true}).fill('Omar');
    await backPage.getByLabel('4-digit PIN').fill('8320');
    await backPage.getByRole('button',{name:'Return to room'}).click();
    await backPage.getByRole('button',{name:'More'}).waitFor();
    await back.close();
    // These sign-ins used up the PIN-attempt buckets; clear them so the rest of the test is unaffected.
    await storage.exec(`delete from bmc_team_chat.rate_bucket where id like 'pin:%'`);

    // ---- Admin-only pinning and invitations, PIN change and reset ----
    const gradeNow = (await (await get(desktop)).json()).groups.find(g => g.name === 'Grade 6').id;
    // A member is not offered the pin action or the invitation link, and the server refuses both.
    const omarIdNow = (await (await get(desktop)).json()).members.find(m => m.username === 'Omar').id;
    assert.equal((await post(desktop,'role',{group:gradeNow,member:omarIdNow,role:'member'})).status(),200);
    await y.reload(); await y.getByRole('button',{name:'More'}).waitFor();
    await y.bringToFront();
    const backOnPhone = y.getByRole('button',{name:'Back to groups'});
    if (await backOnPhone.isVisible()) await backOnPhone.click();
    await openGroup(y,'Grade 6');
    await y.getByRole('button',{name:'Group info'}).click();
    await y.getByRole('dialog').waitFor();
    assert.equal(await y.getByLabel('Invitation link').count(),0);
    assert.equal(await y.getByLabel('Link expires').count(),0);
    await y.getByRole('button',{name:'Close'}).click();
    await y.locator('.message .bubble').first().click({button:'right',force:true});
    await y.locator('.reaction-bar').waitFor();
    await y.locator('.reaction-bar').getByRole('button',{name:'More actions'}).click();
    assert.equal(await y.getByRole('button',{name:'Pin message'}).count(),0);
    await y.getByRole('button',{name:'Close'}).click();
    assert.equal((await post(phone,'pin',{message:1,on:true})).status(),403);
    assert.equal((await post(phone,'invite',{group:gradeNow})).status(),403);
    assert.equal((await post(phone,'permissions',{group:gradeNow,permissions:{pin:'all'}})).status(),403);
    // The admin's own settings show the invite limits, and the server keeps the two keys admin-only.
    assert.equal((await post(desktop,'permissions',{group:gradeNow,permissions:{pin:'all',invite:'all',send:'all'}})).status(),200);
    const afterFloor = await (await get(desktop,`?group=${gradeNow}`)).json();
    assert.equal(afterFloor.group.permissions.pin,'admins');
    assert.equal(afterFloor.group.permissions.invite,'admins');
    // A link with an expiry and a join limit.
    const limited = await (await post(desktop,'invite',{group:gradeNow,rotate:true,expiresHours:24,maxUses:5})).json();
    assert.ok(limited.expiresAt); assert.equal(limited.maxUses,5);
    const limitedState = await (await get(desktop,`?group=${gradeNow}`)).json();
    assert.equal(limitedState.group.invite.maxUses,5);
    const limitedInvite = limited.invite;
    await storage.query(`update bmc_team_chat.chat_group set invite_expires_at=clock_timestamp()-interval '1 hour' where id=$1`,[gradeNow]);
    assert.equal((await post(fresh,'join',{invite:limitedInvite},{'x-test-source':'late'})).status(),401);
    await storage.query(`update bmc_team_chat.chat_group set invite_expires_at=clock_timestamp()+interval '1 day',invite_max_uses=1,invite_uses=1 where id=$1`,[gradeNow]);
    assert.equal((await post(fresh,'join',{invite:limitedInvite},{'x-test-source':'full'})).status(),401);
    await storage.query(`update bmc_team_chat.chat_group set invite_max_uses=5,invite_uses=0 where id=$1`,[gradeNow]);
    // Push subscriptions: stored for this device, used for new messages, removed when it leaves.
    // A browser that has not been asked yet gets a visible way to turn notifications on.
    await y.addInitScript(() => { try { Object.defineProperty(Notification,'permission',{configurable:true,get:()=> 'default'}); } catch {} });
    await y.reload();
    await y.locator('#pushBar').waitFor();
    const pushSubscription = { endpoint:'https://push.example/room-1', keys:{ p256dh:'B'.repeat(87), auth:'C'.repeat(22) } };
    assert.equal((await post(phone,'push-subscribe',{subscription:pushSubscription})).status(),200);
    delivered.length = 0;
    assert.equal((await post(desktop,'send',{group:gradeNow,text:'Push me',clientId:randomUUID()})).status(),200);
    await new Promise(resolve => setTimeout(resolve,400));
    assert.ok(delivered.some(item => item.subscription.endpoint === pushSubscription.endpoint), 'a new message reaches the subscriber');
    assert.equal((await post(phone,'push-unsubscribe',{endpoint:pushSubscription.endpoint})).status(),200);
    delivered.length = 0;
    assert.equal((await post(desktop,'send',{group:gradeNow,text:'No push now',clientId:randomUUID()})).status(),200);
    await new Promise(resolve => setTimeout(resolve,300));
    assert.equal(delivered.length,0);

    // Changing a PIN needs the current one and signs out the other devices.
    assert.equal((await post(phone,'setpin',{current:'0000',next:'5555'})).status(),403);
    assert.equal((await post(phone,'setpin',{current:'8320',next:'5555'})).status(),200);
    assert.equal((await post(fresh,'login',{invite,username:'Omar',pin:'8320'},{'x-test-source':'oldpin'})).status(),401);
    const relog = await post(fresh,'login',{invite,username:'Omar',pin:'5555'},{'x-test-source':'newpin'});
    assert.equal(relog.status(),200);
    const omarId2 = (await (await get(desktop)).json()).members.find(m => m.username === 'Omar').id;
    // The owner can set a temporary PIN for a member who forgot theirs.
    assert.equal((await post(phone,'resetpin',{group:1,member:omarId2,next:'1357'})).status(),403);
    assert.equal((await post(desktop,'resetpin',{group:1,member:omarId2,next:'1357'})).status(),200);
    assert.equal((await post(fresh,'login',{invite,username:'Omar',pin:'1357'},{'x-test-source':'resetpin'})).status(),200);
    // Polls take more than three choices, and a past event stops taking votes.
    const fourOptions = await post(desktop,'poll',{group:gradeNow,question:'Four choices?',options:['Alpha','Beta','Gamma','Delta'],clientId:randomUUID()});
    assert.equal(fourOptions.status(),200);
    const pastEvent = await post(desktop,'event',{group:gradeNow,question:'Yesterday standup',startsAt:new Date(Date.now()-3600000).toISOString(),clientId:randomUUID()});
    assert.equal(pastEvent.status(),200);
    await x.bringToFront();
    await x.reload(); await x.getByRole('button',{name:'More'}).waitFor();
    await openGroup(x,'Grade 6');
    await x.getByText('Four choices?',{exact:true}).waitFor();
    assert.equal(await x.getByRole('button',{name:/^Delta,/}).count(),1);
    await x.getByText('This event has already started.').waitFor();
    assert.equal(await x.locator('.ballot.past button').count(),0);
    // Typing @ suggests members, and starring now says so.
    await x.getByRole('textbox',{name:'Message',exact:true}).fill('@Om');
    await x.locator('#mentionList').waitFor();
    assert.equal(await x.getByRole('button',{name:'@Omar'}).count(),1);
    await x.getByRole('textbox',{name:'Message',exact:true}).press('Enter');
    assert.equal((await x.getByRole('textbox',{name:'Message',exact:true}).inputValue()).startsWith('@Omar '),true);
    await x.getByRole('textbox',{name:'Message',exact:true}).fill('');
    await x.getByRole('button',{name:/^Actions for message from/}).last().click();
    await x.getByRole('button',{name:/^(Star message|Remove star)$/}).click();
    await x.locator('#toast').filter({hasText:/Starred\. Open Search|Star removed/}).waitFor();

    // Rate limits and invite rotation, last because rotation ends every session.
    const tries = [];
    for (let i=0;i<5;i++) {
      const answer = await post(fresh,'login',{invite,username:'Nobody',pin:'1234'},{'x-test-source':`test-${i}`});
      tries.push({status:answer.status(),body:await answer.text()});
    }
    assert.deepEqual(tries.map(t => t.status),[401,401,401,401,401]);
    assert.match(tries[2].body,/tries left before a one-hour pause/);
    assert.match(tries[3].body,/1 try left before a one-hour pause/);
    assert.match(tries[4].body,/No tries left/);
    assert.equal((await post(fresh,'login',{invite,username:'Nobody',pin:'1234'},{'x-test-source':'test-other'})).status(),429);
    const old = invite; invite = randomBytes(32).toString('base64url');
    await storage.query(`update bmc_team_chat.room set generation=generation+1,invite_digest=$1`,[digest(invite)]);
    assert.equal((await get(phone)).status(),401); assert.equal((await get(desktop,'?avatar=1')).status(),401);
    // A rotated link cannot create profiles, but a member can still come back with their name and PIN.
    assert.equal((await post(fresh,'register',{invite:old,username:'Newbie',pin:'1234'})).status(),401);
    assert.equal((await post(fresh,'login',{invite:old,username:'Nadia',pin:'0164'})).status(),200);
    assert.equal((await post(fresh,'login',{username:'Nadia',pin:'0164'},{'x-test-source':'returning'})).status(),200);
    const home = await desktop.request.get(`${base}/`);
    assert.equal(home.status(),200); assert.match(await home.text(),/BookMyClass/); assert.ok(!home.headers()['content-security-policy']);
    assert.deepEqual(issues,[]);
  } finally { await browser.close(); }
});
