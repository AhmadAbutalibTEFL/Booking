// Offline test: npm install --no-save playwright-core; node tests/same-day-warning-browser.mjs
// Routes every request to local data or aborts it. No real users or bookings.
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright-core';
const url='https://same-day-fixture.test/?t=sample';
const root=new URL('../',import.meta.url);
const html=readFileSync(new URL('index.html',root),'utf8');
const logo=readFileSync(new URL('icons/icon-512.png',root));
const dir=process.env.BMC_TEST_ARTIFACTS||'/tmp/bmc-same-day-test'; mkdirSync(dir,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
const errors=[];

const teacher={id:'sample-teacher',slug:'sample',display_name:'Demo Teacher',timezone:'Asia/Riyadh',is_active:true,on_the_spot_booking:true};
const types=[{id:'short',name:'General English',name_ar:'لغة إنجليزية',duration_min:25,buffer_min:5,is_active:true},{id:'long',name:'General English',name_ar:'لغة إنجليزية',duration_min:50,buffer_min:10,is_active:true}];
const at=(iso)=>Date.parse(iso);
const student={id:'sample-student',email:'student@example.test',user_metadata:{full_name:'Sample Student'}};

// One lesson already on Monday 28 Dec at 15:00, booked by the student on 20 Dec.
const own={id:'mine1',student_name:'Sample Student',starts_at:'2026-12-28T15:00:00+03:00',created_at:'2026-12-20T10:00:00+03:00',
  teacher_id:teacher.id,booker_id:student.id,booking_source:'self',linked_from_booker:null,session_type_id:'long',
  session_types:types[1],teachers:{display_name:teacher.display_name,slug:teacher.slug}};
// One lesson on Tuesday 29 Dec at 16:00 that the teacher booked for the student on 22 Dec.
const byTeacher={id:'mine2',student_name:'Sample Student',starts_at:'2026-12-29T16:00:00+03:00',created_at:'2026-12-22T09:30:00+03:00',
  teacher_id:teacher.id,booker_id:student.id,booking_source:'teacher',linked_from_booker:teacher.id,session_type_id:'long',
  session_types:types[1],teachers:{display_name:teacher.display_name,slug:teacher.slug}};

const slots={'2026-12-28':[at('2026-12-28T18:00:00+03:00'),at('2026-12-28T19:00:00+03:00')],
  '2026-12-29':[at('2026-12-29T18:00:00+03:00')],
  '2026-12-30':[at('2026-12-30T18:00:00+03:00')]};

const wait=async(page,fn)=>page.waitForFunction(fn);

async function open(ctx,{rtl=false,mine=[own,byTeacher],slot,day}={}){
  const page=await ctx.newPage(); page.on('pageerror',err=>errors.push(err.message));
  await page.goto(url); await wait(page,()=>typeof S!=='undefined'&&S.ready);
  await page.evaluate(({teacher,types,student,mine,slots,slot,day,rtl})=>{
    lang=rtl?'ar':'en';
    Object.assign(S,{user:student,me:{role:'student',teacher:null},slug:teacher.slug,t:teacher,loaded:teacher.id,bad:false,
      types,ty:types[1],slots,day,slot,mine,dBk:[],minePast:[],rs:null,err:'',done:null,teacherBooking:false});
    render();
  },{teacher,types,student,mine,slots,slot,day,rtl});
  return page;
}

try {
  // --- 1. English, desktop: second lesson on a day that already has one
  {
    const ctx=await browser.newContext({viewport:{width:1100,height:1000},timezoneId:'Asia/Riyadh',colorScheme:'light',serviceWorkers:'block'});
    await ctx.addInitScript(()=>{
      const chain=new Proxy(()=>chain,{get(_,k){if(k==='then')return (yes,no)=>Promise.resolve({data:[],error:null}).then(yes,no);if(k==='maybeSingle'||k==='single')return async()=>({data:null,error:null});return ()=>chain;}});
      window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}},from:()=>chain,rpc:async()=>({data:[],error:null})})};
    });
    await ctx.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.href===url||u.origin+'/'+u.search===url)return route.fulfill({body:html,contentType:'text/html'});
      if(u.origin==='https://same-day-fixture.test'&&u.pathname.startsWith('/icons/'))return route.fulfill({body:logo,contentType:'image/png'});
      if(u.pathname==='/')return route.fulfill({body:html,contentType:'text/html'});
      return route.abort();
    });
    const page=await open(ctx,{slot:slots['2026-12-28'][0],day:'2026-12-28'});
    const card=page.locator('#bkDetails');
    await card.waitFor();
    const dup=card.locator('.dup');
    assert.equal(await dup.count(),1,'same-day notice shown');
    const text=await dup.innerText();
    assert.match(text,/You already have a lesson that day/);
    assert.match(text,/3:00 PM/,'existing lesson time');
    assert.match(text,/booked by you on Dec 20, 2026/);
    assert.match(text,/Do you want to confirm another lesson\?/);
    assert.equal((await card.locator('button.btn').innerText()).trim(),'Yes, book another lesson');
    assert.equal(await page.evaluate(()=>document.documentElement.dir),'ltr');
    await page.screenshot({path:`${dir}/dup-en-desktop.png`,fullPage:true});

    // the notice does not block booking: the confirm button still calls book()
    assert.equal(await card.locator('button.btn').getAttribute('onclick'),'book()');

    // --- 2. another day: no notice, normal button
    await page.evaluate(({slots})=>{S.slot=slots['2026-12-30'][0];S.day='2026-12-30';render()},{slots});
    assert.equal(await page.locator('#bkDetails .dup').count(),0,'no notice on a free day');
    assert.equal((await page.locator('#bkDetails button.btn').innerText()).trim(),'Confirm booking');
    await page.screenshot({path:`${dir}/dup-none-desktop.png`,fullPage:true});

    // --- 3. teacher-booked lesson is labelled as booked for the student by the teacher
    await page.evaluate(({slots})=>{S.slot=slots['2026-12-29'][0];S.day='2026-12-29';render()},{slots});
    const t=await page.locator('#bkDetails .dup').innerText();
    assert.match(t,/4:00 PM/);
    assert.match(t,/booked for you by the teacher on Dec 22, 2026/);
    await page.screenshot({path:`${dir}/dup-teacher-desktop.png`,fullPage:true});

    // --- 4. rescheduling the same lesson onto its own day must not warn about itself
    await page.evaluate(({slots,own})=>{S.rs={id:own.id,student_name:'Sample Student',starts_at:own.starts_at};S.slot=slots['2026-12-28'][0];S.day='2026-12-28';render()},{slots,own});
    assert.equal(await page.locator('#bkDetails .dup').count(),0,'the lesson being moved does not warn about itself');
    await ctx.close();
  }

  // --- 5. Arabic, phone: notice in Arabic, right-to-left
  {
    const ctx=await browser.newContext({viewport:{width:390,height:900},timezoneId:'Asia/Riyadh',colorScheme:'dark',serviceWorkers:'block'});
    await ctx.addInitScript(()=>{
      const chain=new Proxy(()=>chain,{get(_,k){if(k==='then')return (yes,no)=>Promise.resolve({data:[],error:null}).then(yes,no);if(k==='maybeSingle'||k==='single')return async()=>({data:null,error:null});return ()=>chain;}});
      window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}},from:()=>chain,rpc:async()=>({data:[],error:null})})};
    });
    await ctx.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.origin==='https://same-day-fixture.test'&&u.pathname.startsWith('/icons/'))return route.fulfill({body:logo,contentType:'image/png'});
      if(u.origin==='https://same-day-fixture.test')return route.fulfill({body:html,contentType:'text/html'});
      return route.abort();
    });
    const page=await open(ctx,{rtl:true,slot:slots['2026-12-28'][0],day:'2026-12-28'});
    await page.locator('#bkDetails .dup').waitFor();
    const text=await page.locator('#bkDetails .dup').innerText();
    assert.match(text,/لديك حصة محجوزة في هذا اليوم بالفعل/);
    assert.match(text,/حجزتها بنفسك يوم/);
    assert.match(text,/هل ترغب في تأكيد حصة أخرى؟/);
    assert.equal(await page.evaluate(()=>document.documentElement.dir),'rtl');
    assert.equal((await page.locator('#bkDetails button.btn').innerText()).trim(),'نعم، احجز حصة أخرى');
    await page.screenshot({path:`${dir}/dup-ar-phone.png`,fullPage:true});
    // the notice fits the phone width
    const box=await page.locator('#bkDetails .dup').boundingBox();
    assert.ok(box.x>=0&&box.x+box.width<=390+1,`notice inside the viewport (${box.x}..${box.x+box.width})`);
    await ctx.close();
  }

  assert.deepEqual(errors,[],`no page errors: ${errors.join(' | ')}`);
  console.log('same-day warning: all checks passed');
} finally {
  await browser.close();
}
