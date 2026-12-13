// Tests the actual edge handler with mocked Supabase and Brevo; no network calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { withTeachingMilestoneEmail } from '../supabase/manual/teaching-milestones/build-email.mjs';
const input=process.argv[2]||new URL('../supabase/functions/clever-action/index.ts', import.meta.url);
const source=withTeachingMilestoneEmail(readFileSync(input,'utf8')).replace(/^import .*\n/gm,'');
const code=process.argv[2]?stripTypeScriptTypes(source,{mode:'strip'}):source;
const env={WEBHOOK_SECRET:'synthetic-webhook-secret'};
const saved=new Map(), profiles=new Map(), claims=new Set(), emails=[];
const stub={
  from(table){const filters={};return {select(){return this},eq(k,v){filters[k]=v;return this},async maybeSingle(){
    if(table==='notifications') return {data:saved.get(filters.id)||null};
    if(table==='profiles') return {data:profiles.get(filters.id)||null};
    throw new Error('unexpected table');
  }}},
  async rpc(name,{p_notification:id}){
    assert.equal(name,'claim_teaching_milestone_email');
    if(claims.has(id)) return {data:false};
    claims.add(id); return {data:true};
  }
};
let handler;
const context={Deno:{env:{get:k=>env[k]},serve:fn=>{handler=fn}},createClient:()=>stub,
  crypto,TextEncoder,Request,Response,console,Intl,
  fetch:async(url,o)=>{assert.equal(url,'https://api.brevo.com/v3/smtp/email');emails.push(JSON.parse(o.body));return new Response('{}',{status:201})}};
env.SUPABASE_SERVICE_ROLE_KEY='test-service-role';
vm.runInNewContext(code,context);
const endpoint='https://fictional-booking.test';
const call=(record,key=env.WEBHOOK_SECRET)=>handler(new Request(endpoint,{method:'POST',headers:{'x-bmc-webhook-secret':key},body:JSON.stringify({record})}));
assert.equal((await call({kind:'milestone_reached',id:1},'wrong')).status,401);
assert.equal((await (await call({kind:'teaching_review'})).json()).skipped,'in_app_only');
assert.equal((await (await call({kind:'milestone_reached',id:1})).json()).skipped,'milestone_email_off');
assert.equal(emails.length,0);
env.TEACHING_MILESTONE_EMAILS='on';
profiles.set('t-en',{full_name:'A. <Teacher>',email:'teacher-en@example.test',language:'en'});
profiles.set('t-ar',{full_name:'معلّم',email:'teacher-ar@example.test',language:'en',site_language:'ar'});
profiles.set('deleted',{email:'gone@example.test',deleted_at:'yesterday'});
saved.set(1,{user_id:'t-en',data:{milestone:10,hours:10.5}});
saved.set(2,{user_id:'t-ar',data:{milestone:25,hours:26.5}});
saved.set(3,{user_id:'deleted',data:{milestone:50,hours:51}});
saved.set(4,{user_id:'t-ar',data:{milestone:100,hours:90}});
assert.equal((await call({kind:'milestone_reached',id:1,user_id:'t-ar',data:{milestone:999}})).status,200);
assert.equal((await call({kind:'milestone_reached',id:2})).status,200);
assert.equal((await (await call({kind:'milestone_reached',id:1})).json()).skipped,'already_claimed');
assert.equal((await (await call({kind:'milestone_reached',id:3})).json()).skipped,'no_valid_email');
assert.equal((await (await call({kind:'milestone_reached',id:4})).json()).skipped,'invalid_milestone');
assert.equal((await (await call({kind:'milestone_reached',id:7})).json()).skipped,'no_milestone');
assert.equal((await (await call({kind:'booking_changed',booking_id:'booking'})).json()).skipped,true);
assert.equal(emails.length,2);
assert.equal(emails[0].to[0].email,'teacher-en@example.test');
assert.match(emails[0].htmlContent,/10-hour.*10\.5 scheduled hours.*marked attended/);
assert.match(emails[0].htmlContent,/&lt;Teacher&gt;/);
assert.equal(emails[1].to[0].email,'teacher-ar@example.test');
assert.match(emails[1].htmlContent,/lang="ar" dir="rtl"/);
assert.match(emails[1].textContent,/25.*26\.5/);
console.log('PASS: mock email auth, disabled by default, admin alert never mailed, locale and content, recipient lookup, deduplication and booking-kind skip');
