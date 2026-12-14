-- 每 15 分钟检查要不要提醒吃药（用 ts-expiry 同一把钥匙）
select cron.unschedule('ts-meds') where exists (select 1 from cron.job where jobname = 'ts-meds');
select cron.schedule('ts-meds', '*/15 * * * *', replace((select command from cron.job where jobname = 'ts-expiry'), '"op":"expiry"', '"op":"meds"'));
