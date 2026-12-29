-- The evening check of the Glovo and Bolt feeds (bot?glovo=1) runs from the database, like the digest and the
-- «беру в роботу» reminders: GitHub's schedule ran it at 04:12 Kyiv on 2026-12-09 instead of 19:00.
-- 17:15 UTC = 19:15 Kyiv in winter, after the extension's 18:50 Glovo run. The bot sends once a day, from 19:00 Kyiv.
select cron.schedule('feeds-check-19', '15 17 * * *',
  $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/bot?glovo=1', timeout_milliseconds := 60000)$$);
