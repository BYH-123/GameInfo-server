alter table game_auth.support_reports
  add column if not exists author_name text,
  add column if not exists author_kind text check (author_kind in ('member','guest'));
