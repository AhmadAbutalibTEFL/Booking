-- NOT APPLIED. Proposed by PR "Teaching milestones, shareable Teaching Records".
-- Run only after the owner says go.
--
-- WHY THIS IS SEPARATE: the owner has not yet decided what a shareable Teaching
-- Record may claim (teacher-reported totals vs independently confirmed lessons),
-- and the student-confirmation scope is not settled. Until then this file must not
-- run: it creates the public issuance/verification path and a new student write RPC.
-- The core milestones tab works without it; the record card shows a "not set up yet"
-- state while these functions are missing.
--
-- Contents:
--   3) Teaching Records: opt-in, revocable, immutable snapshots + public verification
--   4) Post-lesson student confirmation (columns + one-tap student RPC)

-- ---------------------------------------------------------------------------
-- 3) Teaching Records (opt-in sharing, revocable, immutable snapshots)
-- ---------------------------------------------------------------------------
create table if not exists public.teaching_records (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  record_no text not null unique,
  issued_at timestamptz not null default now(),
  revoked_at timestamptz,
  superseded_at timestamptz,
  superseded_by text,
  hours numeric not null,
  lessons integer not null,
  first_lesson date,
  last_lesson date,
  milestones integer[] not null default '{}',
  method text not null default 'teacher_reported_v1'
);
alter table public.teaching_records enable row level security;
-- No public select: verification goes through get_teaching_record() below, which
-- returns only the snapshot fields. Teachers read their own rows.
create policy teaching_records_owner_select on public.teaching_records
  for select to authenticated using (teacher_id = auth.uid() or public.is_admin());

create or replace function public.issue_teaching_record()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare v_teacher uuid := auth.uid();
  v_tot jsonb; v_no text; v_seq int; v_old text; v_row public.teaching_records;
begin
  if v_teacher is null then raise exception 'login required'; end if;
  if not exists (select 1 from public.teachers t where t.id = v_teacher) then raise exception 'not a teacher'; end if;

  v_tot := public.get_teaching_totals();
  if coalesce((v_tot->>'lessons')::int, 0) = 0 then raise exception 'no attended lessons yet'; end if;

  -- re-issue supersedes the previous active record: the old ID keeps pointing to its
  -- own immutable snapshot and names its replacement, so a shared PDF never changes
  -- silently and always matches its verification page
  select record_no into v_old from public.teaching_records
   where teacher_id = v_teacher and revoked_at is null and superseded_at is null;

  select count(*) + 1 into v_seq from public.teaching_records;
  v_no := 'BMC-TR-' || to_char(now(), 'YYYY') || '-' || lpad(v_seq::text, 4, '0');

  insert into public.teaching_records(teacher_id, record_no, hours, lessons, first_lesson, last_lesson, milestones)
  values (v_teacher, v_no,
          (v_tot->>'hours')::numeric, (v_tot->>'lessons')::int,
          nullif(v_tot->>'first_lesson', '')::date, nullif(v_tot->>'last_lesson', '')::date,
          coalesce((select array_agg((x->>'hours')::int) from jsonb_array_elements(v_tot->'milestones') x where (x->>'reached')::boolean), '{}'::int[]))
  returning * into v_row;

  if v_old is not null then
    update public.teaching_records set superseded_at = now(), superseded_by = v_no
     where teacher_id = v_teacher and record_no = v_old;
  end if;

  return jsonb_build_object('record_no', v_row.record_no, 'issued_at', v_row.issued_at,
                            'hours', v_row.hours, 'lessons', v_row.lessons,
                            'first_lesson', v_row.first_lesson, 'last_lesson', v_row.last_lesson,
                            'milestones', to_jsonb(v_row.milestones), 'superseded', v_old);
end $function$;

create or replace function public.revoke_teaching_record(p_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare v_row public.teaching_records;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  select * into v_row from public.teaching_records where id = p_id for update;
  if v_row.id is null then raise exception 'record not found'; end if;
  if v_row.teacher_id <> auth.uid() and not public.is_admin() then raise exception 'not allowed'; end if;
  update public.teaching_records set revoked_at = now() where id = p_id;
  return jsonb_build_object('record_no', v_row.record_no, 'revoked', true);
end $function$;

create or replace function public.get_my_teaching_records()
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare v_teacher uuid := auth.uid();
begin
  if v_teacher is null then raise exception 'login required'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', r.id, 'record_no', r.record_no, 'issued_at', r.issued_at,
      'revoked', r.revoked_at is not null, 'superseded', r.superseded_at is not null,
      'superseded_by', r.superseded_by, 'hours', r.hours, 'lessons', r.lessons,
      'first_lesson', r.first_lesson, 'last_lesson', r.last_lesson,
      'milestones', to_jsonb(r.milestones)) order by r.issued_at desc)
    from public.teaching_records r where r.teacher_id = v_teacher), '[]'::jsonb);
end $function$;

-- Public verification by record number. Callable signed-out: returns ONLY the snapshot
-- a verifier needs. No student data, no earnings, no contact details.
create or replace function public.get_teaching_record(p_record_no text)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare v_row public.teaching_records; v_name text;
begin
  select * into v_row from public.teaching_records where record_no = upper(trim(p_record_no));
  if v_row.id is null then return jsonb_build_object('status', 'not_found'); end if;
  if v_row.revoked_at is not null then return jsonb_build_object('status', 'revoked', 'record_no', v_row.record_no); end if;
  if v_row.superseded_at is not null then
    return jsonb_build_object('status', 'superseded', 'record_no', v_row.record_no, 'current', v_row.superseded_by,
                              'hours', v_row.hours, 'lessons', v_row.lessons, 'issued_at', v_row.issued_at);
  end if;
  select coalesce(t.display_name, p.full_name, 'Teacher') into v_name
    from public.teachers t left join public.profiles p on p.id = t.id where t.id = v_row.teacher_id;
  return jsonb_build_object('status', 'valid', 'record_no', v_row.record_no, 'teacher', v_name,
                            'hours', v_row.hours, 'lessons', v_row.lessons,
                            'first_lesson', v_row.first_lesson, 'last_lesson', v_row.last_lesson,
                            'milestones', to_jsonb(v_row.milestones), 'issued_at', v_row.issued_at,
                            'method', v_row.method);
end $function$;

-- ---------------------------------------------------------------------------
-- 4) Post-lesson student confirmation (STAGED: nothing reads this for records yet)
-- ---------------------------------------------------------------------------
alter table public.bookings add column if not exists attendance_confirmed_at timestamptz;
alter table public.bookings add column if not exists attendance_disputed_at timestamptz;

create or replace function public.student_confirm_attendance(p_booking uuid, p_confirmed boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare b public.bookings;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then raise exception 'booking not found'; end if;
  if b.booker_id <> auth.uid() or b.booker_id = b.teacher_id then raise exception 'not allowed'; end if;
  if b.attendance <> 'attended' then raise exception 'lesson not marked attended'; end if;
  update public.bookings
     set attendance_confirmed_at = case when p_confirmed then now() else null end,
         attendance_disputed_at = case when p_confirmed then null else now() end
   where id = p_booking;
  return jsonb_build_object('booking_id', p_booking, 'confirmed', p_confirmed);
end $function$;
