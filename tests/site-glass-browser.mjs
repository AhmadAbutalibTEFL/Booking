// Offline visual-system regression. npm install --no-save playwright-core; node tests/site-glass-browser.mjs
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright-core';
const origin='https://site-glass-fixture.test/';
const root=new URL('../',import.meta.url);
const files=new Map(['index.html','terms.html','privacy.html','offline.html','icons/icon-512.png','icons/icon-192.png'].map(p=>['/'+p,readFileSync(new URL(p,root))]));
files.set('/',files.get('/index.html'));
const dir=process.env.BMC_TEST_ARTIFACTS||'/tmp/bmc-site-glass'; mkdirSync(dir,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
const errors=[];
const teacher={id:'teacher-test',slug:'demo',display_name:'Demo Teacher',bio:'English lessons',photo_url:'',timezone:'Asia/Riyadh',is_active:true,on_the_spot_booking:true,meeting_url:'',whatsapp:'',min_notice_hours:2,currency:'SAR',classroom_enabled:false};
const type={id:'test-type',name:'Conversation',name_ar:'محادثة',duration_min:50,buffer_min:10,is_active:true};
const t0='2026-12-23T13:00:00.000Z', end='2026-12-23T13:50:00.000Z';
const lesson={id:'demo-lesson',student_name:'Sample Student',starts_at:t0,ends_at:end,blocked_until:end,session_type_id:type.id,session_types:type,status:'confirmed',teacher_id:teacher.id,teachers:teacher,profiles:null,booker_id:teacher.id,contact_phone:''};
const record={status:'valid',record_no:'BMC-TR-DEMO',teacher:teacher.display_name,hours:12,lessons:14,first_lesson:'2026-10-02',issued_at:'2026-12-24',milestones:[]};
const teacherViews=['link','calendar','history','stats','credits','income','hours','types','notif','me','rank','mine','prof'];
const studentViews=['mine','sched','notif','me','acct'];
const adminViews=['admin','notif','me','mine','inv'];
const marker={teacher:{link:'#lk',calendar:'.bmc-schedule',history:'#h_list',stats:'.st-ch',credits:'.cr-list',income:'.inc-per',hours:'#weeklyHoursFields',types:'input[id^=ty-n-]',notif:'.main h2',me:'.main h2',rank:'.main h2',mine:'.main h2',prof:'#payCard'},student:{mine:'.nx',sched:'.tt2-col',notif:'.main h2',me:'.main h2',acct:'.main h2'},admin:{admin:'#adminTeacherDirectory',notif:'.main h2',me:'.main h2',mine:'.main h2',inv:'.main h2'}};
const widths=[['desktop',1440,900],['phone',390,844],['narrow',320,760],['landscape',844,390]];
const matrices=widths.flatMap(([label,width,height])=>['en','ar'].flatMap(locale=>['light','dark'].map(mode=>({label,width,height,locale,mode}))));
async function test({label,width,height,locale,mode}){
  const name=`${label}-${locale}-${mode}`, reduce=label==='narrow';
  const context=await browser.newContext({viewport:{width,height},locale:locale==='ar'?'ar-SA':'en-GB',timezoneId:'Asia/Riyadh',colorScheme:mode,reducedMotion:reduce?'reduce':'no-preference',serviceWorkers:'block'});
  try{
  await context.addInitScript(({record})=>{
    window.motion=[];
    const animate=Element.prototype.animate;
    Element.prototype.animate=function(frames,options){if(options?.id) motion.push(options.id);return animate.call(this,frames,options);};
    const stub=new Proxy(()=>stub,{get(_,k){if(k==='then')return (yes,no)=>Promise.resolve({data:[],error:null}).then(yes,no);if(k==='maybeSingle'||k==='single')return async()=>({data:null,error:null});return ()=>stub;}});
    window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}},from:()=>stub,
      rpc:async(name)=>({data:name==='get_teaching_record'?record:null,error:null})})};
  },{record});
  await context.route('**/*',route=>{
    const u=new URL(route.request().url()); assert.ok(!['POST','PATCH','PUT','DELETE'].includes(route.request().method()),'fixture must not send writes');
    const body=u.origin===new URL(origin).origin&&files.get(u.pathname);
    return body?route.fulfill({body,contentType:u.pathname.endsWith('.png')?'image/png':'text/html'}):route.abort();
  });
  const page=await context.newPage(); page.on('pageerror',e=>errors.push(`${name}: ${e.message}`));
  await page.clock.setFixedTime(new Date('2026-12-23T11:00:00.000Z'));
  await page.goto(origin); await page.waitForFunction(()=>S.ready); await page.locator('#bmcSplash').waitFor({state:'detached'});
  const screenshots=new Set(['desktop-en-light-landing','desktop-en-light-teacher-stats','desktop-ar-dark-teacher-credits','phone-en-dark-student-mine','phone-ar-light-booking','landscape-en-dark-teacher-calendar','narrow-ar-dark-student-acct','phone-ar-dark-teacher-hours','desktop-en-dark-admin-admin','desktop-en-dark-teacher-prof','phone-en-dark-privacy.html']);
  async function surface(screen,selector='#app .card:not(.err),#app .nx'){
    await page.evaluate(()=>Promise.allSettled(document.getAnimations().filter(a=>a.id.startsWith('bmc-brand')||a.effect?.target?.classList?.contains('tabin')).map(a=>a.finished)));
    const info=await page.evaluate(sel=>{
      const el=[...document.querySelectorAll(sel)].find(el=>el.getBoundingClientRect().width>0);
      const app=document.querySelector('#app');
      return {exists:!!el,glass:el?getComputedStyle(el).backgroundImage:'',scroll:Math.max(document.documentElement.scrollWidth,document.body.scrollWidth),width:document.documentElement.clientWidth,
        appW:app?app.scrollWidth-app.clientWidth:0};
    },selector);
    assert.ok(info.exists,`${name} ${screen}: main surface present`);
    assert.match(info.glass,/linear-gradient/,`${name} ${screen}: glass surface applied`);
    assert.ok(info.scroll<=info.width+1&&info.appW<=2,`${name} ${screen}: no page overflow ${JSON.stringify(info)}`);
    if(screenshots.has(`${name}-${screen}`)) await page.screenshot({path:`${dir}/${name}-${screen}.png`});
  }
  assert.equal(await page.locator('html').getAttribute('lang'),locale);
  assert.equal(await page.locator('html').getAttribute('dir'),locale==='ar'?'rtl':'ltr');
  assert.equal(await page.locator('html').getAttribute('data-theme'),null);
  await surface('landing');
  await page.evaluate(({teacher,type,lesson,locale})=>{
    ls.set('wnSeen',WN_VER);
    const user={id:teacher.id,email:'demo@example.test',user_metadata:{full_name:'Demo Teacher'}};
    window.siteFixture={teacher,type,lesson,user};
    Object.assign(S,{user,me:{role:'teacher',teacher},tab:'link',dTypes:[type],dRules:[],dBk:[lesson],hist:[{...lesson,attendance:'attended'}],
      wk:Object.fromEntries(Array.from({length:7},(_,i)=>[i,[['14:00','20:00']]])), ttKey:locale==='ar'?'2026-12-20':'2026-12-21',
      pastKey:'ok',past:[],pay:{price:80,bk:new Map(),modes:{},terms:{},names:[]},inc:{lessons:[],received:[]},
      cr:{students:[{key:'demo',name:'Sample Student',used:2,total:5,remaining:3,pending:1,uncovered:0}]},
      notifs:[],notifLoaded:true,nFetch:true,lb:{rows:[],me:{visible:true}},rw:{profile:{},items:[],badges:[],level:1,points:25,earned:25,level_floor:0,level_next:100,stats:{streak_weeks:1},recent:[]},ms:{hours:6,lessons:8,milestones:[]},msRecs:[],cls:{enabled:false,can_try:false},
      mine:[lesson],minePast:[],invites:[],adminData:{stats:{},teachers:[teacher]},taData:{enabled:false}});
    render();
  },{teacher,type,lesson,locale});
  for(const [role,views] of [['teacher',teacherViews],['student',studentViews],['admin',adminViews]]){
    for(const tab of views){
      // The real shell accepts all of these tabs. Seed the view state without calling mutation endpoints.
      await page.evaluate(({role,tab})=>{
        S.me={role,...(role==='teacher'?{teacher:siteFixture.teacher}:{})}; S.tab=tab; render();
      },{role,tab});
      assert.equal(await page.locator('.side-i[aria-current="page"] .brand-rail-selection').count(),1,`${name} ${role}/${tab} current item`);
      assert.equal(await page.locator(marker[role][tab]).first().count(),1,`${name} ${role}/${tab} content`);
      await surface(`${role}-${tab}`);
    }
  }
  await page.evaluate(()=>{S.me={role:'student'};S.tab='mine';render();});
  const contrast=await page.evaluate(()=>{
    const card=document.querySelector('.nx'), canvas=document.createElement('canvas'), ctx=canvas.getContext('2d');
    const c=getComputedStyle(card).getPropertyValue('--sc-student-glow');
    ctx.fillStyle=c; ctx.fillRect(0,0,1,1);
    const rgb=ctx.getImageData(0,0,1,1).data;
    const y=[.2126,.7152,.0722].reduce((sum,w,i)=>{const s=rgb[i]/255;return sum+w*(s<=.04045?s/12.92:((s+.055)/1.055)**2.4);},0);
    return 1.05/(y+.05);
  });
  assert.ok(contrast>=4.5,`white student text contrast ${contrast}`);
  if(width<=820){
    await page.evaluate(()=>{motion.length=0;});
    await page.locator('.btm button[onclick*="sched"]').click();
    assert.equal(await page.evaluate(()=>S.tab),'sched');
    assert.equal(await page.evaluate(()=>motion.includes('bmc-brand-dock')),!reduce);
  }
  await page.evaluate(()=>{S.me={role:'teacher',teacher:siteFixture.teacher};S.tab='link';motion.length=0;render();});
  await page.evaluate(()=>{motion.length=0;S.tab='types';render();});
  assert.equal(await page.evaluate(()=>motion.includes('bmc-brand-card')),!reduce);
  if(width===1440) assert.equal(await page.evaluate(()=>motion.includes('bmc-brand-rail-selection')),true);
  await page.evaluate(()=>{motion.length=0;render();});
  assert.equal(await page.evaluate(()=>motion.includes('bmc-brand-card')),false,'refresh is not a route change');
  await page.evaluate(()=>{motion.length=0;openDanger('self');});
  assert.equal(await page.locator('#modalRoot [role=dialog]').count(),1);
  await surface('account-dialog','#modalRoot .modal');
  assert.equal(await page.evaluate(()=>motion.includes('bmc-brand-dialog')),!reduce);
  await page.keyboard.press('Escape'); assert.equal(await page.locator('#modalRoot [role=dialog]').count(),0);
  await page.evaluate(()=>{motion.length=0;toggleBell();}); await surface('notification-panel','.npanel');
  assert.equal(await page.evaluate(()=>motion.includes('bmc-brand-notifications')),!reduce);
  await page.keyboard.press('Escape'); assert.equal(await page.locator('.npanel').count(),0);
  await page.evaluate(()=>{S.me={role:'student'};S.reg=true;render();});
  assert.equal(await page.locator('#rn').count(),1); await surface('registration');
  await page.evaluate(()=>{const f=siteFixture; Object.assign(S,{reg:false,slug:f.teacher.slug,t:f.teacher,loaded:f.teacher.id,types:[f.type],ty:f.type,slots:{'2026-12-23':[Date.parse(f.lesson.starts_at)]},day:'2026-12-23',slot:Date.parse(f.lesson.starts_at)}); render();});
  assert.equal(await page.locator('#bkDetails').count(),1); await surface('booking');
  await page.evaluate(()=>{S.teacherBooking=true;render();}); await surface('teacher-booking');
  await page.evaluate(()=>{S.teacherBooking=false;S.rs=siteFixture.lesson;render();}); await surface('reschedule');
  await page.evaluate(()=>{S.rs=null;S.done={start:Date.parse(siteFixture.lesson.starts_at),type:siteFixture.type,t:siteFixture.teacher,name:'Sample Student'};render();}); await surface('confirmation');
  await page.evaluate(()=>{S.user=null;S.me=null;S.done=null;S.rs=null;render();}); await surface('signed-out-booking');
  await page.evaluate(()=>{S.slug=null;S.verify='BMC-TR-DEMO';render();}); await page.getByText(record.teacher,{exact:true}).waitFor(); await surface('record-verifier');
  for(const path of ['privacy.html','terms.html','offline.html']){
    await page.goto(origin+path);
    assert.equal(await page.locator('html').getAttribute('data-theme'),null);
    assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()),mode==='dark'?'#12142a':'#f3f5ff');
    await surface(path,path==='offline.html'?'.c':'.doc');
    assert.equal(await page.locator(path==='offline.html'?'.ar h1':'article h1').count(),1);
  }
  console.log(`PASS ${name}: ${teacherViews.length+studentViews.length+adminViews.length} dashboard views, public flows, dialogs and static pages`);
  } finally {await context.close();}
}
try{
  for(let i=0;i<matrices.length;i+=4) await Promise.all(matrices.slice(i,i+4).map(test));
  assert.deepEqual(errors,[]);
} finally {await browser.close();}
