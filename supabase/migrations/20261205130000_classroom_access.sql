-- Classroom access: per-teacher switch, trial credit, monthly allowance and a usage ledger.
-- Units are participant-minutes (Daily bills per person per minute): a 55 min lesson with 2 people = 110.
-- Everything is OFF by default. Writes go through the functions below; nobody can write the tables directly.

create table if not exists public.teacher_classroom (
  teacher_id uuid primary key references public.teachers(id) on delete cascade,
  enabled boolean not null default false,
  monthly_allowance_min integer check (monthly_allowance_min is null or monthly_allowance_min >= 0), -- null = unlimited (only the global brake applies)
  trial_granted_min integer not null default 0 check (trial_granted_min >= 0),
  trial_started_at timestamptz,
  request_more_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.teacher_classroom enable row level security;
drop policy if exists classroom_access_select on public.teacher_classroom;
create policy classroom_access_select on public.teacher_classroom for select to authenticated
  using (teacher_id = auth.uid() or public.is_admin());
revoke all on public.teacher_classroom from anon, authenticated;
grant select on public.teacher_classroom to authenticated;

create table if not exists public.classroom_sessions (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  booking_id uuid,
  room text not null,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  planned_min integer not null check (planned_min > 0),
  reserved_pm integer not null check (reserved_pm >= 0),
  trial_pm numeric not null default 0,
  allow_pm numeric not null default 0,
  actual_pm numeric,
  unlimited boolean not null default false,
  status text not null default 'open' check (status in ('open','settled')),
  settled_at timestamptz
);
create unique index if not exists classroom_sessions_one_open_room on public.classroom_sessions(room) where status = 'open';
create index if not exists classroom_sessions_teacher_month on public.classroom_sessions(teacher_id, started_at);
alter table public.classroom_sessions enable row level security;
drop policy if exists classroom_sessions_select on public.classroom_sessions;
create policy classroom_sessions_select on public.classroom_sessions for select to authenticated
  using (teacher_id = auth.uid() or public.is_admin());
revoke all on public.classroom_sessions from anon, authenticated;
grant select on public.classroom_sessions to authenticated;

-- Public mirror of the switch so booking pages and emails know who has the classroom. No quotas in it.
alter table public.teachers add column if not exists classroom_enabled boolean not null default false;
grant select (classroom_enabled) on public.teachers to anon, authenticated;

create or replace function public.tg_sync_classroom_enabled() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.teachers set classroom_enabled = new.enabled where id = new.teacher_id;
  return new;
end $$;
drop trigger if exists teacher_classroom_sync on public.teacher_classroom;
create trigger teacher_classroom_sync after insert or update of enabled on public.teacher_classroom
  for each row execute function public.tg_sync_classroom_enabled();

-- Balance of one teacher. Open sessions count at their reserved size, settled ones at actual use.
create or replace function public._classroom_balance(p_teacher uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare tc public.teacher_classroom; trial_used numeric; month_used numeric; mstart timestamptz;
begin
  select * into tc from public.teacher_classroom where teacher_id = p_teacher;
  if not found then
    return jsonb_build_object('enabled', false, 'unlimited', false, 'trial_granted', 0, 'trial_left', 0,
      'allowance', 0, 'allowance_left', 0, 'used_month', 0, 'trial_used_up', false, 'request_more_at', null);
  end if;
  mstart := date_trunc('month', now() at time zone 'UTC') at time zone 'UTC';
  select coalesce(sum(case when status = 'open' then trial_pm else least(trial_pm, coalesce(actual_pm, trial_pm)) end), 0)
    into trial_used from public.classroom_sessions where teacher_id = p_teacher;
  select coalesce(sum(case when status = 'open' then allow_pm else coalesce(actual_pm, allow_pm + trial_pm) - least(trial_pm, coalesce(actual_pm, trial_pm)) end), 0)
    into month_used from public.classroom_sessions where teacher_id = p_teacher and started_at >= mstart and not unlimited;
  return jsonb_build_object(
    'enabled', tc.enabled,
    'unlimited', tc.monthly_allowance_min is null,
    'trial_granted', tc.trial_granted_min,
    'trial_left', greatest(0, tc.trial_granted_min - trial_used),
    'allowance', tc.monthly_allowance_min,
    'allowance_left', case when tc.monthly_allowance_min is null then null else greatest(0, tc.monthly_allowance_min - month_used) end,
    'used_month', (select coalesce(sum(case when status = 'open' then reserved_pm else coalesce(actual_pm, reserved_pm) end), 0)
                   from public.classroom_sessions where teacher_id = p_teacher and started_at >= mstart),
    'trial_used_up', tc.trial_started_at is not null and greatest(0, tc.trial_granted_min - trial_used) <= 0,
    'trial_started_at', tc.trial_started_at,
    'request_more_at', tc.request_more_at);
end $$;
revoke all on function public._classroom_balance(uuid) from public, anon, authenticated;

-- What the signed-in teacher sees about their own classroom access.
create or replace function public.my_classroom() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not exists (select 1 from public.teachers where id = auth.uid()) then raise exception 'teacher only'; end if;
  return public._classroom_balance(auth.uid()) || jsonb_build_object('can_try', not exists
    (select 1 from public.teacher_classroom where teacher_id = auth.uid() and trial_started_at is not null));
end $$;
revoke all on function public.my_classroom() from public, anon;
grant execute on function public.my_classroom() to authenticated;

-- Try: one self-serve trial per teacher. 360 participant-minutes (3 hours teacher + 3 hours student).
create or replace function public.classroom_start_trial() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.teachers; tc public.teacher_classroom;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  select * into t from public.teachers where id = auth.uid();
  if not found or not coalesce(t.is_active, false) then raise exception 'teacher only'; end if;
  select * into tc from public.teacher_classroom where teacher_id = auth.uid() for update;
  if found and tc.trial_started_at is not null then raise exception 'trial already used'; end if;
  insert into public.teacher_classroom(teacher_id, enabled, monthly_allowance_min, trial_granted_min, trial_started_at, updated_by)
    values (auth.uid(), true, 0, 360, now(), auth.uid())
  on conflict (teacher_id) do update set enabled = true, trial_granted_min = 360, trial_started_at = now(), updated_at = now(), updated_by = auth.uid();
  insert into public.admin_audit_log(admin_id, action, target, detail) values (auth.uid(), 'classroom_trial_started', auth.uid(), '360 participant-minutes');
  return public._classroom_balance(auth.uid());
end $$;
revoke all on function public.classroom_start_trial() from public, anon;
grant execute on function public.classroom_start_trial() to authenticated;

-- "Ask for more": a teacher flags the admin. Once a day at most.
create or replace function public.classroom_request_more() returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not exists (select 1 from public.teacher_classroom where teacher_id = auth.uid()) then raise exception 'no classroom access yet'; end if;
  update public.teacher_classroom set request_more_at = now()
    where teacher_id = auth.uid() and (request_more_at is null or request_more_at < now() - interval '1 day');
  if found then
    insert into public.admin_audit_log(admin_id, action, target, detail) values (auth.uid(), 'classroom_request_more', auth.uid(), null);
  end if;
  return true;
end $$;
revoke all on function public.classroom_request_more() from public, anon;
grant execute on function public.classroom_request_more() to authenticated;

-- Admin: switch a teacher on or off and set the monthly allowance (null allowance = unlimited, only for the admin's own use).
create or replace function public.admin_set_classroom(p_teacher uuid, p_enabled boolean, p_allowance integer default 1800) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not public.is_admin() then raise exception 'admin access required'; end if;
  if not exists (select 1 from public.teachers where id = p_teacher) then raise exception 'teacher not found'; end if;
  if p_allowance is not null and p_allowance < 0 then raise exception 'bad allowance'; end if;
  insert into public.teacher_classroom(teacher_id, enabled, monthly_allowance_min, updated_by)
    values (p_teacher, coalesce(p_enabled, false), p_allowance, auth.uid())
  on conflict (teacher_id) do update set enabled = coalesce(p_enabled, false), monthly_allowance_min = p_allowance,
    request_more_at = null, updated_at = now(), updated_by = auth.uid();
  insert into public.admin_audit_log(admin_id, action, target, detail) values (auth.uid(),
    case when p_enabled then 'classroom_enabled' else 'classroom_disabled' end, p_teacher,
    case when p_allowance is null then 'unlimited' else p_allowance || ' participant-minutes a month' end);
  return public._classroom_balance(p_teacher);
end $$;
revoke all on function public.admin_set_classroom(uuid, boolean, integer) from public, anon;
grant execute on function public.admin_set_classroom(uuid, boolean, integer) to authenticated;

-- Admin overview: every teacher with switch, allowance, trial and usage.
create or replace function public.admin_classroom_overview() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare out jsonb;
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not public.is_admin() then raise exception 'admin access required'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('teacher_id', t.id, 'name', t.display_name, 'balance', public._classroom_balance(t.id)) order by t.display_name), '[]'::jsonb)
    into out from public.teachers t;
  return out;
end $$;
revoke all on function public.admin_classroom_overview() from public, anon;
grant execute on function public.admin_classroom_overview() to authenticated;

-- Video function only (service role): reserve minutes for one session, atomically.
create or replace function public.classroom_reserve(p_teacher uuid, p_booking uuid, p_room text, p_planned_min integer, p_expires timestamptz, p_need_pm integer) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare tc public.teacher_classroom; bal jsonb; tleft numeric; aleft numeric; tpm numeric; apm numeric; s public.classroom_sessions;
begin
  perform pg_advisory_xact_lock(hashtext('classroom:' || p_teacher::text));
  select * into tc from public.teacher_classroom where teacher_id = p_teacher;
  if not found or not tc.enabled then return jsonb_build_object('ok', false, 'reason', 'not_enabled'); end if;
  -- a reload during a lesson keeps its open session and charges nothing more
  select * into s from public.classroom_sessions where room = p_room and status = 'open' and expires_at > now();
  if found then return jsonb_build_object('ok', true, 'session_id', s.id, 'reused', true, 'balance', public._classroom_balance(p_teacher)); end if;
  -- an old open session of the same room is over: close it at its reservation
  update public.classroom_sessions set status = 'settled', settled_at = now() where room = p_room and status = 'open';
  bal := public._classroom_balance(p_teacher);
  if tc.monthly_allowance_min is null then
    insert into public.classroom_sessions(teacher_id, booking_id, room, expires_at, planned_min, reserved_pm, unlimited)
      values (p_teacher, p_booking, p_room, p_expires, p_planned_min, p_need_pm, true) returning * into s;
    return jsonb_build_object('ok', true, 'session_id', s.id, 'unlimited', true, 'balance', public._classroom_balance(p_teacher));
  end if;
  tleft := (bal->>'trial_left')::numeric; aleft := (bal->>'allowance_left')::numeric;
  if tleft + aleft < p_need_pm then
    return jsonb_build_object('ok', false, 'reason', 'insufficient', 'need', p_need_pm, 'left', tleft + aleft, 'balance', bal);
  end if;
  tpm := least(tleft, p_need_pm); apm := p_need_pm - tpm;
  insert into public.classroom_sessions(teacher_id, booking_id, room, expires_at, planned_min, reserved_pm, trial_pm, allow_pm)
    values (p_teacher, p_booking, p_room, p_expires, p_planned_min, p_need_pm, tpm, apm) returning * into s;
  return jsonb_build_object('ok', true, 'session_id', s.id, 'balance', public._classroom_balance(p_teacher));
end $$;
revoke all on function public.classroom_reserve(uuid, uuid, text, integer, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.classroom_reserve(uuid, uuid, text, integer, timestamptz, integer) to service_role;

-- Video function only: settle a session with the real participant-minutes from Daily (never more than reserved).
create or replace function public.classroom_settle(p_room text, p_actual_pm numeric) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.classroom_sessions set status = 'settled', settled_at = now(),
    actual_pm = least(greatest(coalesce(p_actual_pm, reserved_pm), 0), reserved_pm)
    where room = p_room and status = 'open';
  return found;
end $$;
revoke all on function public.classroom_settle(text, numeric) from public, anon, authenticated;
grant execute on function public.classroom_settle(text, numeric) to service_role;

-- Video function only: open sessions whose room has already expired (to settle against Daily).
create or replace function public.classroom_to_settle() returns table(room text, started_at timestamptz, expires_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select room, started_at, expires_at from public.classroom_sessions where status = 'open' and expires_at < now() - interval '2 minutes' order by started_at limit 50
$$;
revoke all on function public.classroom_to_settle() from public, anon, authenticated;
grant execute on function public.classroom_to_settle() to service_role;
