import { createServer } from 'node:https';
import { readFile, mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { chromium, devices } from '@playwright/test';
import service from './server/team-chat.cjs';
const { createHandler, digest } = service;
const invite = randomBytes(32).toString('base64url');
const storage = new PGlite(); await storage.waitReady;
await storage.exec(`create role anon; create role authenticated; create role local_chat_login login; create table public.booking_test(x text);`);
for (const f of ['20261226020000_team_chat.sql','20261228020000_team_chat_groups.sql','20261228030000_team_chat_media.sql','20261228040000_team_chat_pins.sql'])
  await storage.exec(await readFile(`supabase/migrations/${f}`,'utf8'));
await storage.query(`insert into bmc_team_chat.room(id,invite_digest) values (1,$1)`,[digest(invite)]);
await storage.exec(`grant bmc_chat_runtime to local_chat_login`);
const db={query:(s,a)=>storage.transaction(async tx=>{await tx.exec('set local role local_chat_login');return tx.query(s,a);}),
 transaction:f=>storage.transaction(async tx=>{await tx.exec('set local role local_chat_login');return f((s,a)=>tx.query(s,a));})};
const handler=createHandler(db,{pepper:randomBytes(32).toString('base64url'),ipFor:()=>'vis2'});
const dir=await mkdtemp(join(tmpdir(),'v2-')); const key=join(dir,'k.pem'),cert=join(dir,'c.pem');
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
const cfg=JSON.parse(await readFile('vercel.json','utf8'));
const roomHeaders=cfg.headers.find(h=>h.source==='/team-chat/(.*)').headers;
const server=createServer({key:await readFile(key),cert:await readFile(cert)},async(req,res)=>{
  const path=new URL(req.url,'https://x').pathname;
  if(path==='/api/team-chat') return handler(req,res);
  const files={'/team-chat/':['team-chat/index.html','text/html'],'/team-chat/chat.js':['team-chat/chat.js','text/javascript'],'/team-chat/chat.css':['team-chat/chat.css','text/css'],'/favicon.ico':['favicon.ico','image/x-icon']};
  const f=files[path]; if(!f){res.statusCode=404;return res.end();}
  for(const {key,value} of roomHeaders) res.setHeader(key,value);
  res.setHeader('Content-Type',f[1]); res.end(await readFile(f[0]));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base=`https://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true});
const ctx=await browser.newContext({viewport:{width:1200,height:860},ignoreHTTPSErrors:true});
const page=await ctx.newPage();
await page.goto(`${base}/team-chat/?v=1#invite=${invite}`);
await page.getByLabel('Username',{exact:true}).fill('Nadia');
await page.getByLabel('4-digit PIN').fill('0164');
await page.getByRole('button',{name:'Create profile'}).click();
await page.getByRole('button',{name:'My profile'}).waitFor();
for (const text of ['Morning team, the week 18 plan is ready.','I moved Thursday to 6pm for the grade 6 group.','Please review the agenda before Monday.']) {
  await page.getByRole('textbox',{name:'Message'}).fill(text);
  await page.getByRole('button',{name:'Send message'}).click();
  await page.getByText(text,{exact:true}).waitFor();
}
await page.getByRole('button',{name:/Actions for message from Nadia/}).first().click();
await page.getByRole('button',{name:'Pin message'}).click();
await page.getByRole('button',{name:'Pinned message'}).waitFor();
await page.waitForTimeout(500);
await mkdir('/tmp/vis2',{recursive:true});
await page.screenshot({path:'/tmp/vis2/pinned-desktop.png'});
await page.getByRole('button',{name:'Group info'}).click();
await page.getByRole('heading',{name:'Group info'}).waitFor();
await page.waitForTimeout(800);
await page.screenshot({path:'/tmp/vis2/info-desktop.png'});
const phoneCtx=await browser.newContext({...devices['iPhone 13'],ignoreHTTPSErrors:true});
const phone=await phoneCtx.newPage();
await phone.goto(`${base}/team-chat/?v=2#invite=${invite}`);
await phone.getByLabel('Username',{exact:true}).fill('Omar');
await phone.getByLabel('4-digit PIN').fill('8320');
await phone.getByRole('button',{name:'Create profile'}).click();
await phone.getByRole('button',{name:'My profile'}).waitFor();
await phone.waitForTimeout(2500);
await phone.screenshot({path:'/tmp/vis2/pinned-phone.png'});
await browser.close(); await server.close(); await storage.close();
console.log('ok');
