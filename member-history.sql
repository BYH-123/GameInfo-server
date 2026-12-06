-- Run after game-auth.sql and support-reports.sql.
begin;
alter table game_auth.support_reports add column if not exists reporter_id text
  references game_auth."user"(id) on delete set null;
create index if not exists support_reports_reporter_idx on game_auth.support_reports(reporter_id);
create table if not exists game_auth.member_usage (
  user_id text primary key references game_auth."user"(id) on delete cascade,
  login_count bigint not null,
  last_login_at timestamptz not null
);
revoke all on game_auth.member_usage from public, anon, authenticated;
create or replace function game_auth.count_member_login() returns trigger language plpgsql as $$
begin
  insert into game_auth.member_usage as usage(user_id,login_count,last_login_at)
  values(new."userId",1,new."createdAt")
  on conflict(user_id) do update set login_count=usage.login_count+1,
    last_login_at=greatest(usage.last_login_at,excluded.last_login_at);
  return new;
end;
$$;
drop trigger if exists count_member_login on game_auth.session;
create trigger count_member_login after insert on game_auth.session
  for each row execute function game_auth.count_member_login();
insert into game_auth.member_usage(user_id,login_count,last_login_at)
select "userId",count(*),max("createdAt") from game_auth.session group by "userId"
on conflict(user_id) do nothing;
commit;
