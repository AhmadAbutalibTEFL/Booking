-- Team Room: invitation links can expire and run out of joins, and pinning plus the invite link
-- belong to admins only for groups that were created before that rule changed.
begin;
set local search_path = bmc_team_chat, pg_catalog;

-- A link with no expiry or no limit keeps the old behaviour; the server always sets both.
alter table chat_group add column if not exists invite_expires_at timestamptz;
alter table chat_group add column if not exists invite_max_uses integer
  check (invite_max_uses is null or invite_max_uses between 1 and 1000);
alter table chat_group add column if not exists invite_uses integer not null default 0
  check (invite_uses >= 0);

grant update(invite_expires_at, invite_max_uses, invite_uses) on chat_group to bmc_chat_runtime;
-- Changing a PIN (and an owner resetting one) needs this column; nothing else on member changes.
grant update(pin_hash) on member to bmc_chat_runtime;

-- Pinning a message and replacing the invitation link are admin decisions: bring existing groups
-- in line with the new defaults instead of leaving their stored settings on "everyone".
update chat_group set permissions = permissions || '{"pin":"admins","invite":"admins"}'::jsonb
where permissions->>'pin' is distinct from 'admins' or permissions->>'invite' is distinct from 'admins';

-- Links that already exist keep working, but they now carry a ceiling too (30 days, 25 joins).
update chat_group set invite_expires_at = clock_timestamp() + interval '30 days'
where invite_token is not null and invite_expires_at is null;
update chat_group set invite_max_uses = 25
where invite_token is not null and invite_max_uses is null;
commit;
