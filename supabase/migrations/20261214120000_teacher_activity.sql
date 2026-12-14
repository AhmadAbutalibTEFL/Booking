-- Teacher Activity (admin-only). Tracking is OFF until the admin turns it on.
-- Records only teachers (rows in public.teachers), never students or parents.
-- One row per teacher, day (UTC) and platform, plus an 'any' row that counts each minute once even when
-- several tabs or platforms are open together (the 'any' row is the total; platform rows may overlap).
-- Sign-ins are counted separately, from the server's own sign-in time, only while tracking is on.
-- No page names, no content, no IP.

create table if not exists public.teacher_activity_settings(
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  first_enabled_at timestamptz,
  updated_at timestamptz not null default now()
);
insert into public.teacher_activity_settings(id, enabled) values (true, false) on conflict (id) do nothing;

create table if not exists public.teacher_activity_daily(
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  day date not null,
  platform text not null check (platform in ('bookmyclass','passmyenglish','classroom','any')),
  active_seconds integer not null default 0 check (active_seconds >= 0),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (teacher_id, day, platform)
);
create index if not exists teacher_activity_daily_seen_idx on public.teacher_activity_daily(teacher_id, last_seen desc);

alter table public.teacher_activity_settings enable row level security;
alter table public.teacher_activity_daily enable row level security;
revoke all on public.teacher_activity_settings from anon, authenticated;
revoke all on public.teacher_activity_daily from anon, authenticated;
-- No policies: only the functions below can read or write.

-- Real sign-ins, going forward only. NO trigger on Supabase's auth tables (a failing trigger there could block login).
-- Instead, when a teacher's app opens it calls teacher_heartbeat(platform, 0). That reads Supabase's own
-- last_sign_in_at for the caller and stores it once (unique per teacher and time). Supabase changes
-- last_sign_in_at only when someone signs in, not on a quiet token refresh and not when another tab reuses the session.
-- Only sign-ins at or after the moment tracking was first switched on are stored.
create table if not exists public.teacher_signins(
  id bigint generated always as identity primary key,
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  signed_in_at timestamptz not null,
  unique (teacher_id, signed_in_at)
);
create index if not exists teacher_signins_idx on public.teacher_signins(teacher_id, signed_in_at desc);
alter table public.teacher_signins enable row level security;
revoke all on public.teacher_signins from anon, authenticated;

-- Teacher page-open signal. Returns true only when it was recorded.
-- p_seconds = seconds the teacher was really active since the last signal (page visible and used).
-- Credit is capped by 60 and by the time since the previous signal, so it cannot be inflated.
create or replace function public.teacher_heartbeat(p_platform text, p_seconds integer default 60)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_uid uuid := auth.uid(); v_s integer := least(greatest(coalesce(p_seconds,0),0),60); v_ls timestamptz; v_first timestamptz;
begin
  if v_uid is null then return false; end if;
  if p_platform is null or p_platform not in ('bookmyclass','passmyenglish','classroom') then return false; end if;
  if not coalesce((select enabled from public.teacher_activity_settings where id), false) then return false; end if;
  if not exists (select 1 from public.teachers where id = v_uid) then return false; end if;
  if v_s <= 0 then
    -- App-open call: store this teacher's latest real sign-in (once) and apply retention. No activity is counted.
    select first_enabled_at into v_first from public.teacher_activity_settings where id;
    select u.last_sign_in_at into v_ls from auth.users u where u.id = v_uid;
    if v_ls is not null and v_first is not null and v_ls >= v_first then
      insert into public.teacher_signins(teacher_id, signed_in_at) values (v_uid, v_ls) on conflict do nothing;
    end if;
    delete from public.teacher_activity_daily where teacher_id = v_uid and day < (now() at time zone 'utc')::date - 400;
    delete from public.teacher_signins where teacher_id = v_uid and signed_in_at < now() - interval '400 days';
    return true;
  end if;
  insert into public.teacher_activity_daily as a(teacher_id, day, platform, active_seconds)
  values (v_uid, (now() at time zone 'utc')::date, p_platform, v_s)
  on conflict (teacher_id, day, platform) do update
    set active_seconds = a.active_seconds + least(v_s, floor(extract(epoch from (now() - a.last_seen)))::integer),
        last_seen = now();
  insert into public.teacher_activity_daily as a(teacher_id, day, platform, active_seconds)
  values (v_uid, (now() at time zone 'utc')::date, 'any', v_s)
  on conflict (teacher_id, day, platform) do update
    set active_seconds = a.active_seconds + least(v_s, floor(extract(epoch from (now() - a.last_seen)))::integer),
        last_seen = now();
  return true;
end $$;

-- Admin: is tracking on?
create or replace function public.admin_teacher_activity_enabled()
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not public.is_admin() then raise exception 'admin access required'; end if;
  return coalesce((select enabled from public.teacher_activity_settings where id), false);
end $$;

-- Admin: switch tracking on or off. Logged in the audit log.
create or replace function public.admin_set_teacher_activity(p_enabled boolean)
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not public.is_admin() then raise exception 'admin access required'; end if;
  update public.teacher_activity_settings set enabled = coalesce(p_enabled,false), first_enabled_at = case when coalesce(p_enabled,false) then coalesce(first_enabled_at, now()) else first_enabled_at end, updated_at = now() where id;
  insert into public.admin_audit_log(admin_id, action, target, detail)
  values (auth.uid(), case when p_enabled then 'teacher_activity_on' else 'teacher_activity_off' end, auth.uid(), null);
  return coalesce(p_enabled,false);
end $$;

-- Admin: delete all collected teacher activity (keeps the on/off switch as it is).
create or replace function public.admin_clear_teacher_activity()
returns boolean language plpgsql security definer set search_path = public, pg_temp
as $$ begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not public.is_admin() then raise exception 'admin access required'; end if;
  delete from public.teacher_activity_daily; delete from public.teacher_signins;
  insert into public.admin_audit_log(admin_id, action, target, detail) values (auth.uid(), 'teacher_activity_cleared', auth.uid(), null);
  return true;
end $$;

-- Admin: the dashboard. Sign-ins are Supabase's own "last sign-in" and are separate from use.
create or replace function public.admin_teacher_activity(p_days integer default 30)
returns jsonb language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_days integer := least(greatest(coalesce(p_days,30),1),365); v_from date := ((now() at time zone 'utc')::date - (least(greatest(coalesce(p_days,30),1),365) - 1));
begin
  if auth.uid() is null then raise exception 'login required'; end if;
  if not public.is_admin() then raise exception 'admin access required'; end if;
  return jsonb_build_object(
    'enabled', coalesce((select enabled from public.teacher_activity_settings where id), false),
    'server_now', now(), 'days', v_days,
    'started_at', (select first_enabled_at from public.teacher_activity_settings where id),
    'teachers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'display_name', t.display_name, 'is_active', t.is_active,
        'last_sign_in', (select u.last_sign_in_at from auth.users u where u.id = t.id),
        'signins', (select count(*)::int from public.teacher_signins g where g.teacher_id = t.id and g.signed_in_at >= v_from::timestamptz),
        'last_seen', (select max(a.last_seen) from public.teacher_activity_daily a where a.teacher_id = t.id and a.platform = 'any'),
        'days_used', (select count(*)::int from public.teacher_activity_daily a where a.teacher_id = t.id and a.platform = 'any' and a.day >= v_from and a.active_seconds >= 60),
        'active_seconds', coalesce((select sum(a.active_seconds)::int from public.teacher_activity_daily a where a.teacher_id = t.id and a.platform = 'any' and a.day >= v_from),0),
        'by_platform', coalesce((select jsonb_object_agg(p.platform, p.s) from (select a.platform, sum(a.active_seconds)::int s from public.teacher_activity_daily a where a.teacher_id = t.id and a.platform <> 'any' and a.day >= v_from group by a.platform) p),'{}'::jsonb)
      ) order by t.display_name) from public.teachers t), '[]'::jsonb));
end $$;

revoke all on function public.teacher_heartbeat(text,integer), public.admin_teacher_activity_enabled(), public.admin_set_teacher_activity(boolean), public.admin_teacher_activity(integer), public.admin_clear_teacher_activity() from public, anon;
grant execute on function public.teacher_heartbeat(text,integer), public.admin_teacher_activity_enabled(), public.admin_set_teacher_activity(boolean), public.admin_teacher_activity(integer), public.admin_clear_teacher_activity() to authenticated;
