-- Google cabinet inside «Відгуки» (owner 2026-12-17, instead of buying GridWyse): statistics of every profile,
-- posts to many locations at once, photos, holiday hours and description, rules for answering reviews.

-- Daily numbers from the Business Profile Performance API (Google gives them 3–4 days late).
create table if not exists google_metrics (
  location_id int not null references locations(id),
  day         date not null,
  maps_mobile int not null default 0, maps_desktop int not null default 0,
  search_mobile int not null default 0, search_desktop int not null default 0,
  directions int not null default 0, calls int not null default 0, website int not null default 0,
  menu int not null default 0, orders int not null default 0, bookings int not null default 0, chats int not null default 0,
  primary key (location_id, day)
);
alter table google_metrics enable row level security;
grant select, insert, update, delete on google_metrics to service_role;

-- What people typed in Search or Maps before they saw the location (monthly; small numbers come as «< N»).
create table if not exists google_keywords (
  location_id int not null references locations(id),
  month       date not null,
  keyword     text not null,
  impressions int,          -- exact count
  below       int,          -- Google hides small counts: «fewer than below»
  primary key (location_id, month, keyword)
);
alter table google_keywords enable row level security;
grant select, insert, update, delete on google_keywords to service_role;

-- Photos of each profile: counts, logo/cover and the newest thumbnails.
create table if not exists google_media (
  location_id  int primary key references locations(id),
  total        int not null default 0,
  customers    int not null default 0,
  has_logo     boolean not null default false,
  has_cover    boolean not null default false,
  last_upload  timestamptz,
  thumbs       jsonb not null default '[]',
  checked_at   timestamptz not null default now()
);
alter table google_media enable row level security;
grant select, insert, update, delete on google_media to service_role;

-- Hours, holiday hours, description and links as Google has them.
create table if not exists google_profile (
  location_id   int primary key references locations(id),
  regular_hours jsonb,
  special_hours jsonb,
  description   text,
  website       text,
  checked_at    timestamptz not null default now(),
  last_error    text
);
alter table google_profile enable row level security;
grant select, insert, update, delete on google_profile to service_role;

-- Posts written once in the app and published to many profiles.
create table if not exists google_posts (
  id          serial primary key,
  created_by  bigint,
  author      text,
  topic       text not null default 'STANDARD' check (topic in ('STANDARD', 'OFFER', 'EVENT')),
  title       text,                 -- offer or event title
  summary     text not null,
  cta_type    text,                 -- ORDER, LEARN_MORE, BOOK, SHOP, SIGN_UP, CALL
  cta_url     text,
  photo_url   text,
  starts_at   timestamptz,          -- offer or event period
  ends_at     timestamptz,
  coupon      text,
  terms       text,
  offer_url   text,
  location_ids int[] not null default '{}',
  publish_at  timestamptz,          -- null = draft
  repeat_weekly boolean not null default false,
  status      text not null default 'draft' check (status in ('draft', 'scheduled', 'publishing', 'done', 'deleted')),
  created_at  timestamptz not null default now()
);
alter table google_posts enable row level security;
grant select, insert, update, delete on google_posts to service_role;
grant usage, select on sequence google_posts_id_seq to service_role;

create table if not exists google_post_targets (
  post_id     int not null references google_posts(id) on delete cascade,
  location_id int not null references locations(id),
  gname       text,                 -- accounts/…/locations/…/localPosts/…
  state       text not null default 'waiting',   -- waiting, PROCESSING, LIVE, REJECTED, error, deleted
  error       text,
  search_url  text,
  sent_at     timestamptz,
  told_at     timestamptz,          -- the author was told about a rejection
  primary key (post_id, location_id)
);
alter table google_post_targets enable row level security;
grant select, insert, update, delete on google_post_targets to service_role;

-- Photos uploaded in the app; Google downloads them from this public bucket.
insert into storage.buckets (id, name, public) values ('gpub', 'gpub', true) on conflict (id) do nothing;

create table if not exists google_uploads (
  id          serial primary key,
  url         text not null,
  category    text not null,
  location_ids int[] not null,
  done        int not null default 0,
  errors      jsonb not null default '[]',
  created_by  bigint,
  author      text,
  created_at  timestamptz not null default now()
);
alter table google_uploads enable row level security;
grant select, insert, update, delete on google_uploads to service_role;
grant usage, select on sequence google_uploads_id_seq to service_role;

-- Rules for answering reviews and the auto-reply templates.
create table if not exists google_settings (
  id          int primary key default 1 check (id = 1),
  auto5       boolean not null default true,    -- 5★ without text: answered at once
  auto4       boolean not null default false,   -- 4★ without text too
  templates   jsonb not null default '["Дякуємо за 5 зірок! Чекаємо вас знову в Кебабці 🧡", "Дуже приємно, дякуємо! До зустрічі в Кебабці.", "Дякуємо, що обрали нас! Смачного і до нових зустрічей."]',
  style       text not null default 'Звертатися на імʼя, на «ви», тепло і коротко. Без шаблонних фраз. Для негативу: вибачення, що вже зробили, запрошення в Direct. Не обіцяти знижок без погодження.',
  next_tpl    int not null default 0,
  updated_by  text,
  updated_at  timestamptz not null default now()
);
insert into google_settings (id) values (1) on conflict (id) do nothing;
alter table google_settings enable row level security;
grant select, insert, update, delete on google_settings to service_role;

-- Each kind of data: when it last ran and how; two failures in a row are reported in the bot.
create table if not exists google_jobs (
  job        text primary key,
  last_run   timestamptz,
  last_ok    timestamptz,
  last_error text,
  fails      int not null default 0,
  info       jsonb
);
alter table google_jobs enable row level security;
grant select, insert, update, delete on google_jobs to service_role;


-- AI analysis of the month's reviews, kept so the page opens at once (refreshed on demand).
create table if not exists google_ai (
  month      date primary key,
  data       jsonb not null,
  reviews    int not null default 0,
  created_by text,
  created_at timestamptz not null default now()
);
alter table google_ai enable row level security;
grant select, insert, update, delete on google_ai to service_role;

-- All-time rating and count of each location's Google reviews (rows read from the profile, not the old Places copies).
create or replace view google_review_totals with (security_invoker = true) as
  select location_id, count(*)::int as reviews, round(avg(rating)::numeric, 2) as rating,
         count(*) filter (where reply is null)::int as unanswered
  from google_reviews where gbp_name is not null group by location_id;
grant select on google_review_totals to service_role;

alter table google_reviews add column if not exists auto boolean not null default false; -- answered by the auto-reply

-- Schedules (UTC): statistics, photos and profiles every morning, keywords monthly, posts every 10 minutes,
-- the weekly summary on Monday 09:00 Kyiv.
select cron.schedule('gcab-daily', '0 5 * * *', $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/gbp?daily=1', timeout_milliseconds := 150000)$$);
select cron.schedule('gcab-daily-2', '20 5 * * *', $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/gbp?daily=1', timeout_milliseconds := 150000)$$);
select cron.schedule('gcab-keywords', '0 6 5 * *', $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/gbp?keywords=1', timeout_milliseconds := 150000)$$);
select cron.schedule('gcab-posts', '5-59/10 * * * *', $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/gbp?posts=1', timeout_milliseconds := 150000)$$);
select cron.schedule('gcab-weekly', '0 7 * * 1', $$select net.http_get('https://obpmsgxanigythxkvrmh.supabase.co/functions/v1/gbp?weekly=1', timeout_milliseconds := 150000)$$);
