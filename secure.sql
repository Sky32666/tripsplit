-- 合账 · 安全升级（上线前必须运行）
-- 作用：
--   1. 关掉「任何人拿着公开 key 就能读写所有数据」的规则
--   2. 新建 ts_rooms 表：每个房间的房间码、密码（哈希）、房间钥匙、输错次数
--   3. 把现有房间搬进 ts_rooms（数据本身不动）
-- 之后 App 只能通过服务器函数（hyper-function）读写，函数会先检查房间钥匙/密码。
-- 在 Supabase → SQL Editor 里整段运行一次。可以重复运行，不会出错也不会丢数据。

create table if not exists ts_rooms (
  trip_id      text primary key,
  code         text unique,          -- 6 位房间码
  pw           text,                 -- 密码哈希（App 端算好的，和以前一样）
  token        text,                 -- 房间钥匙：输对密码后发给手机，之后同步都用它
  fails        int not null default 0,
  locked_until bigint not null default 0,
  created      bigint
);
alter table ts_rooms enable row level security;   -- 没有任何规则 = 前端完全碰不到

-- 现有房间搬进来（已经有的不会重复）
insert into ts_rooms (trip_id, code, pw, created)
select trip_id, upper(data->>'code'), nullif(data->>'pw',''), (extract(epoch from now())*1000)::bigint
from ts_rows
where kind = 'trip' and coalesce(data->>'code','') <> ''
on conflict (trip_id) do nothing;

-- 锁上账单表和推送表：删掉「全部开放」的规则，前端的公开 key 读不到也写不了
drop policy if exists "open ts_rows" on ts_rows;
drop policy if exists "open ts_push" on ts_push;
alter table ts_rows enable row level security;
alter table ts_push enable row level security;

-- 实时同步改用 Broadcast（频道名由房间钥匙算出来，猜不到），不再需要表的实时推送
do $$ begin
  alter publication supabase_realtime drop table ts_rows;
exception when others then null; end $$;

-- 检查：下面应该显示每个房间一行，has_pw 都是 true
select trip_id, code, pw is not null as has_pw from ts_rooms;
