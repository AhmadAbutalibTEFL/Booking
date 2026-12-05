-- Ahmed's own admin account: classroom on, unlimited (still behind the global 9,000 brake).
insert into public.teacher_classroom(teacher_id, enabled, monthly_allowance_min)
values ('ca0e0ed7-e5f5-4bdd-9503-48061e072463', true, null)
on conflict (teacher_id) do update set enabled = true, monthly_allowance_min = null;
