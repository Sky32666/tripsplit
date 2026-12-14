-- WhatsApp：记住对方最后一次发信息的时间（24 小时内才能主动发），以及晚上问营业额的状态
alter table ts_wa_cur add column if not exists last_in bigint;
alter table ts_wa_cur add column if not exists phone_id text;
alter table ts_wa_cur add column if not exists ask_trip text;
alter table ts_wa_cur add column if not exists ask_at bigint;
-- 每晚 9:30（马来西亚时间 = 13:30 UTC）问摆摊账本今天的营业额；用 ts-expiry 同一把钥匙
select cron.unschedule('ts-closing') where exists (select 1 from cron.job where jobname = 'ts-closing');
select cron.schedule('ts-closing', '30 13 * * *', replace((select command from cron.job where jobname = 'ts-expiry'), '"op":"expiry"', '"op":"closing"'));
