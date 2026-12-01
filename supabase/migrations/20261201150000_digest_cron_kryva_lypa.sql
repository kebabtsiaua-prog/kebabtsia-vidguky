-- GitHub runs the «Ранкова зведенка» workflow 9–13 hours late (in November it arrived at 17:00–22:00 Kyiv),
-- so the morning digest runs from the database, like the «беру в роботу» reminders: 08:00 UTC = 10:00 Kyiv in winter
-- (owner 2026-12-01: «давай на 10»). bot?digest=1 sends once a day (bot_digests, morning_reports), so a manual run is harmless.
select cron.schedule('digest-10', '0 8 * * *',
  $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/bot?digest=1', timeout_milliseconds := 120000)$$);

-- Крива Липа 8 is closed (Tetiana Husak via the feedback button 2026-11-18, owner 2026-12-01 «прибирай»):
-- she no longer gets its alerts and reminders. The location and its history stay.
delete from public.user_locations where tg_id = 671615885 and location_id = 6;
