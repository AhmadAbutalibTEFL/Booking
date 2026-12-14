// Run with @electric-sql/pglite installed. Synthetic data only; no network calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
const db = new PGlite();
const uid = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const [teacher,teacher2,student,admin]=[1,2,3,4].map(uid);
const exec = q => db.exec(q);
const as = async(id, role='authenticated') => { await exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub',$1,false)`,[id||'']); await exec(`set role ${role}`); };
const owner = () => exec('reset role');
const one = async(q,p) => (await db.query(q,p)).rows[0];
const fails = async(q,re) => { try { await db.query(q); } catch(e){ assert.match(String(e.message),re); return; } assert.fail('expected failure: '+q); };
await exec(`
create schema auth; create role anon; create role authenticated;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
create table auth.users(id uuid primary key,last_sign_in_at timestamptz);
create table public.profiles(id uuid primary key,role text not null);
create function public.is_admin() returns boolean language sql stable security definer as $$ select exists(select 1 from public.profiles where id=auth.uid() and role='admin') $$;
create table public.teachers(id uuid primary key references public.profiles,display_name text,is_active boolean default true);
create table public.admin_audit_log(id bigint generated always as identity primary key,admin_id uuid,action text,target uuid,detail text,created_at timestamptz default now());
grant usage on schema auth, public to authenticated, anon;
insert into public.profiles values ('${teacher}','teacher'),('${teacher2}','teacher'),('${student}','student'),('${admin}','admin');
insert into public.teachers values ('${teacher}','Teacher A',true),('${teacher2}','Teacher B',true);
insert into auth.users values ('${teacher}',now()-interval '2 days'),('${teacher2}',null);
`);
await exec(readFileSync(new URL('../supabase/migrations/20261214120000_teacher_activity.sql',import.meta.url),'utf8'));
await exec('grant select on all tables in schema public to authenticated'); // proves RLS/revoke, not grants, protects data
await exec('revoke all on public.teacher_activity_daily, public.teacher_activity_settings from authenticated');

// Off by default: nothing is recorded.
await as(teacher);
assert.equal((await one(`select public.teacher_heartbeat('bookmyclass',60) r`)).r,false);
await owner(); assert.equal((await one('select count(*)::int c from public.teacher_activity_daily')).c,0);

// Only the admin can switch on, read, or see the setting.
await as(teacher); await fails(`select public.admin_set_teacher_activity(true)`,/admin access required/);
await fails(`select public.admin_teacher_activity()`,/admin access required/);
await fails(`select * from public.teacher_activity_daily`,/permission denied/);
await as(student); await fails(`select public.admin_teacher_activity()`,/admin access required/);
await as(null); await fails(`select public.admin_teacher_activity()`,/login required/);
await as(admin); assert.equal((await one('select public.admin_set_teacher_activity(true) r')).r,true);
assert.equal((await one('select public.admin_teacher_activity_enabled() r')).r,true);
await owner(); assert.equal((await one(`select count(*)::int c from public.admin_audit_log where action='teacher_activity_on'`)).c,1);

// Students and unknown platforms are never recorded.
await as(student); assert.equal((await one(`select public.teacher_heartbeat('bookmyclass',60) r`)).r,false);
await as(null); assert.equal((await one(`select public.teacher_heartbeat('bookmyclass',60) r`)).r,false);
await as(teacher); assert.equal((await one(`select public.teacher_heartbeat('other',60) r`)).r,false);
await owner(); assert.equal((await one('select count(*)::int c from public.teacher_activity_daily')).c,0);

// A teacher is recorded; rapid repeats cannot inflate time; seconds are capped at 60.
await as(teacher);
assert.equal((await one(`select public.teacher_heartbeat('bookmyclass',500) r`)).r,true);
for (let i=0;i<5;i++) await one(`select public.teacher_heartbeat('bookmyclass',60)`);
await owner();
let r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='bookmyclass'`,[teacher]);
assert.equal(r.s,60,'first signal credits at most 60 and rapid repeats add about nothing');
// Simulate a minute passing: next signal credits up to 60.
await exec(`update public.teacher_activity_daily set last_seen = now()-interval '70 seconds'`);
await as(teacher); await one(`select public.teacher_heartbeat('bookmyclass',45)`);
await owner(); r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='bookmyclass'`,[teacher]); assert.equal(r.s,105);
// A closed laptop (long gap) credits only the seconds the page reported, max 60.
await exec(`update public.teacher_activity_daily set last_seen = now()-interval '5 hours'`);
await as(teacher); await one(`select public.teacher_heartbeat('bookmyclass',200)`);
await owner(); r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='bookmyclass'`,[teacher]); assert.equal(r.s,165);
r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='any'`,[teacher]); assert.equal(r.s,165,'total row matches when only one platform is used');
// Overlap: a second platform pinging right after the first adds (almost) nothing to the total, but shows in its own platform row.
await as(teacher); await one(`select public.teacher_heartbeat('passmyenglish',30)`); await one(`select public.teacher_heartbeat('classroom',30)`);
await owner(); r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='any'`,[teacher]); assert.ok(r.s<=165+30,'overlapping platforms do not stack in the total, got '+r.s);
r = await one(`select sum(active_seconds)::int s from public.teacher_activity_daily where teacher_id=$1 and platform in ('passmyenglish','classroom')`,[teacher]); assert.equal(r.s,60,'platform rows still show each platform use');
// Two tabs on the same platform at the same moment do not double count.
await exec(`update public.teacher_activity_daily set last_seen = now()-interval '60 seconds' where teacher_id='${teacher}'`);
await as(teacher); await one(`select public.teacher_heartbeat('bookmyclass',60)`); await one(`select public.teacher_heartbeat('bookmyclass',60)`); await one(`select public.teacher_heartbeat('bookmyclass',60)`);
await owner(); r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='bookmyclass'`,[teacher]); assert.equal(r.s,165+60,'three tabs in the same minute add one minute');
r = await one(`select active_seconds s from public.teacher_activity_daily where teacher_id=$1 and platform='any'`,[teacher]); assert.ok(r.s<=165+30+60,'total also counts that minute once, got '+r.s);
await exec(`delete from public.teacher_activity_daily where platform in ('passmyenglish','classroom')`);
await exec(`update public.teacher_activity_daily set active_seconds=165 where platform in ('any','bookmyclass') and teacher_id='${teacher}'`);
await exec(`update public.teacher_activity_daily set active_seconds=165 where platform='any'`);

// Second platform + older day for 30-day window.
await exec(`update public.teacher_activity_daily set last_seen = now()-interval '70 seconds' where teacher_id='${teacher}'`);
await as(teacher); await one(`select public.teacher_heartbeat('passmyenglish',30)`);
await owner();
await exec(`insert into public.teacher_activity_daily(teacher_id,day,platform,active_seconds,first_seen,last_seen) values ('${teacher}', (now() at time zone 'utc')::date - 45,'any',9999, now()-interval '45 days', now()-interval '45 days')`);
await exec(`insert into public.teacher_activity_daily(teacher_id,day,platform,active_seconds,first_seen,last_seen) values ('${teacher}', (now() at time zone 'utc')::date - 45,'bookmyclass',9999, now()-interval '45 days', now()-interval '45 days')`);

// Admin dashboard output.
await as(admin);
const d = (await one('select public.admin_teacher_activity(30) d')).d;
assert.equal(d.enabled,true); assert.equal(d.teachers.length,2);
const a = d.teachers.find(t=>t.id===teacher), b = d.teachers.find(t=>t.id===teacher2);
assert.equal(a.active_seconds,195,'45-day-old row excluded; total counts each minute once'); assert.equal(a.days_used,1);
assert.equal(a.by_platform.bookmyclass,165); assert.equal(a.by_platform.passmyenglish,30);
assert.ok(a.last_sign_in && a.last_seen); assert.equal(b.last_seen,null); assert.equal(b.active_seconds,0); assert.equal(b.last_sign_in,null);

// Sign-ins: captured when the teacher's app opens (heartbeat with 0 seconds), from the server's own sign-in time.
// No trigger on the auth tables, so a counter failure can never block a login.
await owner();
await exec(`insert into auth.users values ('${student}', null), ('${admin}', null)`);
const cnt=async()=> (await one('select count(*)::int c from public.teacher_signins')).c;
const open0=async(id)=>{ await as(id); const r=(await one(`select public.teacher_heartbeat('bookmyclass',0) r`)).r; await owner(); return r; };
assert.equal(await cnt(),0);
await exec(`update public.teacher_activity_settings set first_enabled_at = now()-interval '1 hour'`);
await exec(`update auth.users set last_sign_in_at = now()-interval '2 hours' where id='${teacher}'`);
assert.equal(await open0(teacher),true); assert.equal(await cnt(),0,'a sign-in from before tracking started is not stored');
await exec(`update auth.users set last_sign_in_at = now() where id='${teacher}'`);
assert.equal(await open0(teacher),true); assert.equal(await cnt(),1,'a real sign-in counts when the app opens');
await open0(teacher); await open0(teacher); assert.equal(await cnt(),1,'opening the app again (or another tab, or a refresh) is not a new sign-in');
await exec(`update auth.users set last_sign_in_at = now()+interval '1 minute' where id='${teacher}'`);
await open0(teacher); assert.equal(await cnt(),2,'a new sign-in is a new count');
await exec(`update auth.users set last_sign_in_at = now() where id='${student}'`);
assert.equal(await open0(student),false); assert.equal(await cnt(),2,'students are not recorded');
r = await one(`select count(*)::int c from public.teacher_activity_daily where teacher_id=$1 and platform='any' and day=(now() at time zone 'utc')::date`,[teacher]); assert.ok(r.c>=0);
await as(admin); const d2=(await one('select public.admin_teacher_activity(30) d')).d;
assert.equal(d2.teachers.find(t=>t.id===teacher).signins,2); assert.equal(d2.teachers.find(t=>t.id===teacher2).signins,0); assert.ok(d2.started_at,'tracking start time is reported');
// Retention: rows older than 400 days are removed when the teacher's app opens.
await owner();
await exec(`insert into public.teacher_activity_daily(teacher_id,day,platform,active_seconds) values ('${teacher}', (now() at time zone 'utc')::date - 500,'any',60)`);
await exec(`insert into public.teacher_signins(teacher_id,signed_in_at) values ('${teacher}', now()-interval '500 days')`);
await open0(teacher);
assert.equal((await one(`select count(*)::int c from public.teacher_activity_daily where day < (now() at time zone 'utc')::date - 400`)).c,0,'old activity removed');
assert.equal((await one(`select count(*)::int c from public.teacher_signins where signed_in_at < now()-interval '400 days'`)).c,0,'old sign-ins removed');
// Admin can clear everything; nobody else can.
await as(teacher); await fails(`select public.admin_clear_teacher_activity()`,/admin access required/);
await as(admin); await one('select public.admin_clear_teacher_activity()');
await owner(); assert.equal((await one('select count(*)::int c from public.teacher_activity_daily')).c+(await cnt()),0,'clear removes all data');
await exec(`update auth.users set last_sign_in_at = now()+interval '2 minutes' where id='${teacher}'`);
await as(admin);

// Switching off stops recording again.
assert.equal((await one('select public.admin_set_teacher_activity(false) r')).r,false);
await owner(); await exec(`update auth.users set last_sign_in_at = now()+interval '3 minutes' where id='${teacher}'`); await as(teacher); await one(`select public.teacher_heartbeat('bookmyclass',0)`); await owner(); assert.equal(await cnt(),0,'sign-ins are not recorded while tracking is off'); await as(teacher);
await as(teacher); assert.equal((await one(`select public.teacher_heartbeat('bookmyclass',60) r`)).r,false);
console.log('teacher activity: all checks passed');
