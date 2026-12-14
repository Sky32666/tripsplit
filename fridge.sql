-- 合账 · 冰箱功能（v36）：让数据表可以存「冰箱物品」，并每天早上 9 点（马来西亚时间）检查快到期的东西、推送提醒
alter table ts_rows drop constraint if exists ts_rows_kind_check;
alter table ts_rows add constraint ts_rows_kind_check check (kind in ('trip','member','expense','item'));
create index if not exists ts_rows_item_exp on ts_rows ((data->>'exp')) where kind = 'item';
-- 定时任务（pg_cron + pg_net）。CRON_KEY 是服务器函数的密钥，不要写进代码仓库：运行时把 <CRON_KEY> 换成真的
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule(jobid) from cron.job where jobname = 'ts-expiry';
select cron.schedule('ts-expiry', '0 1 * * *', $$select net.http_post(
  url := 'https://zfjcylsrldnxxawxjvec.supabase.co/functions/v1/hyper-function',
  headers := '{"Content-Type":"application/json"}'::jsonb,
  body := '{"op":"expiry","key":"<CRON_KEY>"}'::jsonb)$$);
select jobname, schedule from cron.job where jobname = 'ts-expiry';
