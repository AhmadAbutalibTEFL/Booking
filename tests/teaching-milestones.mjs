// Run with @electric-sql/pglite installed. Synthetic data only; no network calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
const read = p => readFileSync(new URL('../'+p,import.meta.url),'utf8');
const db = new PGlite();
const uid = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const [teacher,student,admin,other,guest,deletedAdmin]=[1,2,3,4,5,6].map(uid);
const exec = q => db.exec(q);
const row = async(q,params) => (await db.query(q,params)).rows[0];
const user = async(id, role='authenticated') => {
  await exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub',$1,false)`,[id||'']);
  await exec(`set role ${role}`);
};
const owner = () => exec('reset role');
await exec(`
create schema auth;
create role anon;
create role authenticated;
create role service_role;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
grant usage on schema auth to authenticated;
create table public.profiles(id uuid primary key,full_name text,role text not null,deleted_at timestamptz);
create function public.is_admin() returns boolean language sql stable security definer as $$ select exists(select 1 from public.profiles where id=auth.uid() and role='admin') $$;
create table public.teachers(id uuid primary key references public.profiles,display_name text);
create table public.bookings(id uuid primary key,teacher_id uuid not null references public.teachers,
 booker_id uuid references public.profiles,linked_from_booker uuid,booking_source text,starts_at timestamptz not null,ends_at timestamptz not null,
 status text not null default 'confirmed',attendance text,attendance_at timestamptz);
create table public.notifications(id bigint generated always as identity primary key,user_id uuid not null references public.profiles,
 kind text not null,booking_id uuid references public.bookings,data jsonb,
 constraint notifications_kind_check check(kind in ('booking_new','booking_cancelled','booking_changed')));
create table public.reward_events(user_id uuid,booking_id uuid,kind text,points integer,unique(user_id,booking_id,kind));
alter table public.notifications enable row level security;
create policy notif_own on public.notifications for select to authenticated using (user_id=auth.uid());
grant select on public.notifications to authenticated;
-- Mirror Supabase grants to make tests fail if a new table forgets to revoke access.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
insert into public.profiles values
 ('${teacher}','Teacher Account','teacher',null),('${student}','Student Account','student',null),('${admin}','Admin','admin',null),
 ('${other}','Other Teacher','teacher',null),('${guest}','Guest Account','student',null),('${deletedAdmin}','Deleted Admin','admin',now());
insert into public.teachers values ('${teacher}','Synthetic Teacher'),('${other}','Other Teacher');
insert into public.notifications(user_id,kind) values ('${teacher}','booking_new');`);
await exec(read('supabase/migrations/20261125130000_teacher_cancelled_attendance.sql'));
const add = async (n, who, booker, starts, hrs, attendance, source='self', from=null, status='confirmed') =>
 db.query(`insert into public.bookings(id,teacher_id,booker_id,starts_at,ends_at,attendance,booking_source,linked_from_booker,status)
  values ($1,$2,$3,now()+$4::interval,now()+$4::interval+$5::numeric*interval '1 hour',$6,$7,$8,$9)`,[uid(n),who,booker,starts,hrs,attendance,source,from,status]);
await add(101,teacher,student,'-10 days',9.5,'attended');
await add(102,teacher,student,'-9 days',0.49,null);
await add(103,teacher,student,'-8 days',0.01,null);
await add(104,teacher,null,'2 days',4,'attended');
await add(105,teacher,null,'-7 days',4,'no_show');
await add(106,teacher,null,'-7 days',4,'teacher_cancelled');
await add(107,teacher,null,'-7 days',4,'attended','self',null,'cancelled');
await add(108,other,student,'-12 days',27,'attended');
await add(109,other,student,'-11 days',1,null);
for (const n of [110,111,112,113,114,115]) await add(n,teacher,n===114?student:teacher,`${n-116} days`,0.5,null,'teacher',n===114?teacher:null);
await add(116,teacher,null,'-2 days -6 hours',0.5,null);
await exec(read('supabase/manual/teaching-milestones/20261212010000_teaching_milestones.sql'));
const count = async(kind) => Number((await row('select count(*) from public.notifications where kind=$1',[kind])).count);
const mark = (n, st='attended') => db.query('select public.mark_attendance($1,$2)',[uid(n),st]);
const totals = async() => (await row('select public.get_teaching_totals() v')).v;
const verify = async(no) => (await row('select public.get_teaching_record($1) v',[no])).v;
const my = async() => (await row('select public.get_my_teaching_records() v')).v;
const issue = async() => (await row('select public.issue_teaching_record() v')).v.record_no;
assert.equal(await count('milestone_reached'),0);
assert.equal(await count('teaching_review'),0);
await user(null,'anon');
await assert.rejects(row('select public.issue_teaching_record()'),/permission denied/);
await assert.rejects(row('select public.get_teaching_totals()'),/permission denied/);
await assert.rejects(row('select * from public.teaching_records'),/permission denied/);
await assert.rejects(row('select * from public.teaching_milestone_state'),/permission denied/);
assert.equal((await verify('BMC-TR-1234')).status,'not_found');
await user(student);
await assert.rejects(issue(),/teacher required/);
await assert.rejects(totals(),/teacher required/);
await assert.rejects(row('select public._bmc_teaching_totals($1)',[teacher]),/permission denied/);
await assert.rejects(row('select public.claim_teaching_milestone_email(1)'),/permission denied/);
assert.deepEqual(await my(),[]);
await user(other);
await mark(108,'no_show'); await mark(108);
await mark(109);
assert.equal(await count('milestone_reached'),0,'no historical backfill');
await user(teacher);
assert.deepEqual([(await totals()).lessons,(await totals()).hours],[1,9.5]);
await mark(102);
assert.equal((await totals()).hours,9.9);
assert.equal(await count('milestone_reached'),0,'do not round into a milestone');
await mark(103);
assert.equal(await count('milestone_reached'),1,'exact crossing, no client follow-up');
await mark(103); await mark(103,'no_show'); await mark(103);
assert.equal(await count('milestone_reached'),1,'do not re-notify after correction');
const noA=await issue();
assert.match(noA,/^BMC-TR-[A-F0-9]{32}$/);
const idA=(await my())[0].id;
assert.equal((await my())[0].teacher,'Synthetic Teacher');
assert.equal((await my())[0].hours,10);
await assert.rejects(row('select * from public.teaching_records'),/permission denied/);
await user(student);
await assert.rejects(row('select public.revoke_teaching_record($1)',[idA]),/record not found/);
await user(null,'anon');
const original=await verify(noA.toLowerCase());
assert.deepEqual(Object.keys(original).sort(),['first_lesson','hours','issued_at','last_lesson','lessons','method','milestones','record_no','status','teacher']);
assert.equal(original.method,'teacher_reported_v1');
assert.equal(original.lessons,3);
await user(teacher);
for (const n of [110,111,112,113]) await mark(n);
assert.equal((await totals()).lessons,7);
await owner();
assert.equal(await count('teaching_review'),0,'under threshold');
await user(teacher);
await mark(114); await mark(115); await mark(114,'no_show'); await mark(114);
assert.equal(await count('teaching_review'),0,'not visible to teacher');
await user(student); assert.equal(await count('teaching_review'),0,'not visible to student');
await user(deletedAdmin); assert.equal(await count('teaching_review'),0,'not addressed to deleted admins');
await user(admin);
assert.equal(await count('teaching_review'),1,'one private review in the same seven-day window');
assert.deepEqual((await row(`select data from public.notifications where kind='teaching_review'`)).data,
 {teacher_id:teacher,teacher_name:'Synthetic Teacher',count:5});
await owner();
await db.query(`update public.profiles set role='teacher' where id=$1`,[admin]);
await user(admin); assert.equal(await count('teaching_review'),0,'hidden if an admin is demoted');
await owner();
await db.query(`update public.profiles set role='admin' where id=$1`,[admin]);
// Legacy fixture for a shared teaching slot; view must count it once.
await db.query(`insert into public.bookings(id,teacher_id,booker_id,starts_at,ends_at,attendance,booking_source)
  select $1,teacher_id,$2,starts_at,ends_at,'attended','teacher' from public.bookings where id=$3`,[uid(118),teacher,uid(102)]);
await db.query(`update public.teachers set display_name='New Name' where id=$1`,[teacher]);
await user(teacher); await mark(116);  // unauthenticated guest booking: not a student-confirmation gate
assert.equal((await totals()).lessons,10);
assert.equal((await totals()).independent_hours,10);
const noB=await issue();
assert.notEqual(noA,noB);
assert.equal((await my()).filter(r=>!r.revoked&&!r.superseded).length,1);
assert.equal((await my()).find(r=>r.record_no===noB).teacher,'New Name');
const old=await verify(noA);
assert.deepEqual(old,{...original,status:'superseded'});
assert.equal(old.current,undefined,'old link does not disclose new link');
await row('select public.revoke_teaching_record($1)',[idA]);
await user(null,'anon');
assert.deepEqual(await verify(noA),{status:'revoked',record_no:noA});
assert.equal((await verify(noB)).lessons,10);
await owner();
const milestone=(await row(`select id from public.notifications where kind='milestone_reached'`)).id;
const flagged=(await row(`select id from public.notifications where kind='teaching_review'`)).id;
assert.equal(await count('booking_new'),1);
assert.equal(Number((await row('select count(*) from public.reward_events where user_id=$1 and kind=$2',[student,'attended'])).count),5);
await user(null,'service_role');
assert.equal((await row('select public.claim_teaching_milestone_email($1) v',[flagged])).v,false);
assert.equal((await row('select public.claim_teaching_milestone_email($1) v',[milestone])).v,true);
assert.equal((await row('select public.claim_teaching_milestone_email($1) v',[milestone])).v,false);
await owner(); await db.query(`update public.profiles set deleted_at=now() where id=$1`,[teacher]);
await user(null,'anon'); assert.equal((await verify(noB)).status,'revoked');
await db.close();
console.log('PASS: synthetic SQL migration, RLS/grants, totals, attendance/rewards, milestones, admin review, record lifecycle, and email claims');
