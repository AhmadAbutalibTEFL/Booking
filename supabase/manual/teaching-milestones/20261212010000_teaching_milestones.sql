-- Teaching Milestones and opt-in Teaching Records. Apply deliberately after review.
-- No historical notifications. No student confirmation or automatic penalties.
begin;

-- Production constraint previously accepted only booking notifications.
alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check check
  (kind in ('booking_new', 'booking_cancelled', 'booking_changed', 'milestone_reached', 'teaching_review'));
-- Keep existing owner-scoped SELECT policies, but hide these flags after a role change.
create policy bmc_teaching_review_admin_only on public.notifications as restrictive
  for select to authenticated using (kind <> 'teaching_review' or public.is_admin());

create function public._bmc_teaching_totals(p_teacher uuid, p_exclude_booking uuid default null)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  with slots as (
    select starts_at, max(ends_at) as ends_at,
           max(ends_at) filter (where booking_source = 'self' and booker_id <> teacher_id
                               and linked_from_booker is distinct from teacher_id) as independent_end
    from public.bookings
    where teacher_id = p_teacher and status = 'confirmed' and attendance = 'attended'
      and starts_at <= now() and id is distinct from p_exclude_booking
    group by starts_at
  ), totals as (
    select count(*)::int as lessons, min(starts_at)::date as first_lesson, max(starts_at)::date as last_lesson,
           coalesce(sum(greatest(extract(epoch from (ends_at-starts_at)), 0)),0) as seconds,
           coalesce(sum(greatest(extract(epoch from (independent_end-starts_at)), 0)) filter (where independent_end is not null),0) as independent_seconds
      from slots
  )
  select jsonb_build_object('hours', trunc(seconds/3600,1), 'seconds', seconds,
    'independent_hours', trunc(independent_seconds/3600,1), 'lessons', lessons,
    'first_lesson', first_lesson, 'last_lesson', last_lesson,
    'unmarked', (select count(*) from public.bookings where teacher_id=p_teacher and status='confirmed'
                 and attendance is null and starts_at < now()),
    'milestones', (select jsonb_agg(jsonb_build_object('hours',m,'reached',seconds >= m*3600) order by m)
                   from unnest(array[10,25,50,100]) as m))
  from totals;
$$;
revoke all on function public._bmc_teaching_totals(uuid,uuid) from public, anon, authenticated;

create function public.get_teaching_totals() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.teachers where id=auth.uid()) then raise exception 'teacher required'; end if;
  return public._bmc_teaching_totals(auth.uid()) - 'seconds';
end $$;
revoke all on function public.get_teaching_totals() from public, anon;
grant execute on function public.get_teaching_totals() to authenticated;

create table public.teaching_milestone_state (
  teacher_id uuid primary key references public.teachers(id) on delete cascade,
  last_milestone integer not null default 0,
  last_review_alert_at timestamptz
);
alter table public.teaching_milestone_state enable row level security;
revoke all on public.teaching_milestone_state from public, anon, authenticated;

-- Baseline silently at installation, even if the first later edit is a correction.
-- Only stored attended slots count. No reliance on opening the dashboard first.
with slots as (
  select teacher_id, starts_at, max(ends_at) as ends_at from public.bookings
    where status='confirmed' and attendance='attended' and starts_at<=now()
    group by teacher_id, starts_at
), totals as (
  select teacher_id,sum(greatest(extract(epoch from (ends_at-starts_at)),0)) as seconds from slots group by teacher_id
)
insert into public.teaching_milestone_state(teacher_id,last_milestone)
select teacher_id,coalesce((select max(m) from unnest(array[10,25,50,100]) m where totals.seconds>=m*3600),0) from totals;

create function public._bmc_on_teaching_attendance() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_tot jsonb; v_seconds numeric; v_last integer; v_reached integer; v_m integer;
  v_last_review timestamptz; v_review_days text[];
begin
  -- Serialize milestone and review decisions per teacher, including simultaneous tabs.
  perform pg_advisory_xact_lock(hashtextextended('bmc-attendance:' || new.teacher_id::text, 0));
  select last_milestone, last_review_alert_at into v_last,v_last_review
    from public.teaching_milestone_state where teacher_id=new.teacher_id;
  if not found then
    -- Seed from the totals BEFORE this marking, so old milestones never backfill,
    -- while the first new marking can still earn a milestone.
    v_seconds := (public._bmc_teaching_totals(new.teacher_id,new.id)->>'seconds')::numeric;
    select coalesce(max(m),0) into v_last from unnest(array[10,25,50,100]) m where v_seconds>=m*3600;
    insert into public.teaching_milestone_state(teacher_id,last_milestone) values (new.teacher_id,v_last);
  end if;
  v_tot := public._bmc_teaching_totals(new.teacher_id);
  v_seconds := (v_tot->>'seconds')::numeric;
  select coalesce(max(m),0) into v_reached from unnest(array[10,25,50,100]) m where v_seconds>=m*3600;
  if v_reached > v_last then
    foreach v_m in array array[10,25,50,100] loop
      if v_m > v_last and v_m <= v_reached then
        insert into public.notifications(user_id,kind,data)
          values (new.teacher_id,'milestone_reached',jsonb_build_object('milestone',v_m,'hours',(v_tot->>'hours')::numeric));
      end if;
    end loop;
    update public.teaching_milestone_state set last_milestone=v_reached where teacher_id=new.teacher_id;
  end if;

  -- A deliberately narrow review signal, not proof. Booking on a student's
  -- behalf is normal. Flag only extreme scheduled volume on two separate UTC
  -- days. Exclude time that has not elapsed and merge all overlapping windows
  -- so duplicate/group slots cannot manufacture hours for this check.
  if (new.booking_source='teacher' or new.booker_id=new.teacher_id or new.linked_from_booker=new.teacher_id)
     and new.starts_at >= now()-interval '168 hours'
     and (v_last_review is null or v_last_review <= now()-interval '168 hours') then
    with days as (
      select day_start from generate_series(
        date_trunc('day',now()-interval '168 hours','UTC'),
        date_trunc('day',now(),'UTC'),interval '24 hours') as day_start
    ), recent as (
      select greatest(b.starts_at,now()-interval '168 hours') as lo,
             least(b.ends_at,now()) as hi
      from public.bookings b
      where b.teacher_id=new.teacher_id and b.status='confirmed' and b.attendance='attended'
        and b.starts_at between now()-interval '168 hours' and now()
        and (b.booking_source='teacher' or b.booker_id=b.teacher_id or b.linked_from_booker=b.teacher_id)
    ), coverage as (
      select day_start, range_agg(tstzrange(greatest(lo,day_start),least(hi,day_start+interval '24 hours'),'[)')) as spans
      from days join recent on greatest(lo,day_start)<least(hi,day_start+interval '24 hours')
      group by day_start
    ), extreme_days as (
      select day_start from coverage cross join lateral unnest(spans) as span
      group by day_start having sum(upper(span)-lower(span)) >= interval '14 hours'
    )
    select array_agg(to_char(day_start at time zone 'UTC','YYYY-MM-DD') order by day_start)
      into v_review_days from extreme_days;
    if cardinality(v_review_days) >= 2 then
      insert into public.notifications(user_id,kind,data)
        select p.id,'teaching_review',jsonb_build_object('teacher_id',t.id,
          'teacher_name',coalesce(nullif(btrim(t.display_name),''),'Teacher'),'utc_days',v_review_days)
        from public.profiles p join public.teachers t on t.id=new.teacher_id
        where p.role='admin' and p.deleted_at is null;
      if found then
        update public.teaching_milestone_state set last_review_alert_at=now() where teacher_id=new.teacher_id;
      end if;
    end if;
  end if;
  return new;
exception when others then
  -- This feature must not break attendance, credits or existing student rewards.
  raise warning 'Teaching notification skipped (%).', SQLSTATE;
  return new;
end $$;
revoke all on function public._bmc_on_teaching_attendance() from public, anon, authenticated;
create trigger bmc_teaching_attendance after update of attendance on public.bookings
  for each row when (new.status='confirmed' and new.attendance='attended'
                     and old.attendance is distinct from new.attendance and new.starts_at <= now())
  execute function public._bmc_on_teaching_attendance();

create table public.teaching_records (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  teacher_name text not null,
  record_no text not null unique,
  issued_at timestamptz not null default now(),
  revoked_at timestamptz,
  superseded_at timestamptz,
  hours numeric not null,
  lessons integer not null,
  first_lesson date,
  last_lesson date,
  milestones integer[] not null default '{}'
);
create unique index teaching_records_one_active on public.teaching_records(teacher_id)
  where revoked_at is null and superseded_at is null;
alter table public.teaching_records enable row level security;
revoke all on public.teaching_records from public, anon, authenticated;

create function public.issue_teaching_record() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_teacher uuid := auth.uid(); v_name text; v_tot jsonb; v_row public.teaching_records;
begin
  select coalesce(nullif(btrim(t.display_name),''),nullif(btrim(p.full_name),''),'Teacher') into v_name
    from public.teachers t join public.profiles p on p.id=t.id where t.id=v_teacher and p.deleted_at is null;
  if not found then raise exception 'teacher required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bmc-record:' || v_teacher::text, 0));
  v_tot := public._bmc_teaching_totals(v_teacher);
  if (v_tot->>'lessons')::int=0 then raise exception 'no attended lessons yet'; end if;

  update public.teaching_records set superseded_at=now()
    where teacher_id=v_teacher and revoked_at is null and superseded_at is null;
  -- The record number is also the share token; use a non-sequential random ID.
  insert into public.teaching_records(teacher_id,teacher_name,record_no,hours,lessons,first_lesson,last_lesson,milestones)
    values(v_teacher,v_name,'BMC-TR-'||upper(replace(gen_random_uuid()::text,'-','')),
      (v_tot->>'hours')::numeric,(v_tot->>'lessons')::int,(v_tot->>'first_lesson')::date,(v_tot->>'last_lesson')::date,
      array(select (x->>'hours')::int from jsonb_array_elements(v_tot->'milestones') x where (x->>'reached')::boolean order by 1))
    returning * into v_row;
  return jsonb_build_object('record_no',v_row.record_no);
end $$;

create function public.revoke_teaching_record(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.teaching_records set revoked_at=coalesce(revoked_at,now())
    where id=p_id and teacher_id=auth.uid();
  if not found then raise exception 'record not found'; end if;
  return jsonb_build_object('revoked',true);
end $$;

create function public.get_my_teaching_records() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'record_no',r.record_no,'teacher',r.teacher_name,
    'issued_at',r.issued_at,'revoked',r.revoked_at is not null,'superseded',r.superseded_at is not null,
    'hours',r.hours,'lessons',r.lessons,'first_lesson',r.first_lesson,'last_lesson',r.last_lesson,
    'milestones',r.milestones,'method','teacher_reported_v1') order by r.issued_at desc),'[]'::jsonb)
  from public.teaching_records r where r.teacher_id=auth.uid();
$$;

create function public.get_teaching_record(p_record_no text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare r public.teaching_records;
begin
  if p_record_no is null or upper(btrim(p_record_no)) !~ '^BMC-TR-[A-F0-9]{32}$' then
    return '{"status":"not_found"}'::jsonb;
  end if;
  select * into r from public.teaching_records where record_no=upper(btrim(p_record_no));
  if not found then return '{"status":"not_found"}'::jsonb; end if;
  if r.revoked_at is not null or not exists (select 1 from public.profiles where id=r.teacher_id and deleted_at is null) then return jsonb_build_object('status','revoked','record_no',r.record_no); end if;
  return jsonb_build_object('status',case when r.superseded_at is null then 'valid' else 'superseded' end,
    'record_no',r.record_no,'teacher',r.teacher_name,'hours',r.hours,'lessons',r.lessons,
    'first_lesson',r.first_lesson,'last_lesson',r.last_lesson,'milestones',r.milestones,
    'issued_at',r.issued_at,'method','teacher_reported_v1');
end $$;

revoke all on function public.issue_teaching_record(), public.revoke_teaching_record(uuid),
  public.get_my_teaching_records(), public.get_teaching_record(text) from public, anon;
grant execute on function public.issue_teaching_record(), public.revoke_teaching_record(uuid),
  public.get_my_teaching_records() to authenticated;
grant execute on function public.get_teaching_record(text) to anon, authenticated;

-- Only the deployed email handler can claim a milestone send. A repeated webhook
-- cannot send a second message for the same notification. No retry on uncertainty.
create table public.teaching_milestone_email_claims (
  notification_id bigint primary key references public.notifications(id) on delete cascade,
  claimed_at timestamptz not null default now()
);
alter table public.teaching_milestone_email_claims enable row level security;
revoke all on public.teaching_milestone_email_claims from public, anon, authenticated;
create function public.claim_teaching_milestone_email(p_notification bigint) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.teaching_milestone_email_claims(notification_id)
    select id from public.notifications where id=p_notification and kind='milestone_reached'
    on conflict do nothing;
  return found;
end $$;
revoke all on function public.claim_teaching_milestone_email(bigint) from public, anon, authenticated;
grant execute on function public.claim_teaching_milestone_email(bigint) to service_role;

notify pgrst, 'reload schema';
commit;
