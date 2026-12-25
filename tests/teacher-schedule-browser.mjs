// Offline integration test: npm install --no-save playwright-core; node tests/teacher-schedule-browser.mjs
// Routes every request to local data or aborts it. No real users or bookings.
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright-core';
const url='https://schedule-fixture.test/';
const root=new URL('../',import.meta.url);
const html=readFileSync(new URL('index.html',root),'utf8');
const logo=readFileSync(new URL('icons/icon-512.png',root));
const dir=process.env.BMC_TEST_ARTIFACTS||'/tmp/bmc-schedule-test'; mkdirSync(dir,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
const errors=[];
const teacher={id:'sample-teacher',slug:'sample',display_name:'Demo Teacher',timezone:'Asia/Riyadh',is_active:true,on_the_spot_booking:true};
const types=[{id:'short',name:'General English',name_ar:'لغة إنجليزية',duration_min:25,buffer_min:5,is_active:true},{id:'long',name:'General English',name_ar:'لغة إنجليزية',duration_min:50,buffer_min:10,is_active:true}];
const start=(day,time)=>new Date(`2026-12-${day}T${time}:00+03:00`).toISOString();
const samples=[['21','14:30',1,'Alex Sample'],['22','16:00',1,'Jamie Sample'],['23','15:10',1,'Morgan Sample'],['23','17:30',0,'Robin Sample'],['23','18:30',1,'Sam Sample'],['24','18:00',1,'Alex Sample'],['25','19:00',1,'Jamie Sample'],['26','15:30',1,'Robin Sample']].map(([day,time,i,name],n)=>{
  const starts_at=start(day,time), end=new Date(Date.parse(starts_at)+types[i].duration_min*60000).toISOString();
  return {id:'case'+n,status:'confirmed',student_name:name,booker_id:teacher.id,profiles:null,session_type_id:types[i].id,session_types:types[i],starts_at,ends_at:end,blocked_until:end,contact_phone:''};
});
const wait=async(page,fn)=>page.waitForFunction(fn);
const animation=(page,id)=>page.waitForFunction(id=>window.__motion.includes(id),id,{timeout:1800});
try {
  for(const [label,width,height,rtl,colorScheme,reducedMotion] of [
    ['desktop',1440,900,false,'light','no-preference'], ['desktop-rtl',1440,900,true,'dark','no-preference'],
    ['phone',390,844,false,'dark','no-preference'], ['phone-rtl',390,844,true,'light','no-preference'],
    ['landscape',844,390,false,'dark','no-preference'],['landscape-rtl',844,390,true,'light','no-preference'],
    ['narrow',320,760,false,'light','reduce'],['narrow-rtl',320,760,true,'dark','reduce'],
  ]) {
    const ctx=await browser.newContext({viewport:{width,height},timezoneId:'Asia/Riyadh',colorScheme,reducedMotion,serviceWorkers:'block'});
    await ctx.addInitScript(()=>{
      window.__rpc=[]; window.__motion=[];
      const animate=Element.prototype.animate;
      Element.prototype.animate=function(frames,options){
        if(options?.id) window.__motion.push(options.id);
        return animate.call(this,frames,options);
      };
      const chain=new Proxy(()=>chain,{get(_,k){if(k==='then')return (yes,no)=>Promise.resolve({data:[],error:null}).then(yes,no);if(k==='maybeSingle'||k==='single')return async()=>({data:null,error:null});return ()=>chain;}});
      window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}},from:()=>chain,rpc:async(name,args)=>{window.__rpc.push([name,args]);return {data:[],error:null};}})};
    });
    await ctx.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.href===url)return route.fulfill({body:html,contentType:'text/html'});
      if(u.origin==='https://schedule-fixture.test'&&u.pathname.startsWith('/icons/'))return route.fulfill({body:logo,contentType:'image/png'});
      return route.abort();
    });
    const page=await ctx.newPage(); page.on('pageerror',err=>errors.push(`${label}: ${err.message}`));
    await page.clock.setFixedTime(new Date('2026-12-23T14:20:00+03:00'));
    await page.goto(url); await wait(page,()=>S.ready); await page.locator('#bmcSplash').waitFor({state:'detached'});
    await page.evaluate(({teacher,types,samples,rtl})=>{
      lang=rtl?'ar':'en'; ls.set('wnSeen',WN_VER);
      Object.assign(S,{user:{id:teacher.id,email:'sample@example.test',user_metadata:{full_name:'Demo Teacher'}},me:{teacher,role:'teacher'},
        tab:'calendar',dTypes:types,dBk:samples,dExc:[],wk:Object.fromEntries(Array.from({length:7},(_,i)=>[i,[['14:00','21:00']]])),
        ttKey:rtl?'2026-12-20':'2026-12-21',ttPast:[],ttOv:[],ttCancelled:[],pastKey:'ok',past:[],pay:{bk:new Map(),modes:{},terms:{},names:[]}});
      render();
    },{teacher,types,samples,rtl});
    const measure=()=>page.evaluate(()=>({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,columns:document.querySelectorAll('.teacher-week .tt2-col').length,
      grid:document.querySelector('.teacher-week .tt2')?.getBoundingClientRect().toJSON(),dock:document.querySelector('.shell-schedule .btm')?.getBoundingClientRect().toJSON()}));
    const menu=page.locator('.schedule-switch .chip');
    assert.equal(await page.locator('html').getAttribute('dir'),rtl?'rtl':'ltr');
    assert.equal(await page.locator('html').getAttribute('data-theme'),null,'system preference remains default');
    assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()),colorScheme==='dark'?'#12142a':'#f3f5ff');
    assert.equal(await menu.nth(1).getAttribute('aria-pressed'),'true');
    const fit=await measure(); assert.equal(fit.columns,7); assert.ok(fit.scroll<=fit.width+1,`${label}: no sideways document scroll (${fit.scroll} at ${fit.width})`);
    assert.ok(fit.grid.left>=0&&fit.grid.right<=width,`${label}: all seven columns fit`);
    if(width===844) assert.ok(fit.grid.bottom<=fit.dock.top,`${label}: grid bottom ${fit.grid.bottom}, dock top ${fit.dock.top}`);
    await page.screenshot({path:`${dir}/schedule-${label}-week.png`});
    if(width>=1200){
      const toggle=page.locator('.side-tg'); assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      const oldWidth=await page.locator('.shell-schedule .side').evaluate(el=>el.offsetWidth);
      await toggle.focus(); await page.keyboard.press('Enter');
      await animation(page,'bmc-schedule-rail');
      await wait(page,()=>!document.getAnimations().some(a=>a.id==='bmc-schedule-rail'));
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      assert.equal(await toggle.evaluate(el=>document.activeElement===el),true);
      assert.ok((await page.locator('.shell-schedule .side').evaluate(el=>el.offsetWidth))<oldWidth);
      await page.evaluate(()=>window.__motion=[]);
      await toggle.click(); await animation(page,'bmc-schedule-rail');
      await wait(page,()=>!document.getAnimations().some(a=>a.id==='bmc-schedule-rail'));
      assert.equal(await page.locator('.shell-schedule .side').evaluate(el=>el.offsetWidth),oldWidth);
    }
    if(width===844){
      const toggle=page.locator('.tt-fit-toggle'), column=page.locator('.tt2-col').first();
      const from=await column.evaluate(el=>el.offsetHeight);
      await toggle.click(); await animation(page,'bmc-schedule-height');
      await wait(page,()=>!document.getAnimations().some(a=>a.id==='bmc-schedule-height'));
      assert.ok((await column.evaluate(el=>el.offsetHeight))>from);
      await toggle.click(); await wait(page,()=>!document.getAnimations().some(a=>a.id==='bmc-schedule-height'));
      assert.equal(await column.evaluate(el=>el.offsetHeight),from);
    }
    await page.locator('#ttSearch').fill('Morgan');
    assert.equal(await page.locator('.tt2-b.hit').count(),1);
    assert.equal(await page.locator('.tt2-b.hit b').innerText(),'Morgan Sample');
    await page.locator('#ttSearch').clear();
    await page.locator('.tt2-c.available:not(.past)').first().click();
    await page.locator('.schedule-dialog [role=dialog]').waitFor();
    assert.equal(await page.evaluate(()=>S.modal.type),'slotMenu');
    await page.keyboard.press('Escape');
    await page.locator('.schedule-dialog').waitFor({state:'detached'});
    const booking=page.locator('.tt2-b[data-id="case2"]');
    await page.evaluate(()=>window.__motion=[]);
    await booking.focus(); await page.keyboard.press('Enter');
    await page.locator('.schedule-dialog [role=dialog]').waitFor();
    assert.match(await page.locator('.schedule-dialog [role=dialog]').innerText(),/Morgan Sample/);
    if(reducedMotion==='no-preference') await animation(page,'bmc-schedule-dialog');
    await page.keyboard.press('Escape'); await page.locator('.schedule-dialog').waitFor({state:'detached'});
    await page.evaluate(()=>window.__motion=[]);
    await menu.nth(0).focus(); await page.keyboard.press('Enter');
    assert.equal(await menu.nth(0).getAttribute('aria-pressed'),'true');
    assert.equal(await menu.nth(0).evaluate(el=>document.activeElement===el),true);
    if(reducedMotion==='no-preference'){
      await animation(page,'bmc-schedule-selector');
      if(height>400) await animation(page,'bmc-schedule-card');
    } else assert.equal(await page.evaluate(()=>window.__motion.some(id=>id.startsWith('bmc-schedule'))),false);
    await wait(page,()=>!document.getAnimations().some(a=>a.id.startsWith('bmc-schedule')));
    assert.equal(await page.locator('.calfree bdi').getAttribute('dir'),'ltr');
    assert.equal(await page.locator('.calbook.schedule-short').count(),1);
    let day=await measure(); assert.ok(day.scroll<=day.width+1,`${label}: day width (${day.scroll} at ${day.width})`);
    await page.screenshot({path:`${dir}/schedule-${label}-day.png`});
    // Rapid switches must land on the final user's selection.
    await page.evaluate(()=>{setCalMode('agenda');setCalMode('week');setCalMode('agenda')});
    assert.equal(await menu.nth(2).getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('.schedule-agenda .bk').count(),samples.length);
    assert.equal(await page.evaluate(()=>S.calMode),'agenda');
    await page.evaluate(()=>setTheme('dark')); assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await page.evaluate(()=>setTheme('light')); assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
    await page.evaluate(()=>setTheme('system')); assert.equal(await page.locator('html').getAttribute('data-theme'),null);
    await page.evaluate(()=>setTab('link')); assert.equal(await page.locator('.bmc-schedule,.shell-schedule,.schedule-rail-selection').count(),0);
    await page.evaluate(()=>{S.me={role:'student'};S.mine=[];setTab('sched');});
    assert.equal(await page.locator('.bmc-schedule,.shell-schedule,.schedule-selector').count(),0);
    assert.equal(await page.locator('.tt2-col').count(),7,'student schedule still renders');
    assert.equal(await page.evaluate(()=>__rpc.some(([name])=>/^(mark_|create_|cancel_|reschedule_|book_)/.test(name))),false);
    await ctx.close();
    console.log(`PASS ${label}: ${width}x${height} ${colorScheme}, ${rtl?'AR/RTL':'EN/LTR'}, ${reducedMotion}`);
  }
  assert.deepEqual(errors,[]);
} finally {await browser.close();}
