-- Add-only. A dedicated LOGIN is provisioned separately, with membership in this NOLOGIN role.
begin;
create role bmc_chat_runtime nologin noinherit nobypassrls;
create schema bmc_team_chat;
revoke all on schema bmc_team_chat from public;
grant usage on schema bmc_team_chat to bmc_chat_runtime;
set local search_path = bmc_team_chat, pg_catalog;

create table room (
  id smallint primary key check (id = 1),
  invite_digest text not null check (invite_digest ~ '^[a-f0-9]{64}$'),
  generation integer not null default 1 check (generation > 0)
);
create table member (
  id integer generated always as identity primary key,
  username text not null check (char_length(username) between 2 and 24),
  username_key text unique not null,
  pin_hash text not null,
  avatar bytea check (octet_length(avatar) <= 65536),
  avatar_rev integer not null default 0,
  seen_at timestamptz,
  typing_until timestamptz,
  last_read integer not null default 0
);
create table session (
  digest text primary key check (digest ~ '^[a-f0-9]{64}$'),
  member_id integer not null references member(id),
  generation integer not null,
  expires_at timestamptz not null
);
create index session_expiry on session(expires_at);
create table message (
  id integer generated always as identity primary key,
  member_id integer not null references member(id),
  client_id uuid not null,
  body text not null check (char_length(body) between 1 and 2000),
  sent_at timestamptz not null default clock_timestamp(),
  unique(member_id, client_id)
);
create table reaction (
  message_id integer not null references message(id),
  member_id integer not null references member(id),
  emoji text not null check (emoji in ('👍','❤️','😂','🎉','👏','👀')),
  primary key (message_id, member_id)
);
create table rate_bucket (
  id text primary key,
  hits integer not null,
  expires_at timestamptz not null
);
create index rate_bucket_expiry on rate_bucket(expires_at);

alter table room enable row level security;
alter table member enable row level security;
alter table session enable row level security;
alter table message enable row level security;
alter table reaction enable row level security;
alter table rate_bucket enable row level security;
revoke all on all tables in schema bmc_team_chat from public;
revoke all on all sequences in schema bmc_team_chat from public;
grant select, update(generation, invite_digest) on room to bmc_chat_runtime;
grant select, insert, update(avatar, avatar_rev, seen_at, typing_until, last_read) on member to bmc_chat_runtime;
grant select, insert, delete on session to bmc_chat_runtime;
grant select, insert on message to bmc_chat_runtime;
grant select, insert, update(emoji), delete on reaction to bmc_chat_runtime;
grant select, insert, update, delete on rate_bucket to bmc_chat_runtime;
grant usage on all sequences in schema bmc_team_chat to bmc_chat_runtime;
create policy runtime_room on room for all to bmc_chat_runtime using (true) with check (true);
create policy runtime_member on member for all to bmc_chat_runtime using (true) with check (true);
create policy runtime_session on session for all to bmc_chat_runtime using (true) with check (true);
create policy runtime_message on message for all to bmc_chat_runtime using (true) with check (true);
create policy runtime_reaction on reaction for all to bmc_chat_runtime using (true) with check (true);
create policy runtime_rate on rate_bucket for all to bmc_chat_runtime using (true) with check (true);
commit;
