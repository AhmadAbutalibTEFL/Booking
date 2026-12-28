-- Team Room: pinned messages and forwarded markers.
begin;
set local search_path = bmc_team_chat, pg_catalog;

create table message_pin (
  group_id integer not null references chat_group(id) on delete cascade,
  message_id integer not null references message(id) on delete cascade,
  member_id integer not null references member(id),
  pinned_at timestamptz not null default clock_timestamp(),
  primary key (group_id, message_id)
);
create index message_pin_group on message_pin(group_id, pinned_at desc);

alter table message add column forwarded boolean not null default false;

alter table message_pin enable row level security;
revoke all on message_pin from public;
grant select, insert, delete on message_pin to bmc_chat_runtime;
create policy runtime_pin on message_pin for all to bmc_chat_runtime using (true) with check (true);
commit;
