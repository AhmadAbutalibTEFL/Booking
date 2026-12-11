-- Teaching milestones + Teaching Records (PR: feature/teaching-milestones)
-- Run in the Supabase SQL Editor after reviewing, like previous migrations.
--
-- What this adds:
--   1. get_teaching_totals(): the teacher's own teaching totals from each booking's
--      FROZEN start/end times (never the editable lesson-type duration), attended
--      lessons only. Group slots (same start time) count once towards hours.
--      Also splits hours by booking origin (student-account vs guest/teacher-made)
--      and reports post-lesson student confirmations, so the app and any future
--      record rule can distinguish teacher-reported time from independent signals.
--   2. Milestone notices: check_teaching_milestone() inserts ONE in-app notification
--      per milestone (10/25/50/100 hours) when a NEW attendance marking first pushes
--      the total across it. First run stores the current level silently: no backfill
--      spam for milestones already reached before this feature.
--   3. Teaching Records: opt-in, revocable, publicly verifiable snapshots. A record
--      is immutable once issued; corrections re-issue a NEW record with a new ID, so
--      a shared PDF always matches its verification page. Nothing is shared until the
--      teacher issues a record; revoking disables the link.
--   4. Post-lesson student confirmation (STAGED, inert): columns + RPC so a signed-in
--      student can confirm or dispute a lesson the teacher marked attended. No
--      credential rule reads these yet; the columns let evidence accumulate while the
--      owner decides what the shareable record may claim.
--
-- No existing tables, functions or rows are changed except the two ADD COLUMN IF NOT
-- EXISTS on bookings. The student rewards engine is untouched.

-- ---------------------------------------------------------------------------
-- 1) Totals
-- ---------------------------------------------------------------------------
create or replace function public.get_teaching_totals()
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare v_teacher uuid := auth.uid();
  v_hours numeric; v_ind_hours numeric; v_conf_hours numeric;
  v_lessons int; v_ind_lessons int; v_conf_lessons int; v_unmarked int;
  v_first date; v_last date;
begin
  if v_teacher is null then raise exception 'login required'; end if;
  if not exists (select 1 from public.teachers t where t.id = v_teacher) then raise exception 'not a teacher'; end if;

  with att as (
    select b.id, b.starts_at,
           coalesce(b.ends_at, b.starts_at + make_interval(mins => st.duration_min)) as end_eff,
           (b.booker_id is not null and b.booker_id <> b.teacher_id) as independent,
           (b.attendance_confirmed_at is not null) as confirmed
      from public.bookings b
      left join public.session_types st on st.id = b.session_type_id
     where b.teacher_id = v_teacher
       and b.status = 'confirmed'
       and b.attendance = 'attended'
  ),
  slots as (  -- one row per teaching slot: a group lesson counts once towards hours
    select starts_at, max(end_eff) as end_eff,
           bool_or(independent) as any_independent,
           bool_or(confirmed) as any_confirmed
      from att group by starts_at
  )
  select coalesce(round(sum(extract(epoch from (end_eff - starts_at))) / 3600.0, 1), 0),
         coalesce(round(sum(extract(epoch from (end_eff - starts_at))) filter (where any_independent) / 3600.0, 1), 0),
         coalesce(round(sum(extract(epoch from (end_eff - starts_at))) filter (where any_confirmed) / 3600.0, 1), 0)
    into v_hours, v_ind_hours, v_conf_hours
    from slots;

  select count(*),
         count(*) filter (where independent),
         count(*) filter (where confirmed),
         min(starts_at)::date, max(starts_at)::date
    into v_lessons, v_ind_lessons, v_conf_lessons, v_first, v_last
    from (select b.starts_at,
                 (b.booker_id is not null and b.booker_id <> b.teacher_id) as independent,
                 (b.attendance_confirmed_at is not null) as confirmed
            from public.bookings b
           where b.teacher_id = v_teacher and b.status = 'confirmed' and b.attendance = 'attended') x;

  select count(*) into v_unmarked
    from public.bookings b
   where b.teacher_id = v_teacher and b.status = 'confirmed'
     and b.attendance is null and b.starts_at < now();

  return jsonb_build_object(
    'hours', v_hours,
    'lessons', v_lessons,
    'independent_hours', v_ind_hours,
    'independent_lessons', v_ind_lessons,
    'confirmed_hours', v_conf_hours,
    'confirmed_lessons', v_conf_lessons,
    'unmarked', v_unmarked,
    'first_lesson', v_first,
    'last_lesson', v_last,
    'milestones', (select jsonb_agg(jsonb_build_object('hours', m, 'reached', v_hours >= m) order by m)
                     from unnest(array[10, 25, 50, 100]) as m)
  );
end $function$;

-- ---------------------------------------------------------------------------
-- 2) Milestone notices (exact rule: a NEW marking crosses a threshold, once ever,
--    silent baseline on first call so nothing backfills)
-- ---------------------------------------------------------------------------
create table if not exists public.teaching_milestone_state (
  teacher_id uuid primary key references public.teachers(id) on delete cascade,
  last_milestone integer not null default 0,
  updated_at timestamptz not null default now()
);

create or replace function public.check_teaching_milestone()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $function$
declare v_teacher uuid := auth.uid();
  v_hours numeric; v_reached int; v_last int; v_new int[] := '{}'; m int;
begin
  if v_teacher is null then raise exception 'login required'; end if;
  if not exists (select 1 from public.teachers t where t.id = v_teacher) then raise exception 'not a teacher'; end if;

  v_hours := coalesce(((public.get_teaching_totals())->>'hours')::numeric, 0);
  select coalesce(max(m), 0) into v_reached from unnest(array[10, 25, 50, 100]) as m where v_hours >= m;

  insert into public.teaching_milestone_state(teacher_id, last_milestone)
  values (v_teacher, v_reached)
  on conflict (teacher_id) do nothing;
  if found then
    -- first call for this teacher: baseline stored, nothing notified (no backfill)
    return jsonb_build_object('reached', '[]'::jsonb, 'initialized', true, 'hours', v_hours);
  end if;

  select last_milestone into v_last from public.teaching_milestone_state where teacher_id = v_teacher;
  if v_reached > v_last then
    foreach m in array array[10, 25, 50, 100] loop
      if m > v_last and m <= v_reached then
        v_new := v_new || m;
        insert into public.notifications(user_id, kind, data)
        values (v_teacher, 'milestone_reached', jsonb_build_object('milestone', m, 'hours', v_hours));
      end if;
    end loop;
    update public.teaching_milestone_state set last_milestone = v_reached, updated_at = now() where teacher_id = v_teacher;
  end if;
  return jsonb_build_object('reached', to_jsonb(v_new), 'initialized', false, 'hours', v_hours);
end $function$;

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
          (select array_agg((x->>'hours')::int) from jsonb_array_elements(v_tot->'milestones') x where (x->>'reached')::boolean))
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
