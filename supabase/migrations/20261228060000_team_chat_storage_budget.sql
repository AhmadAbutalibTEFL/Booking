-- Team Room: files are kept inside a rolling storage budget, so old files are released before the database fills up.
begin;
set local search_path = bmc_team_chat, pg_catalog;

alter table attachment alter column bytes drop not null;
alter table attachment add column removed_at timestamptz;
grant update(bytes, removed_at) on attachment to bmc_chat_runtime;
create index attachment_live on attachment(id) where removed_at is null;
commit;
