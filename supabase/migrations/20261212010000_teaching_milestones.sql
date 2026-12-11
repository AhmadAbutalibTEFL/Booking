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

-- Additive, inert columns for post-lesson student confirmation (the write RPC that
-- uses them stays staged in proposed_teaching_records.sql until the owner decides).
alter table public.bookings add column if not exists attendance_confirmed_at timestamptz;
alter table public.bookings add column if not exists attendance_disputed_at timestamptz;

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
  v_hours numeric; v_reached int; v_last int; v_new int[] := '{}'; v_m int;
begin
  if v_teacher is null then raise exception 'login required'; end if;
  if not exists (select 1 from public.teachers t where t.id = v_teacher) then raise exception 'not a teacher'; end if;

  v_hours := coalesce(((public.get_teaching_totals())->>'hours')::numeric, 0);
  select coalesce(max(x), 0) into v_reached from unnest(array[10, 25, 50, 100]) as x where v_hours >= x;

  insert into public.teaching_milestone_state(teacher_id, last_milestone)
  values (v_teacher, v_reached)
  on conflict (teacher_id) do nothing;
  if found then
    -- first call for this teacher: baseline stored, nothing notified (no backfill)
    return jsonb_build_object('reached', '[]'::jsonb, 'initialized', true, 'hours', v_hours);
  end if;

  select last_milestone into v_last from public.teaching_milestone_state where teacher_id = v_teacher;
  if v_reached > v_last then
    foreach v_m in array array[10, 25, 50, 100] loop
      if v_m > v_last and v_m <= v_reached then
        v_new := v_new || v_m;
        insert into public.notifications(user_id, kind, data)
        values (v_teacher, 'milestone_reached', jsonb_build_object('milestone', v_m, 'hours', v_hours));
      end if;
    end loop;
    update public.teaching_milestone_state set last_milestone = v_reached, updated_at = now() where teacher_id = v_teacher;
  end if;
  return jsonb_build_object('reached', to_jsonb(v_new), 'initialized', false, 'hours', v_hours);
end $function$;


-- Sections 3 and 4 (Teaching Records issuance/verification and post-lesson student
-- confirmation) are intentionally NOT in this migration. They live in
-- supabase/proposed_teaching_records.sql, marked NOT APPLIED, pending the owner's
-- decision on what shareable records may claim and on student confirmation scope.
