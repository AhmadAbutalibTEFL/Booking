drop function if exists public.classroom_reserve(uuid, uuid, text, integer, timestamptz, integer);
create or replace function public.classroom_reserve(p_teacher uuid, p_booking uuid, p_room text, p_planned_min integer, p_expires timestamptz, p_need_pm integer, p_global_cap numeric default null, p_daily_pm numeric default 0) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare gtot numeric; mstart timestamptz; tc public.teacher_classroom; bal jsonb; tleft numeric; aleft numeric; tpm numeric; apm numeric; s public.classroom_sessions;
begin
  perform pg_advisory_xact_lock(hashtext('classroom:global'));  -- one reservation at a time across all teachers
  select * into tc from public.teacher_classroom where teacher_id = p_teacher;
  if not found or not tc.enabled then return jsonb_build_object('ok', false, 'reason', 'not_enabled'); end if;
  -- a reload during a lesson keeps its open session and charges nothing more
  select * into s from public.classroom_sessions where room = p_room and status = 'open' and expires_at > now();
  if found then return jsonb_build_object('ok', true, 'session_id', s.id, 'reused', true, 'balance', public._classroom_balance(p_teacher)); end if;
  -- an old open session of the same room is over: close it at its reservation
  update public.classroom_sessions set status = 'settled', settled_at = now() where room = p_room and status = 'open';
  bal := public._classroom_balance(p_teacher);
  if tc.monthly_allowance_min is null then
    -- global pool: our ledger (open = reserved, settled = actual) or Daily's own number, whichever is higher
    if p_global_cap is not null then
      mstart := date_trunc('month', now() at time zone 'UTC') at time zone 'UTC';
      select coalesce(sum(case when status = 'open' then reserved_pm else coalesce(actual_pm, reserved_pm) end), 0) into gtot
        from public.classroom_sessions where started_at >= mstart;
      if greatest(gtot, coalesce(p_daily_pm, 0)) + p_need_pm > p_global_cap then
        return jsonb_build_object('ok', false, 'reason', 'global_limit', 'used', greatest(gtot, coalesce(p_daily_pm, 0)));
      end if;
    end if;
    insert into public.classroom_sessions(teacher_id, booking_id, room, expires_at, planned_min, reserved_pm, unlimited)
      values (p_teacher, p_booking, p_room, p_expires, p_planned_min, p_need_pm, true) returning * into s;
    return jsonb_build_object('ok', true, 'session_id', s.id, 'unlimited', true, 'balance', public._classroom_balance(p_teacher));
  end if;
  tleft := (bal->>'trial_left')::numeric; aleft := (bal->>'allowance_left')::numeric;
  if tleft + aleft < p_need_pm then
    return jsonb_build_object('ok', false, 'reason', 'insufficient', 'need', p_need_pm, 'left', tleft + aleft, 'balance', bal);
  end if;
  -- global pool: our ledger (open = reserved, settled = actual) or Daily's own number, whichever is higher
  if p_global_cap is not null then
    mstart := date_trunc('month', now() at time zone 'UTC') at time zone 'UTC';
    select coalesce(sum(case when status = 'open' then reserved_pm else coalesce(actual_pm, reserved_pm) end), 0) into gtot
      from public.classroom_sessions where started_at >= mstart;
    if greatest(gtot, coalesce(p_daily_pm, 0)) + p_need_pm > p_global_cap then
      return jsonb_build_object('ok', false, 'reason', 'global_limit', 'used', greatest(gtot, coalesce(p_daily_pm, 0)));
    end if;
  end if;
  tpm := least(tleft, p_need_pm); apm := p_need_pm - tpm;
  insert into public.classroom_sessions(teacher_id, booking_id, room, expires_at, planned_min, reserved_pm, trial_pm, allow_pm)
    values (p_teacher, p_booking, p_room, p_expires, p_planned_min, p_need_pm, tpm, apm) returning * into s;
  return jsonb_build_object('ok', true, 'session_id', s.id, 'balance', public._classroom_balance(p_teacher));
end $$;
revoke all on function public.classroom_reserve(uuid, uuid, text, integer, timestamptz, integer, numeric, numeric) from public, anon, authenticated;
grant execute on function public.classroom_reserve(uuid, uuid, text, integer, timestamptz, integer, numeric, numeric) to service_role;
