// Offline browser smoke test. Install playwright-core, qrcode-generator@1.4.4,
// pngjs and jsqr beside this test. Use CHROME_BIN for the local Chromium binary.
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {chromium,devices} from 'playwright-core';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';
const require=createRequire(import.meta.url);
const dir=process.env.BMC_TEST_ARTIFACTS||'/tmp/bmc-record-check';
mkdirSync(dir,{recursive:true});
const url='https://record-fixture.test/';
const no='BMC-TR-1234567890ABCDEF1234567890ABCDEF';
const record={status:'valid',record_no:no,teacher:'Samira Al Noor',hours:54.5,lessons:74,first_lesson:'2025-09-05',issued_at:'2026-12-13T18:00:00Z',milestones:[10,25,50]};
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const logo=readFileSync(new URL('../icons/icon-512.png',import.meta.url));
const qrcode=readFileSync(require.resolve('qrcode-generator'),'utf8');
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
const errors=[];
const text=['This record is based on lessons marked attended in BookMyClass.','The QR verifies the record, not individual attendance.'];
const arabic=['يستند هذا السجلّ إلى الحصص المسجّلة حضورًا في BookMyClass.','يتحقّق رمز QR من السجلّ، لا من حضور كل حصة.'];
try {
  for(const [form,options] of [['desktop',{viewport:{width:1320,height:950}}],['phone',devices['iPhone 13']]]) {
    const context=await browser.newContext({...options,serviceWorkers:'block',colorScheme:'light'});
    await context.addInitScript(r=>{
      window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}},
        rpc:async (name,p)=>{if(name==='get_teaching_record' && p.p_record_no===r.record_no) return {data:r}; throw Error('Unexpected RPC '+name)}})};
    },record);
    await context.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.origin===new URL(url).origin && u.pathname==='/') return route.fulfill({body:html,contentType:'text/html'});
      if(u.pathname==='/icons/icon-512.png') return route.fulfill({body:logo,contentType:'image/png'});
      if(u.pathname.endsWith('/qrcode.js')) return route.fulfill({body:qrcode,contentType:'application/javascript'});
      if(u.pathname.endsWith('/supabase.min.js')||u.pathname.endsWith('/confetti.browser.min.js')) return route.fulfill({body:'',contentType:'application/javascript'});
      return route.abort();
    });
    const page=await context.newPage(); page.on('pageerror',e=>errors.push(e.message));
    await page.goto(url+'?record='+no);
    await page.getByText(text[0]).waitFor();
    await page.locator('#bmcSplash').waitFor({state:'detached'});
    assert.match(await page.locator('#app').innerText(),/The QR verifies the record, not individual attendance\./);
    assert.equal(await page.evaluate(()=>S.user),null);
    await page.screenshot({path:`${dir}/verifier-${form}-en.png`,fullPage:true});
    await page.evaluate(()=>window.setLang('ar'));
    await page.getByText(arabic[0]).waitFor();
    assert.ok((await page.locator('#app').innerText()).includes(arabic[1]));
    assert.equal(await page.locator('html').getAttribute('dir'),'rtl');
    await page.screenshot({path:`${dir}/verifier-${form}-ar.png`,fullPage:true});
    await context.close();
  }
  const context=await browser.newContext({viewport:{width:1320,height:950},serviceWorkers:'block'});
  await context.addInitScript(()=>{window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:null}}),onAuthStateChange:()=>{}}})}});
  await context.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===new URL(url).origin && u.pathname==='/') return route.fulfill({body:html,contentType:'text/html'});
    if(u.pathname==='/icons/icon-512.png') return route.fulfill({body:logo,contentType:'image/png'});
    if(u.pathname.endsWith('/qrcode.js')) return route.fulfill({body:qrcode,contentType:'application/javascript'});
    return route.abort();
  });
  const page=await context.newPage(); page.on('pageerror',e=>errors.push(e.message));
  await page.goto(url);
  await page.waitForFunction(()=>S.ready);
  for(const locale of ['en','ar']) {
    await page.evaluate(({locale,record})=>{
      lang=locale;document.documentElement.lang=locale;document.documentElement.dir=locale==='ar'?'rtl':'ltr';
      S.ms={};S.msRecs=[record];S.certView=record.record_no;document.querySelector('#app').innerHTML=certView();
    },{locale,record});
    assert.equal(await page.locator('.ct-qr a').first().getAttribute('href'),url+'?record='+no);
    const body=await page.locator('.ct-sheet').innerText();
    assert.doesNotMatch(body,/teacher-reported|بحسب تسجيل المعلم/);
    assert.match(body,locale==='en'?/74 lessons marked attended/:/74 حصة مسجّلة حضورًا/);
    assert.match(body,locale==='en'?/not an accredited certificate/:/ليس شهادة معتمدة/);
    const pdf=`${dir}/teaching-record-${locale}.pdf`;
    await page.pdf({path:pdf,format:'A4',printBackground:true});
    assert.match(execFileSync('pdfinfo',[pdf],{encoding:'utf8'}),/^Pages:\s+1$/m);
    if(locale==='en') {
      const printed=execFileSync('pdftotext',[pdf,'-'],{encoding:'utf8'});
      assert.match(printed,/74 lessons marked attended/); assert.doesNotMatch(printed,/teacher-reported/);
    }
    const parsed=JSON.parse(execFileSync('qpdf',['--json',pdf],{encoding:'utf8'}));
    const objects=parsed.objects||parsed.qpdf.at(-1);
    const links=Object.values(objects).map(o=>o?.value||o).filter(v=>v?.['/Subtype']==='/Link');
    assert.ok(links.some(v=>v['/A']?.['/URI']?.replace(/^u:/,'')===url+'?record='+no),'clickable PDF URI');
    const image=`${dir}/teaching-record-${locale}`;
    execFileSync('pdftoppm',['-r','200','-singlefile','-png',pdf,image]);
    const png=PNG.sync.read(readFileSync(image+'.png'));
    assert.equal(jsQR(new Uint8ClampedArray(png.data),png.width,png.height)?.data,url+'?record='+no,'decode QR from rendered PDF');
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: EN/AR; signed-out desktop/phone verifier; one-page PDF, QR decode and clickable URI in both languages');
} finally { await browser.close(); }
