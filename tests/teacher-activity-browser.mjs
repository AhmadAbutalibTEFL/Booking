// Offline browser test for the Teacher Activity admin card and the teacher page-open signal.
// Install playwright-core beside this test. Use CHROME_BIN for the local Chromium binary. Synthetic data only.
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync} from 'node:fs';
import {chromium,devices} from 'playwright-core';
const dir=process.env.BMC_TEST_ARTIFACTS||'/tmp/bmc-activity-check'; mkdirSync(dir,{recursive:true});
const url='https://activity-fixture.test/';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const logo=readFileSync(new URL('../icons/icon-512.png',import.meta.url));
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
const errors=[];
const iso=(m)=>new Date(Date.now()-m*60000).toISOString();
const teacherRow={id:'t0',slug:'demo',display_name:'Demo Teacher',bio:'',photo_url:'',timezone:'Asia/Riyadh',meeting_url:'',whatsapp:'',min_notice_hours:2,is_active:true,on_the_spot_booking:false,show_on_leaderboard:true,allow_forever_booking:false,lesson_price:null,currency:'SAR',charge_noshow:false,clean_session_times:false,classroom_enabled:false};
const sample=()=>({enabled:true,server_now:new Date().toISOString(),days:30,started_at:iso(60*24*9),teachers:[
 {id:'a',display_name:'Teacher A (sample)',is_active:true,last_sign_in:iso(60*24*3),last_seen:iso(1),signins:4,days_used:21,active_seconds:111600,by_platform:{bookmyclass:72000,passmyenglish:28800,classroom:10800}},
 {id:'b',display_name:'Teacher B (sample)',is_active:true,last_sign_in:iso(60*24*1),last_seen:iso(60*5),signins:2,days_used:12,active_seconds:46800,by_platform:{bookmyclass:46800}},
 {id:'c',display_name:'Teacher C (sample)',is_active:true,last_sign_in:iso(60*24*20),last_seen:null,days_used:0,active_seconds:0,by_platform:{}}]});
async function newPage(role,state,options){
  const context=await browser.newContext({...options,serviceWorkers:'block',colorScheme:'dark'});
  await context.addInitScript(([role,state,teacherRow])=>{
    window.__calls=[]; window.__state=state;
    const chain=(table)=>{const res=()=>{const d=table==='profiles'?{role,full_name:'Demo User',deleted_at:null}:null;return {data:d,error:null}};
      const p=new Proxy(function(){},{get(_,k){
        if(k==='then') return (f,r)=>Promise.resolve({data:[],error:null}).then(f,r);
        if(k==='maybeSingle'||k==='single') return async()=>res();
        return ()=>p;}, apply(){return p}});return p};
    const user={id:'t0',email:'demo@example.test',user_metadata:{full_name:'Demo User'}};
    window.supabase={createClient:()=>({
      auth:{getSession:async()=>({data:{session:{user,access_token:'x'}}}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}),signOut:async()=>({}),signInWithOAuth:async()=>({})},
      from:chain,
      channel:()=>({on(){return this},subscribe(){return this}}),removeChannel(){},
      functions:{invoke:async()=>({data:null,error:{message:'none'}})},
      rpc:async(name,p)=>{window.__calls.push([name,p||null]);
        if(name==='get_my_teacher') return {data:role==='teacher'||role==='admin'&&state.isTeacher?[teacherRow]:[],error:null};
        if(name==='teacher_heartbeat'){ if(state.hbFalse) return {data:false,error:null}; return {data:true,error:null}}
        if(name==='admin_teacher_activity') return {data:state.data,error:null};
        if(name==='admin_set_teacher_activity'){state.data=state.next;return {data:p.p_enabled,error:null}}
        if(name==='admin_platform_overview') return {data:{stats:{},teachers:[]},error:null};
        return {data:null,error:null}}})};
  },[role,state,teacherRow]);
  await context.route('**/*',route=>{const u=new URL(route.request().url());
    if(u.origin===new URL(url).origin&&u.pathname==='/') return route.fulfill({body:html,contentType:'text/html'});
    if(u.pathname==='/icons/icon-512.png') return route.fulfill({body:logo,contentType:'image/png'});
    if(u.pathname.endsWith('/supabase.min.js')||u.pathname.endsWith('/confetti.browser.min.js')||u.pathname.endsWith('/qrcode.js')) return route.fulfill({body:'',contentType:'application/javascript'});
    return route.abort();});
  const page=await context.newPage(); page.on('pageerror',e=>errors.push(e.message)); return {context,page};
}
try{
  // 1. Admin: off state, turn on, rows, Arabic, phone.
  for(const [form,options] of [['desktop',{viewport:{width:1320,height:950}}],['phone',devices['iPhone 13']]]){
    const state={data:{enabled:false,server_now:new Date().toISOString(),days:30,started_at:null,teachers:[]},next:sample()};
    const {context,page}=await newPage('admin',state,options);
    page.on('dialog',d=>d.accept());
    await page.goto(url); await page.locator('#bmcSplash').waitFor({state:'detached'});
    await page.evaluate(()=>window.setTab('admin'));
    await page.getByText('Tracking is off. Nothing is being recorded.').waitFor();
    assert.equal(await page.getByText('Teacher A (sample)').count(),0,'no rows while off');
    await page.getByRole('button',{name:'Turn on tracking'}).click();
    await page.getByText('Teacher A (sample)').waitFor();
    const txt=await page.locator('#adminTeacherActivity').innerText();
    assert.match(txt,/Online now/); assert.match(txt,/Last online: Online now/); assert.match(txt,/Days used: 21 \/ 30/); assert.match(txt,/Active time: 31h 0m/);
    assert.match(txt,/BookMyClass: 20h 0m\s+PassMyEnglish: 8h 0m\s+Classroom: 3h 0m/);
    assert.match(txt,/Sign-ins: 4 · since /); assert.match(txt,/unknown, not zero/); assert.match(txt,/each minute once/);
    assert.match(txt,/No activity recorded yet/); assert.match(txt,/Last sign-in/);
    assert.ok((await page.evaluate(()=>window.__calls)).some(c=>c[0]==='admin_set_teacher_activity'&&c[1].p_enabled===true));
    await page.locator('#adminTeacherActivity').screenshot({path:`${dir}/admin-${form}-en.png`});
    await page.evaluate(()=>window.setLang('ar')); await page.getByText('نشاط المعلمين').first().waitFor();
    await page.locator('#adminTeacherActivity').screenshot({path:`${dir}/admin-${form}-ar.png`});
    const w=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth); assert.ok(w<=1,'no sideways scroll '+form);
    await context.close();
  }
  // 2. Teacher: signal sent only while active; idle and hidden do not count; false stops it; notice shown.
  {
    const state={hbFalse:false};
    const {context,page}=await newPage('teacher',state,{viewport:{width:1320,height:950}});
    await page.clock.install(); await page.goto(url); await page.locator('#bmcSplash').waitFor({state:'detached'});
    const hb=()=>page.evaluate(()=>window.__calls.filter(c=>c[0]==='teacher_heartbeat'&&c[1].p_seconds>0).map(c=>c[1]));
    const opens=()=>page.evaluate(()=>window.__calls.filter(c=>c[0]==='teacher_heartbeat'&&c[1].p_seconds===0).length);
    assert.equal(await opens(),1,'one app-open call (captures a real sign-in once)');
    await page.mouse.move(100,100); await page.clock.runFor(61000);
    let c=await hb(); assert.equal(c.length,1); assert.equal(c[0].p_platform,'bookmyclass'); assert.ok(c[0].p_seconds>=55&&c[0].p_seconds<=60,'active minute '+c[0].p_seconds);
    await page.clock.runFor(180000); c=await hb();
    const idle=c.slice(1).reduce((a,x)=>a+x.p_seconds,0); assert.ok(idle<=60,'idle tab adds at most the 2 minute grace, got '+idle);
    const before=(await hb()).length; await page.clock.runFor(180000); assert.equal((await hb()).length,before,'fully idle tab sends nothing');
    await page.evaluate(()=>window.setTab('prof')); await page.getByText(/If the admin turns it on, the platform admin can see/).waitFor();
    await context.close();
  }
  {
    const {context,page}=await newPage('teacher',{hbFalse:true},{viewport:{width:1320,height:950}});
    await page.clock.install(); await page.goto(url); await page.locator('#bmcSplash').waitFor({state:'detached'});
    await page.mouse.move(100,100); await page.clock.runFor(61000); await page.mouse.move(200,200); await page.clock.runFor(200000);
    assert.equal((await page.evaluate(()=>window.__calls.filter(c=>c[0]==='teacher_heartbeat').length)),1,'only the app-open call is made, then it stops when tracking is off');
    await context.close();
  }
  {
    const {context,page}=await newPage('student',{},{viewport:{width:1320,height:950}});
    await page.clock.install(); await page.goto(url); await page.locator('#bmcSplash').waitFor({state:'detached'});
    await page.mouse.move(100,100); await page.clock.runFor(130000);
    assert.equal((await page.evaluate(()=>window.__calls.filter(c=>c[0]==='teacher_heartbeat').length)),0,'students never send it');
    await context.close();
  }
  assert.deepEqual(errors,[]);
  console.log('teacher activity browser: all checks passed');
} finally { await browser.close(); }
