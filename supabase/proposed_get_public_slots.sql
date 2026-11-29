-- NOT APPLIED. Proposed by PR "fast booking". Run only after the owner says go.
-- Lets a signed-out student see a teacher's FREE start times before signing in.
-- Returns only slot_start, slot_end and state for active teachers. No names, no booking rows, no contact data.
-- Same rules as get_available_slots, minus the login check and minus owner/admin extras.
CREATE OR REPLACE FUNCTION public.get_public_slots(p_teacher uuid, p_session_type uuid, p_from date DEFAULT NULL::date, p_days integer DEFAULT 28)
 RETURNS TABLE(slot_start timestamp with time zone, slot_end timestamp with time zone, state text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare t public.teachers; st public.session_types; v_owner boolean; d date; w record; ws timestamp[]; we timestamp[]; k int;
  c timestamptz; wend timestamptz; dur interval; stp interval; busy_end timestamptz; ov text;
begin
  select * into t from public.teachers where id=p_teacher;
  select * into st from public.session_types where id=p_session_type and teacher_id=p_teacher and is_active;
  v_owner := false;  -- public view: never owner/admin extras, never closed slots
  if t.id is null or st.id is null or (not t.is_active and not v_owner) then raise exception 'invalid session'; end if;
  p_days := least(greatest(coalesce(p_days,28),1),60);
  p_from := coalesce(p_from,(now() at time zone t.timezone)::date);
  dur := make_interval(mins=>st.duration_min); stp := make_interval(mins=>st.duration_min+st.buffer_min);
  for d in select g::date from generate_series(p_from,p_from+p_days-1,interval '1 day') g loop
    ws:=array[]::timestamp[]; we:=array[]::timestamp[];
    for w in select (d+x.s) as a,(d+x.e) as b from (
        select r.start_time s,r.end_time e from public.availability_rules r where r.teacher_id=p_teacher and r.weekday=extract(dow from d)::int
          and not exists(select 1 from public.availability_exceptions x where x.teacher_id=p_teacher and x.on_date=d)
        union all select x.start_time,x.end_time from public.availability_exceptions x
          where x.teacher_id=p_teacher and x.on_date=d and x.is_available and x.start_time is not null and x.end_time is not null) x order by 1 loop
      if array_length(ws,1) is null or w.a > we[array_length(we,1)] then ws:=ws||w.a; we:=we||w.b;
      else we[array_length(we,1)] := greatest(we[array_length(we,1)],w.b); end if;
    end loop;
    for k in 1..coalesce(array_length(ws,1),0) loop
      c := ws[k] at time zone t.timezone; wend := we[k] at time zone t.timezone;
      while c+dur <= wend loop
        select max(b.blocked_until) into busy_end from public.bookings b
          where b.teacher_id=p_teacher and b.status='confirmed' and b.starts_at < c+stp and b.blocked_until > c;
        if busy_end is not null then
          if coalesce(t.clean_session_times,false) and not v_owner then c := c + stp; else c := busy_end; end if;
          continue;
        end if;
        select case when exists(select 1 from public.booking_slot_overrides o where o.teacher_id=p_teacher and o.action='closed' and o.slot_start < c+dur and o.slot_start+interval '30 minutes' > c) then 'closed' when exists(select 1 from public.booking_slot_overrides o where o.teacher_id=p_teacher and o.action='jit' and c>=o.slot_start and c<o.slot_start+interval '30 minutes') then 'jit' end into ov; /* cells */
        if c >= now() then
          if ov='closed' then
            if v_owner then slot_start:=c; slot_end:=c+dur; state:='closed'; return next; end if;
          elsif v_owner or ov='jit' or t.on_the_spot_booking or c >= now()+interval '8 hours' then
            slot_start:=c; slot_end:=c+dur; state:=case when ov='jit' then 'jit' else 'available' end; return next;
          end if;
        end if;
        c := c + stp;
      end loop;
    end loop;
  end loop;
end $function$
;

REVOKE ALL ON FUNCTION public.get_public_slots(uuid, uuid, date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_slots(uuid, uuid, date, integer) TO anon, authenticated;
