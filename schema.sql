-- 合账（原名旅账）：在 Supabase 的 SQL Editor 里整段运行一次
-- 一张表存所有东西：每一行是一个旅行 / 成员 / 账单，data 里是完整内容
create table if not exists ts_rows (
  id text primary key,
  trip_id text not null,
  kind text not null check (kind in ('trip','member','expense','item')),
  data jsonb not null,
  updated_at bigint not null
);
create index if not exists ts_rows_trip on ts_rows (trip_id);

alter table ts_rows enable row level security;
-- 不加任何访问规则：前端碰不到这张表，只有服务器函数（hyper-function）能读写。运行完再运行 secure.sql。

-- 实时同步用 Broadcast 频道，不需要表的实时推送
alter table ts_rooms add column if not exists hook_hash text;
alter table ts_rooms add column if not exists hook_tpl jsonb;
