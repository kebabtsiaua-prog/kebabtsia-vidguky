// Google cabinet (owner 2026-12-17, our own instead of buying GridWyse): statistics of every Business Profile,
// posts to many locations at once, photos, holiday hours and description, rules and auto-replies for reviews,
// AI analysis and a weekly summary. Uses the same Google connection as the reviews (scope business.manage).
//
// Collectors run from the gbp function on pg_cron (gbp?daily=1, ?keywords=1, ?posts=1, ?weekly=1); the app calls
// gcabAction() through the api function. Every collector writes its state to google_jobs; two failures in a row
// are reported to the owner in the bot.
import Anthropic from "npm:@anthropic-ai/sdk@0.133.0";
import { db, kyivToday, tabUrl, tg, type User } from "./common.ts";
import { escH } from "./googlerev.ts";
import { accessToken, google, loadReview, sendReply } from "./greviews.ts";
import { ownerId } from "./survey.ts";

const V4 = "https://mybusiness.googleapis.com/v4";
const PERF = "https://businessprofileperformance.googleapis.com/v1";
const INFO = "https://mybusinessbusinessinformation.googleapis.com/v1";
const DAY = 86400000;

type GLoc = { id: number; name: string; gbp_name: string };
class Fail extends Error {}
const must = (ok: unknown, msg: string) => {
  if (!ok) throw new Fail(msg);
};
export const isGcabFail = (e: unknown) => e instanceof Fail;

export async function gLocs(): Promise<GLoc[]> {
  const { data } = await db.from("locations").select("id,name,gbp_name").eq("active", true).not("gbp_name", "is", null).order("name");
  return (data ?? []) as GLoc[];
}
// "accounts/1/locations/2" → "locations/2" (the newer APIs name a location without its account).
const short = (gbp: string) => gbp.split("/").slice(2).join("/");
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const gDate = (s: string) => ({ year: +s.slice(0, 4), month: +s.slice(5, 7), day: +s.slice(8, 10) });
const fromG = (d: { year: number; month: number; day: number }) => `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
function addDays(day: string, n: number) {
  return ymd(new Date(Date.parse(day + "T00:00:00Z") + n * DAY));
}

// Reads every row of a query in pages of 1000 (the server's limit per request).
// deno-lint-ignore no-explicit-any
async function all(q: () => any): Promise<any[]> {
  const out = [];
  for (let at = 0;; at += 1000) {
    const { data, error } = await q().range(at, at + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if ((data ?? []).length < 1000) return out;
  }
}

// ---- job state and failure alerts ----
async function saveJob(job: string, ok: boolean, info: unknown, error?: string) {
  const { data: prev } = await db.from("google_jobs").select("fails").eq("job", job).maybeSingle();
  const now = new Date().toISOString();
  const fails = ok ? 0 : (prev?.fails ?? 0) + 1;
  await db.from("google_jobs").upsert({ job, last_run: now, ...(ok ? { last_ok: now } : {}), last_error: error ?? null, fails, info });
  if (fails === 2) {
    const owner = await ownerId();
    if (owner) {
      await tg("sendMessage", {
        chat_id: owner, parse_mode: "HTML",
        text: `⚠️ <b>Google: «${escH(JOBS[job] ?? job)}» не оновлюється</b>\n\nДві спроби підряд з помилкою:\n<code>${escH((error ?? "").slice(0, 300))}</code>\n\nПерешліть це повідомлення розробнику.`,
      }).catch(console.error);
    }
  }
}
const JOBS: Record<string, string> = {
  metrics: "Статистика", keywords: "Пошукові слова", media: "Фото", profile: "Графік і опис", posts: "Публікації", weekly: "Тижневий підсумок",
};

// ---- statistics: Business Profile Performance API (Google gives a day 3–4 days late, 18 months back) ----
const METRICS: [string, string][] = [
  ["BUSINESS_IMPRESSIONS_MOBILE_MAPS", "maps_mobile"], ["BUSINESS_IMPRESSIONS_DESKTOP_MAPS", "maps_desktop"],
  ["BUSINESS_IMPRESSIONS_MOBILE_SEARCH", "search_mobile"], ["BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "search_desktop"],
  ["BUSINESS_DIRECTION_REQUESTS", "directions"], ["CALL_CLICKS", "calls"], ["WEBSITE_CLICKS", "website"],
  ["BUSINESS_FOOD_MENU_CLICKS", "menu"], ["BUSINESS_FOOD_ORDERS", "orders"], ["BUSINESS_BOOKINGS", "bookings"], ["BUSINESS_CONVERSATIONS", "chats"],
];
const CORE = 7; // the first seven exist for every profile; the food ones are asked separately in case Google refuses them

async function series(token: string, l: GLoc, from: string, to: string, metrics: [string, string][]) {
  const q = new URLSearchParams();
  for (const [m] of metrics) q.append("dailyMetrics", m);
  const s = gDate(from), e = gDate(to);
  q.set("dailyRange.start_date.year", String(s.year));
  q.set("dailyRange.start_date.month", String(s.month));
  q.set("dailyRange.start_date.day", String(s.day));
  q.set("dailyRange.end_date.year", String(e.year));
  q.set("dailyRange.end_date.month", String(e.month));
  q.set("dailyRange.end_date.day", String(e.day));
  const d = await google(`${PERF}/${short(l.gbp_name)}:fetchMultiDailyMetricsTimeSeries?${q}`, token);
  const byDay = new Map<string, Record<string, number>>();
  for (const multi of d.multiDailyMetricTimeSeries ?? []) {
    for (const t of multi.dailyMetricTimeSeries ?? []) {
      const col = metrics.find(([m]) => m === t.dailyMetric)?.[1];
      if (!col) continue;
      for (const v of t.timeSeries?.datedValues ?? []) {
        if (!v.date) continue;
        const day = fromG(v.date);
        const row = byDay.get(day) ?? {};
        row[col] = Number(v.value ?? 0);
        byDay.set(day, row);
      }
    }
  }
  return byDay;
}

export async function collectMetrics(token: string, deadline: number) {
  const locs = await gLocs();
  const yesterday = addDays(kyivToday(), -1), oldest = addDays(kyivToday(), -540);
  const errors: string[] = [];
  let days = 0, done = 0;
  for (const l of locs) {
    if (Date.now() > deadline) break;
    const { data: last } = await db.from("google_metrics").select("day").eq("location_id", l.id).order("day", { ascending: false }).limit(1).maybeSingle();
    // Google corrects the last few days, so they are read again.
    const from = last ? addDays(last.day, -6) : oldest;
    if (from > yesterday) {
      done++;
      continue;
    }
    try {
      const core = await series(token, l, from, yesterday, METRICS.slice(0, CORE));
      const food = await series(token, l, from, yesterday, METRICS.slice(CORE)).catch(() => new Map());
      const all = [...core.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([day, v]) => {
        const row: Record<string, number | string> = { location_id: l.id, day };
        for (const [, col] of METRICS) row[col] = v[col] ?? food.get(day)?.[col] ?? 0;
        return row;
      });
      // Google answers the newest days it has not counted yet with zeros: keep only up to the last day with numbers
      // (those days are asked again tomorrow).
      const busy = (r: Record<string, number | string>) => METRICS.some(([, c]) => Number(r[c]) > 0);
      let lastIdx = all.length - 1;
      while (lastIdx >= 0 && !busy(all[lastIdx])) lastIdx--;
      const rows = all.slice(0, lastIdx + 1);
      const keepTo = rows.length ? String(rows[rows.length - 1].day) : addDays(from, -1);
      await db.from("google_metrics").delete().eq("location_id", l.id).gt("day", keepTo);
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await db.from("google_metrics").upsert(rows.slice(i, i + 500));
        if (error) throw new Error(error.message);
      }
      days += rows.length;
      done++;
    } catch (e) {
      errors.push(`${l.name}: ${(e as Error).message}`);
    }
  }
  const ok = errors.length < locs.length || !locs.length;
  await saveJob("metrics", ok, { locations: locs.length, done, days, errors: errors.slice(0, 5) }, errors[0]);
  return { locations: locs.length, done, days, errors };
}

// ---- search keywords (monthly; Google hides small counts behind a threshold) ----
export async function collectKeywords(token: string, deadline: number, months = 3) {
  const locs = await gLocs();
  const now = kyivToday();
  const list: string[] = [];
  for (let i = 1; i <= months; i++) {
    const d = new Date(Date.UTC(+now.slice(0, 4), +now.slice(5, 7) - 1 - i, 1));
    list.push(ymd(d));
  }
  const errors: string[] = [];
  let saved = 0;
  for (const l of locs) {
    for (const month of list) {
      if (Date.now() > deadline) break;
      const { count } = await db.from("google_keywords").select("keyword", { count: "exact", head: true }).eq("location_id", l.id).eq("month", month);
      if (count) continue;
      try {
        const q = new URLSearchParams({
          "monthlyRange.start_month.year": month.slice(0, 4), "monthlyRange.start_month.month": String(+month.slice(5, 7)),
          "monthlyRange.end_month.year": month.slice(0, 4), "monthlyRange.end_month.month": String(+month.slice(5, 7)), pageSize: "100",
        });
        const d = await google(`${PERF}/${short(l.gbp_name)}/searchkeywords/impressions/monthly?${q}`, token);
        const rows = (d.searchKeywordsCounts ?? []).slice(0, 100).map((k: { searchKeyword: string; insightsValue?: { value?: string; threshold?: string } }) => ({
          location_id: l.id, month, keyword: String(k.searchKeyword).slice(0, 200),
          impressions: k.insightsValue?.value != null ? Number(k.insightsValue.value) : null,
          below: k.insightsValue?.threshold != null ? Number(k.insightsValue.threshold) : null,
        }));
        // An empty month is remembered too, so it is not asked again every day.
        if (!rows.length) rows.push({ location_id: l.id, month, keyword: "", impressions: 0, below: null });
        const uniq = [...new Map(rows.map((r: { keyword: string }) => [r.keyword, r])).values()];
        const { error } = await db.from("google_keywords").upsert(uniq);
        if (error) throw new Error(error.message);
        saved += uniq.length;
      } catch (e) {
        errors.push(`${l.name} ${month.slice(0, 7)}: ${(e as Error).message}`);
      }
    }
  }
  await saveJob("keywords", errors.length < locs.length * list.length, { saved, errors: errors.slice(0, 5) }, errors[0]);
  return { saved, errors };
}

// ---- photos of each profile ----
export async function collectMedia(token: string, deadline: number, force = false) {
  const locs = await gLocs();
  const today = kyivToday();
  const { data: have } = await db.from("google_media").select("location_id,checked_at");
  const fresh = new Set((have ?? []).filter((m) => !force && m.checked_at && kyivDay(m.checked_at) === today).map((m) => m.location_id));
  const errors: string[] = [];
  let done = 0;
  for (const l of locs) {
    if (fresh.has(l.id)) continue;
    if (Date.now() > deadline) break;
    try {
      const d = await google(`${V4}/${l.gbp_name}/media?pageSize=100`, token);
      const items = (d.mediaItems ?? []) as { locationAssociation?: { category?: string }; createTime?: string; thumbnailUrl?: string; googleUrl?: string; mediaFormat?: string }[];
      const cust = await google(`${V4}/${l.gbp_name}/media/customers?pageSize=1`, token).catch(() => ({}));
      const photos = items.filter((m) => m.mediaFormat !== "VIDEO").sort((a, b) => Date.parse(b.createTime ?? "") - Date.parse(a.createTime ?? ""));
      await db.from("google_media").upsert({
        location_id: l.id, total: d.totalMediaItemCount ?? items.length, customers: (cust as { totalMediaItemCount?: number }).totalMediaItemCount ?? 0,
        has_logo: items.some((m) => m.locationAssociation?.category === "LOGO" || m.locationAssociation?.category === "PROFILE"),
        has_cover: items.some((m) => m.locationAssociation?.category === "COVER"),
        last_upload: photos[0]?.createTime ?? null,
        thumbs: photos.slice(0, 6).map((m) => m.thumbnailUrl ?? m.googleUrl).filter(Boolean),
        checked_at: new Date().toISOString(),
      });
      done++;
    } catch (e) {
      errors.push(`${l.name}: ${(e as Error).message}`);
    }
  }
  await saveJob("media", errors.length < locs.length || !locs.length, { done, errors: errors.slice(0, 5) }, errors[0]);
  return { done, errors };
}
const kyivDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date(iso));

// ---- hours, holiday hours, description, website ----
const PROFILE_MASK = "regularHours,specialHours,profile,websiteUri";
async function readProfile(token: string, l: GLoc) {
  const d = await google(`${INFO}/${short(l.gbp_name)}?readMask=${PROFILE_MASK}`, token);
  const row = {
    location_id: l.id, regular_hours: d.regularHours ?? null, special_hours: d.specialHours ?? null,
    description: d.profile?.description ?? null, website: d.websiteUri ?? null, checked_at: new Date().toISOString(), last_error: null,
  };
  await db.from("google_profile").upsert(row);
  return row;
}
export async function collectProfiles(token: string, deadline: number, force = false) {
  const locs = await gLocs();
  const today = kyivToday();
  const { data: have } = await db.from("google_profile").select("location_id,checked_at");
  const fresh = new Set((have ?? []).filter((m) => !force && m.checked_at && kyivDay(m.checked_at) === today).map((m) => m.location_id));
  const errors: string[] = [];
  let done = 0;
  for (const l of locs) {
    if (fresh.has(l.id)) continue;
    if (Date.now() > deadline) break;
    try {
      await readProfile(token, l);
      done++;
    } catch (e) {
      errors.push(`${l.name}: ${(e as Error).message}`);
      await db.from("google_profile").upsert({ location_id: l.id, last_error: (e as Error).message, checked_at: new Date().toISOString() });
    }
  }
  await saveJob("profile", errors.length < locs.length || !locs.length, { done, errors: errors.slice(0, 5) }, errors[0]);
  return { done, errors };
}

// Everything that is read once a day: statistics first (the main thing), then profiles, photos and keywords.
export async function daily() {
  const token = await accessToken();
  if (!token) return { ok: false, reason: "Google ще не підключено" };
  const deadline = Date.now() + 125_000;
  const metrics = await collectMetrics(token, deadline);
  const profile = await collectProfiles(token, deadline);
  const media = await collectMedia(token, deadline);
  const keywords = await collectKeywords(token, deadline);
  return { ok: true, metrics: { ...metrics, errors: metrics.errors.slice(0, 3) }, profile: profile.done, media: media.done, keywords: keywords.saved };
}

// One call of each kind on the first profile, to see which Google APIs are switched on for our Cloud project.
export async function probe() {
  const token = await accessToken();
  if (!token) return { ok: false, reason: "Google ще не підключено" };
  const [l] = await gLocs();
  const y = addDays(kyivToday(), -5);
  const out: Record<string, string> = {};
  const tryIt = async (k: string, f: () => Promise<unknown>) => {
    try {
      await f();
      out[k] = "ok";
    } catch (e) {
      out[k] = (e as Error).message.slice(0, 300);
    }
  };
  await tryIt("performance", () => series(token, l, y, y, METRICS.slice(0, CORE)));
  await tryIt("food", () => series(token, l, y, y, METRICS.slice(CORE)));
  await tryIt("keywords", () => google(`${PERF}/${short(l.gbp_name)}/searchkeywords/impressions/monthly?monthlyRange.start_month.year=2026&monthlyRange.start_month.month=11&monthlyRange.end_month.year=2026&monthlyRange.end_month.month=11`, token));
  await tryIt("info", () => google(`${INFO}/${short(l.gbp_name)}?readMask=${PROFILE_MASK}`, token));
  await tryIt("media", () => google(`${V4}/${l.gbp_name}/media?pageSize=1`, token));
  await tryIt("posts", () => google(`${V4}/${l.gbp_name}/localPosts?pageSize=1`, token));
  return { location: l.name, ...out };
}

// ---- posts: written once, published to every chosen profile (v4 localPosts) ----
type Post = {
  id: number; created_by: number | null; author: string | null; topic: string; title: string | null; summary: string; cta_type: string | null;
  cta_url: string | null; photo_url: string | null; starts_at: string | null; ends_at: string | null; coupon: string | null; terms: string | null;
  offer_url: string | null; location_ids: number[]; publish_at: string | null; repeat_weekly: boolean; status: string;
};
function postBody(p: Post) {
  // deno-lint-ignore no-explicit-any
  const b: any = { languageCode: "uk", summary: p.summary, topicType: p.topic };
  if (p.cta_type) b.callToAction = p.cta_type === "CALL" ? { actionType: "CALL" } : { actionType: p.cta_type, url: p.cta_url };
  if (p.photo_url) b.media = [{ mediaFormat: "PHOTO", sourceUrl: p.photo_url }];
  if (p.topic !== "STANDARD") {
    b.event = { title: p.title ?? "", schedule: { startDate: gDate(p.starts_at!.slice(0, 10)), endDate: gDate(p.ends_at!.slice(0, 10)) } };
    if (p.topic === "EVENT") Object.assign(b.event.schedule, { startTime: { hours: 0, minutes: 0 }, endTime: { hours: 23, minutes: 59 } });
  }
  if (p.topic === "OFFER") {
    b.offer = {};
    if (p.coupon) b.offer.couponCode = p.coupon;
    if (p.offer_url) b.offer.redeemOnlineUrl = p.offer_url;
    if (p.terms) b.offer.termsConditions = p.terms;
  }
  return b;
}

async function tellAuthor(p: Post, lines: string[]) {
  if (!p.created_by) return;
  await tg("sendMessage", {
    chat_id: p.created_by, parse_mode: "HTML",
    text: `📮 <b>Пост у Google: ${escH(p.summary.slice(0, 60))}${p.summary.length > 60 ? "…" : ""}</b>\n\n${lines.join("\n")}`,
    reply_markup: { inline_keyboard: [[{ text: "Відкрити публікації", web_app: { url: tabUrl("google") + "&g=pub" } }]] },
  }).catch(console.error);
}

// Publishes the posts that are due, then asks Google about the ones still being checked.
export async function processPosts(onlyPost?: number) {
  const token = await accessToken();
  if (!token) return { ok: false, reason: "Google ще не підключено" };
  const now = new Date().toISOString();
  let q = db.from("google_posts").select("*").in("status", ["scheduled", "publishing"]).lte("publish_at", now);
  if (onlyPost) q = q.eq("id", onlyPost);
  const { data: due } = await q;
  const locs = new Map((await gLocs()).map((l) => [l.id, l]));
  let sent = 0, failed = 0;
  for (const p of (due ?? []) as Post[]) {
    await db.from("google_posts").update({ status: "publishing" }).eq("id", p.id);
    const { data: targets } = await db.from("google_post_targets").select("location_id").eq("post_id", p.id).eq("state", "waiting");
    for (const t of targets ?? []) {
      const l = locs.get(t.location_id);
      if (!l) {
        await db.from("google_post_targets").update({ state: "error", error: "точка не підключена до Google" }).eq("post_id", p.id).eq("location_id", t.location_id);
        failed++;
        continue;
      }
      try {
        const r = await google(`${V4}/${l.gbp_name}/localPosts`, token, { method: "POST", body: JSON.stringify(postBody(p)) });
        await db.from("google_post_targets").update({ gname: r.name, state: r.state ?? "PROCESSING", search_url: r.searchUrl ?? null, error: null, sent_at: new Date().toISOString() })
          .eq("post_id", p.id).eq("location_id", t.location_id);
        sent++;
      } catch (e) {
        await db.from("google_post_targets").update({ state: "error", error: (e as Error).message.slice(0, 500), sent_at: new Date().toISOString() })
          .eq("post_id", p.id).eq("location_id", t.location_id);
        failed++;
      }
    }
    await db.from("google_posts").update({ status: "done" }).eq("id", p.id);
    const { data: res } = await db.from("google_post_targets").select("state,error,location_id").eq("post_id", p.id);
    const bad = (res ?? []).filter((r) => r.state === "error");
    if (bad.length) {
      await tellAuthor(p, [`Не вийшло на ${bad.length} з ${res!.length} точок:`, ...bad.slice(0, 8).map((r) => `• ${escH(locs.get(r.location_id)?.name ?? "")}: ${escH(String(r.error).slice(0, 120))}`), "", "Можна надіслати ще раз з апки."]);
      await db.from("google_post_targets").update({ told_at: new Date().toISOString() }).eq("post_id", p.id).eq("state", "error");
    }
    if (p.repeat_weekly) {
      const next = new Date(Date.parse(p.publish_at!) + 7 * DAY).toISOString();
      const { id: _id, status: _s, ...copy } = p;
      const shift = (s: string | null) => s ? new Date(Date.parse(s) + 7 * DAY).toISOString() : null;
      const { data: np } = await db.from("google_posts").insert({ ...copy, publish_at: next, status: "scheduled", starts_at: shift(p.starts_at), ends_at: shift(p.ends_at) }).select("id").single();
      if (np) await db.from("google_post_targets").insert(p.location_ids.map((id) => ({ post_id: np.id, location_id: id })));
      await db.from("google_posts").update({ repeat_weekly: false }).eq("id", p.id);
    }
  }
  // Google checks a post for a while and may reject it later: ask about the last 3 days.
  const { data: checking } = await db.from("google_post_targets").select("post_id,location_id,gname,state,told_at")
    .not("gname", "is", null).in("state", ["PROCESSING", "LIVE"]).gte("sent_at", new Date(Date.now() - 3 * DAY).toISOString());
  const rejected = new Map<number, string[]>();
  for (const t of checking ?? []) {
    try {
      const r = await google(`${V4}/${t.gname}`, token);
      if (r.state && r.state !== t.state) {
        await db.from("google_post_targets").update({ state: r.state, search_url: r.searchUrl ?? null }).eq("post_id", t.post_id).eq("location_id", t.location_id);
        if (r.state === "REJECTED" && !t.told_at) {
          const list = rejected.get(t.post_id) ?? [];
          list.push(locs.get(t.location_id)?.name ?? "");
          rejected.set(t.post_id, list);
          await db.from("google_post_targets").update({ told_at: new Date().toISOString(), error: "Google відхилив пост (правила Google щодо вмісту)" }).eq("post_id", t.post_id).eq("location_id", t.location_id);
        }
      }
    } catch (e) {
      console.error("post state", (e as Error).message);
    }
  }
  for (const [pid, names] of rejected) {
    const { data: p } = await db.from("google_posts").select("*").eq("id", pid).single();
    if (p) await tellAuthor(p as Post, [`❌ Google відхилив пост на ${names.length} ${names.length === 1 ? "точці" : "точках"}: ${names.map(escH).join(", ")}.`, "", "Часта причина: телефон, посилання або слова «знижка/акція» в тексті новини. Змініть текст і надішліть ще раз."]);
  }
  await saveJob("posts", true, { due: due?.length ?? 0, sent, failed, checked: checking?.length ?? 0 });
  return { ok: true, due: due?.length ?? 0, sent, failed, checked: checking?.length ?? 0 };
}

// ---- auto-reply: 5★ (and, if switched on, 4★) with no text are answered at once with a template ----
export async function autoReply(id: string): Promise<boolean> {
  const { data: s } = await db.from("google_settings").select("*").eq("id", 1).maybeSingle();
  if (!s) return false;
  const { data: r } = await db.from("google_reviews").select("key,rating,text,reply").eq("id", id).maybeSingle();
  if (!r || r.reply || (r.text ?? "").trim()) return false;
  if (!((r.rating === 5 && s.auto5) || (r.rating === 4 && s.auto4))) return false;
  const tpl: string[] = (s.templates ?? []).filter((t: string) => t && t.trim());
  if (!tpl.length) return false;
  const text = tpl[s.next_tpl % tpl.length];
  const row = await loadReview(r.key);
  if (!row) return false;
  try {
    await sendReply(row, text, { name: "Автовідповідь" } as User);
    await db.from("google_reviews").update({ auto: true }).eq("id", id);
    await db.from("google_settings").update({ next_tpl: (s.next_tpl + 1) % tpl.length }).eq("id", 1);
    return true;
  } catch (e) {
    console.error("auto reply", (e as Error).message);
    return false;
  }
}

// ---- AI ----
async function claude(system: string, user: string, maxTokens: number): Promise<string> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY")?.trim();
  if (!apiKey) throw new Fail("AI не підключено");
  const client = new Anthropic({ apiKey });
  try {
    // deno-lint-ignore no-explicit-any
    const params: any = {
      model: "claude-opus-5-5", max_tokens: maxTokens, system, messages: [{ role: "user", content: user }],
      output_config: { effort: "low" }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
    };
    const res = await client.beta.messages.create(params);
    if (res.stop_reason === "refusal") throw new Fail("AI відмовився відповідати");
    const block = res.content.find((b: { type: string }) => b.type === "text") as { text?: string } | undefined;
    return block?.text?.trim() ?? "";
  } catch (e) {
    if (e instanceof Fail) throw e;
    const m = (e as Error).message ?? "";
    console.error("gcab ai", m);
    throw new Fail(/credit balance/i.test(m) ? "На рахунку AI (Anthropic) закінчились кошти. Поповніть баланс, і AI запрацює." : "AI зараз недоступний, спробуйте пізніше");
  }
}
const jsonIn = (s: string) => {
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  const a2 = s.indexOf("["), b2 = s.lastIndexOf("]");
  const obj = a >= 0 && (a2 < 0 || a < a2) ? s.slice(a, b + 1) : s.slice(a2, b2 + 1);
  return JSON.parse(obj);
};

async function variants(key: number): Promise<string[]> {
  const r = await loadReview(key);
  must(r, "Відгук не знайдено");
  const { data: s } = await db.from("google_settings").select("style").eq("id", 1).maybeSingle();
  const { data: l } = await db.from("locations").select("name").eq("id", r!.location_id).single();
  const out = await claude(
    "Ти пишеш відповіді на відгуки в Google від імені мережі кебабних «Кебабця». Мова відповіді: мова відгуку (за замовчуванням українська). " +
      `Стиль від маркетолога: ${s?.style ?? ""} ` +
      "Не вигадуй фактів. Дай три різні варіанти: 1) коротко, 1 речення; 2) тепло, 2–3 речення; 3) детально, з конкретикою відгуку. " +
      'Поверни лише JSON-масив із трьох рядків, наприклад ["…","…","…"].',
    `Точка: ${l?.name ?? ""}\nГість: ${r!.author || "без імені"}\nОцінка: ${r!.rating ?? "?"} з 5\nВідгук: ${r!.text || "(без тексту, лише оцінка)"}`,
    1500,
  );
  try {
    const arr = jsonIn(out);
    if (Array.isArray(arr) && arr.length) return arr.slice(0, 3).map(String);
  } catch { /* not JSON: one variant */ }
  return [out];
}

async function analyse(month: string, author: string) {
  const [from, to] = monthBounds(month);
  const rows = await all(() => db.from("google_reviews").select("rating,text,locations(name)").not("gbp_name", "is", null).gte("published_at", from).lt("published_at", to).order("published_at"));
  // deno-lint-ignore no-explicit-any
  const withText = rows.filter((r: any) => (r.text ?? "").trim().length > 3);
  must(withText.length >= 3, "У цьому місяці замало відгуків з текстом для аналізу");
  // deno-lint-ignore no-explicit-any
  const lines = withText.slice(-400).map((r: any) => `${r.rating}★ | ${r.locations?.name ?? ""} | ${String(r.text).replace(/\s+/g, " ").slice(0, 400)}`);
  const out = await claude(
    "Ти аналітик відгуків мережі кебабних «Кебабця». Отримаєш відгуки з Google за місяць (оцінка | точка | текст). " +
      "Знайди головні теми скарг і похвали. Пиши українською, коротко і конкретно, без води. Поверни лише JSON такого вигляду: " +
      '{"summary":"2–3 речення: що головне цього місяця","bad":[{"theme":"назва теми","count":число відгуків,"locations":["точка"],"quote":"коротка цитата"}],' +
      '"good":[{"theme":"…","count":…,"locations":[…],"quote":"…"}],"todo":["конкретна дія для маркетолога або керуючого"]}. ' +
      "bad: до 6 тем від найчастішої; good: до 4; todo: 3–5 пунктів.",
    lines.join("\n"),
    4000,
  );
  let data;
  try {
    data = jsonIn(out);
  } catch {
    throw new Fail("AI повернув незрозумілу відповідь, спробуйте ще раз");
  }
  const row = { month: from.slice(0, 10), data, reviews: rows.length, created_by: author, created_at: new Date().toISOString() };
  await db.from("google_ai").upsert(row);
  return row;
}

// ---- weekly summary to the admins (Monday 09:00 Kyiv) ----
export async function weekly() {
  const today = kyivToday();
  const { error: dup } = await db.from("bot_announcements").insert({ key: `gcab-weekly-${today}`, info: {} });
  if (dup) return { ok: true, sent: 0, reason: "already sent" };
  const from = new Date(Date.now() - 7 * DAY).toISOString(), prevFrom = new Date(Date.now() - 14 * DAY).toISOString();
  const revs = await all(() => db.from("google_reviews").select("rating,reply,published_at,auto").not("gbp_name", "is", null).gte("published_at", prevFrom));
  // deno-lint-ignore no-explicit-any
  const cur = revs.filter((r: any) => r.published_at >= from), prev = revs.filter((r: any) => r.published_at < from);
  // deno-lint-ignore no-explicit-any
  const avg = (l: any[]) => l.length ? l.reduce((s, r) => s + (r.rating ?? 0), 0) / l.length : null;
  // The newest 7 days Google has, against the 7 before them.
  const { data: lastDay } = await db.from("google_metrics").select("day").order("day", { ascending: false }).limit(1).maybeSingle();
  const lines = [`📊 <b>Google за тиждень</b>`, ""];
  const a = avg(cur), b = avg(prev);
  lines.push(`⭐ Відгуків: <b>${cur.length}</b> (тиждень тому ${prev.length}), середня <b>${a?.toFixed(2) ?? "—"}</b>${b ? ` (було ${b.toFixed(2)})` : ""}`);
  // deno-lint-ignore no-explicit-any
  lines.push(`💬 Без відповіді: <b>${cur.filter((r: any) => !r.reply).length}</b> · автовідповідей: ${cur.filter((r: any) => r.auto).length}`);
  // deno-lint-ignore no-explicit-any
  const low = cur.filter((r: any) => r.rating && r.rating <= 2).length;
  if (low) lines.push(`🔴 Відгуків на 1–2★: <b>${low}</b>`);
  if (lastDay) {
    const end = lastDay.day, s1 = addDays(end, -6), s0 = addDays(end, -13), e0 = addDays(end, -7);
    const m = await all(() => db.from("google_metrics").select("*").gte("day", s0).lte("day", end));
    // deno-lint-ignore no-explicit-any
    const sum = (f: (r: any) => boolean, k: string[]) => m.filter(f).reduce((s, r) => s + k.reduce((x, c) => x + (r[c] ?? 0), 0), 0);
    const V = ["maps_mobile", "maps_desktop", "search_mobile", "search_desktop"];
    // deno-lint-ignore no-explicit-any
    const isCur = (r: any) => r.day >= s1, isPrev = (r: any) => r.day <= e0;
    const ch = (x: number, y: number) => y ? ` (${x >= y ? "+" : ""}${Math.round((x - y) / y * 100)}%)` : "";
    const v1 = sum(isCur, V), v0 = sum(isPrev, V), d1 = sum(isCur, ["directions"]), d0 = sum(isPrev, ["directions"]), c1 = sum(isCur, ["calls"]), c0 = sum(isPrev, ["calls"]);
    lines.push("", `👀 Перегляди профілів: <b>${v1.toLocaleString("uk-UA")}</b>${ch(v1, v0)}`, `🧭 Маршрути: <b>${d1}</b>${ch(d1, d0)} · 📞 Дзвінки: <b>${c1}</b>${ch(c1, c0)}`,
      `<i>Дані Google за ${s1.slice(8, 10)}.${s1.slice(5, 7)}–${end.slice(8, 10)}.${end.slice(5, 7)}</i>`);
  }
  const { data: posts } = await db.from("google_post_targets").select("state").gte("sent_at", from);
  if (posts?.length) lines.push("", `📮 Публікацій: ${posts.filter((p) => p.state === "LIVE").length} опубліковано${posts.some((p) => p.state === "REJECTED") ? `, ${posts.filter((p) => p.state === "REJECTED").length} відхилено` : ""}`);
  const { data: admins } = await db.from("users").select("tg_id").eq("active", true).eq("role", "admin");
  let sent = 0;
  for (const u of admins ?? []) {
    const res = await tg("sendMessage", { chat_id: u.tg_id, parse_mode: "HTML", text: lines.join("\n"), reply_markup: { inline_keyboard: [[{ text: "Відкрити Google-кабінет", web_app: { url: tabUrl("google") } }]] } }).catch(console.error);
    if (res?.ok) sent++;
  }
  await saveJob("weekly", true, { sent });
  return { ok: true, sent };
}

// ---- helpers for the app ----
function monthBounds(month: string): [string, string] {
  must(/^\d{4}-\d{2}$/.test(month), "Невірний місяць");
  const [y, m] = month.split("-").map(Number);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  return [`${month}-01`, next];
}
const VIEW_COLS = ["maps_mobile", "maps_desktop", "search_mobile", "search_desktop"];
const SUMS = ["directions", "calls", "website", "menu", "orders", "chats"];
// deno-lint-ignore no-explicit-any
function sumRows(rows: any[]) {
  const o: Record<string, number> = { views: 0, maps: 0, search: 0, mobile: 0 };
  for (const k of SUMS) o[k] = 0;
  for (const r of rows) {
    o.maps += r.maps_mobile + r.maps_desktop;
    o.search += r.search_mobile + r.search_desktop;
    o.mobile += r.maps_mobile + r.search_mobile;
    for (const k of SUMS) o[k] += r[k] ?? 0;
  }
  o.views = o.maps + o.search;
  return o;
}
// deno-lint-ignore no-explicit-any
function byDay(rows: any[]) {
  const m = new Map<string, { day: string; views: number; directions: number; calls: number; website: number }>();
  for (const r of rows) {
    const x = m.get(r.day) ?? { day: r.day, views: 0, directions: 0, calls: 0, website: 0 };
    x.views += VIEW_COLS.reduce((s, c) => s + r[c], 0);
    x.directions += r.directions;
    x.calls += r.calls;
    x.website += r.website;
    m.set(r.day, x);
  }
  return [...m.values()].sort((a, b) => a.day < b.day ? -1 : 1);
}

// The month and the same days of the month before (the current month only has data up to Google's last day).
async function ranges(month: string) {
  const [from, to] = monthBounds(month);
  const { data: last } = await db.from("google_metrics").select("day").lt("day", to).order("day", { ascending: false }).limit(1).maybeSingle();
  const upto = last && last.day >= from ? last.day : null;
  const prevMonth = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
  const [pFrom, pTo] = monthBounds(prevMonth);
  const end = upto ?? addDays(to, -1);
  const n = +end.slice(8, 10);
  const pEnd = addDays(pFrom, Math.min(n, +addDays(pTo, -1).slice(8, 10)) - 1);
  return { from, to, upto, end, pFrom, pEnd, prevMonth, full: end === addDays(to, -1) };
}

async function overview(month: string) {
  const r = await ranges(month);
  const locs = await gLocs();
  const metrics = await all(() => db.from("google_metrics").select("*").gte("day", r.pFrom).lte("day", r.end).order("day"));
  // deno-lint-ignore no-explicit-any
  const cur = metrics.filter((m: any) => m.day >= r.from && m.day <= r.end), prev = metrics.filter((m: any) => m.day >= r.pFrom && m.day <= r.pEnd);
  const revs = await all(() => db.from("google_reviews").select("location_id,rating,reply,reply_at,published_at,auto,text").not("gbp_name", "is", null)
    .gte("published_at", r.pFrom).lt("published_at", r.to));
  const { data: totals } = await db.from("google_review_totals").select("*");
  const { data: media } = await db.from("google_media").select("location_id,total,customers,has_logo,has_cover,last_upload");
  const { data: pt } = await db.from("google_post_targets").select("location_id,state,sent_at").gte("sent_at", new Date(Date.now() - 30 * DAY).toISOString());
  const { data: places } = await db.from("locations").select("id,google_place_id,city").in("id", locs.length ? locs.map((l) => l.id) : [-1]);
  const placeOf = new Map((places ?? []).map((p) => [p.id, p]));
  const week = new Date(Date.now() - 30 * DAY).toISOString();
  // deno-lint-ignore no-explicit-any
  const inMonth = (x: any) => x.published_at >= r.from && x.published_at < r.to;
  // deno-lint-ignore no-explicit-any
  const inPrev = (x: any) => x.published_at >= r.pFrom && x.published_at < r.from;
  const rows = locs.map((l) => {
    // deno-lint-ignore no-explicit-any
    const mr = revs.filter((x: any) => x.location_id === l.id && inMonth(x)), pr = revs.filter((x: any) => x.location_id === l.id && inPrev(x));
    const t = (totals ?? []).find((x) => x.location_id === l.id);
    const avg = (a: { rating: number }[]) => a.length ? a.reduce((s, x) => s + (x.rating ?? 0), 0) / a.length : null;
    return {
      id: l.id, name: l.name, place: placeOf.get(l.id)?.google_place_id ?? null, city: placeOf.get(l.id)?.city ?? "",
      // deno-lint-ignore no-explicit-any
      cur: sumRows(cur.filter((m: any) => m.location_id === l.id)), prev: sumRows(prev.filter((m: any) => m.location_id === l.id)),
      rating: t ? Number(t.rating) : null, reviews: t?.reviews ?? 0,
      // deno-lint-ignore no-explicit-any
      waiting: revs.filter((x: any) => x.location_id === l.id && !x.reply && x.published_at >= week).length,
      mCount: mr.length, mAvg: avg(mr), pCount: pr.length, pAvg: avg(pr),
      media: (media ?? []).find((m) => m.location_id === l.id) ?? null,
      posts30: (pt ?? []).filter((p) => p.location_id === l.id && p.state === "LIVE").length,
    };
  });
  // deno-lint-ignore no-explicit-any
  const mr = revs.filter(inMonth) as any[];
  const hours = mr.filter((x) => x.reply_at && !x.auto).map((x) => (Date.parse(x.reply_at) - Date.parse(x.published_at)) / 3600000).filter((h) => h >= 0).sort((a, b) => a - b);
  const stars = [1, 2, 3, 4, 5].map((n) => mr.filter((x) => x.rating === n).length);
  const { data: jobs } = await db.from("google_jobs").select("*");
  const { data: auth } = await db.from("google_auth").select("last_sync,last_error").maybeSingle();
  const { data: postsM } = await db.from("google_post_targets").select("state").gte("sent_at", r.from).lt("sent_at", r.to);
  return {
    month, ...r, locs: rows,
    daily: byDay(cur), prevDaily: byDay(prev),
    total: sumRows(cur), prevTotal: sumRows(prev),
    reviews: {
      count: mr.length, prev: revs.filter(inPrev).length, avg: mr.length ? mr.reduce((s, x) => s + (x.rating ?? 0), 0) / mr.length : null,
      // deno-lint-ignore no-explicit-any
      prevAvg: (() => { const p = revs.filter(inPrev) as any[]; return p.length ? p.reduce((s, x) => s + (x.rating ?? 0), 0) / p.length : null; })(),
      unanswered: mr.filter((x) => !x.reply).length, auto: mr.filter((x) => x.auto).length,
      replyH: hours.length ? hours[Math.floor(hours.length / 2)] : null, stars, withText: mr.filter((x) => (x.text ?? "").trim()).length,
    },
    posts: { live: (postsM ?? []).filter((p) => p.state === "LIVE").length, rejected: (postsM ?? []).filter((p) => p.state === "REJECTED").length, all: postsM?.length ?? 0 },
    jobs: jobs ?? [], reviewsSync: auth ?? null,
  };
}

async function locPage(id: number, month: string) {
  const r = await ranges(month);
  const { data: l } = await db.from("locations").select("id,name,city,gbp_name,google_place_id").eq("id", id).maybeSingle();
  must(l?.gbp_name, "Точка не підключена до Google");
  const m = await all(() => db.from("google_metrics").select("*").eq("location_id", id).gte("day", r.pFrom).lte("day", r.end).order("day"));
  // deno-lint-ignore no-explicit-any
  const cur = m.filter((x: any) => x.day >= r.from), prev = m.filter((x: any) => x.day <= r.pEnd);
  // Six months of totals for the trend.
  const sixFrom = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7) - 6, 1)).toISOString().slice(0, 10);
  const six = await all(() => db.from("google_metrics").select("*").eq("location_id", id).gte("day", sixFrom).lt("day", r.to));
  const months: Record<string, { views: number; directions: number; calls: number }> = {};
  for (const x of six) {
    const k = x.day.slice(0, 7);
    const o = months[k] ??= { views: 0, directions: 0, calls: 0 };
    o.views += VIEW_COLS.reduce((s, c) => s + x[c], 0);
    o.directions += x.directions;
    o.calls += x.calls;
  }
  const { data: kwm } = await db.from("google_keywords").select("month").eq("location_id", id).order("month", { ascending: false }).limit(1).maybeSingle();
  const { data: kw } = kwm ? await db.from("google_keywords").select("keyword,impressions,below").eq("location_id", id).eq("month", kwm.month).neq("keyword", "")
    .order("impressions", { ascending: false, nullsFirst: false }).limit(15) : { data: [] };
  const { data: reviews } = await db.from("google_reviews").select("key,rating,text,author,published_at,reply,replied_by,auto,complaint_id")
    .eq("location_id", id).not("gbp_name", "is", null).order("published_at", { ascending: false }).limit(20);
  const { data: posts } = await db.from("google_post_targets").select("post_id,state,error,search_url,sent_at,google_posts(summary,topic,photo_url,author)")
    .eq("location_id", id).order("sent_at", { ascending: false, nullsFirst: false }).limit(10);
  const { data: media } = await db.from("google_media").select("*").eq("location_id", id).maybeSingle();
  const { data: profile } = await db.from("google_profile").select("*").eq("location_id", id).maybeSingle();
  const { data: total } = await db.from("google_review_totals").select("*").eq("location_id", id).maybeSingle();
  return {
    loc: { id: l!.id, name: l!.name, city: l!.city, place: l!.google_place_id }, ...r,
    cur: sumRows(cur), prev: sumRows(prev), daily: byDay(cur), prevDaily: byDay(prev), months,
    keywords: { month: kwm?.month ?? null, rows: kw ?? [] }, reviews: reviews ?? [], total,
    // deno-lint-ignore no-explicit-any
    posts: (posts ?? []).map(({ google_posts, ...p }: any) => ({ ...p, ...google_posts })), media, profile,
  };
}

async function postsList() {
  const { data: posts } = await db.from("google_posts").select("*").neq("status", "deleted").order("created_at", { ascending: false }).limit(60);
  const ids = (posts ?? []).map((p) => p.id);
  const { data: t } = ids.length ? await db.from("google_post_targets").select("*").in("post_id", ids) : { data: [] };
  return (posts ?? []).map((p) => ({ ...p, targets: (t ?? []).filter((x) => x.post_id === p.id) }));
}

// A picture from the app → public link that Google downloads (Google needs a JPG/PNG of 10 KB–5 MB).
async function publicPhoto(data: string, mime: string): Promise<string> {
  must(/^image\/(jpeg|png)$/.test(mime), "Потрібне фото JPG або PNG");
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  must(bytes.length >= 10240, "Фото замале: потрібно хоча б 10 КБ (250×250 пікселів)");
  must(bytes.length <= 5 * 1024 * 1024, "Фото завелике: до 5 МБ");
  const path = `${kyivToday()}/${crypto.randomUUID()}.${mime === "image/png" ? "png" : "jpg"}`;
  const { error } = await db.storage.from("gpub").upload(path, bytes, { contentType: mime });
  must(!error, "Не вдалося зберегти фото, спробуйте ще раз");
  return db.storage.from("gpub").getPublicUrl(path).data.publicUrl;
}

const CTA = ["ORDER", "LEARN_MORE", "BOOK", "SHOP", "SIGN_UP", "CALL"];
// deno-lint-ignore no-explicit-any
async function savePost(u: User, p: any) {
  const topic = ["STANDARD", "OFFER", "EVENT"].includes(p.topic) ? p.topic : "STANDARD";
  const summary = String(p.summary ?? "").trim();
  must(summary, "Напишіть текст поста");
  must(summary.length <= 1500, "Текст поста до 1500 символів");
  const ids: number[] = (Array.isArray(p.location_ids) ? p.location_ids : []).map(Number).filter(Number.isInteger);
  must(ids.length, "Виберіть точки");
  const cta = CTA.includes(p.cta_type) ? p.cta_type : null;
  const url = String(p.cta_url ?? "").trim();
  must(!cta || cta === "CALL" || /^https?:\/\//.test(url), "Вкажіть посилання для кнопки (https://…)");
  const day = (s: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? "")) ? `${s}T00:00:00+02:00` : null;
  const starts = day(p.starts_on), ends = day(p.ends_on);
  if (topic !== "STANDARD") {
    must(String(p.title ?? "").trim(), topic === "OFFER" ? "Вкажіть назву пропозиції" : "Вкажіть назву події");
    must(starts && ends && starts <= ends, "Вкажіть дати: з якого по яке число");
  }
  let photo = typeof p.photo_url === "string" && p.photo_url.startsWith("https://") ? p.photo_url : null;
  if (p.photo?.data) photo = await publicPhoto(String(p.photo.data), String(p.photo.mime ?? "image/jpeg"));
  const at = p.publish_at && !Number.isNaN(Date.parse(p.publish_at)) ? new Date(p.publish_at).toISOString() : new Date().toISOString();
  const row = {
    created_by: u.tg_id, author: u.name, topic, title: String(p.title ?? "").trim() || null, summary, cta_type: cta, cta_url: cta && cta !== "CALL" ? url : null,
    photo_url: photo, starts_at: starts, ends_at: ends, coupon: String(p.coupon ?? "").trim() || null, terms: String(p.terms ?? "").trim() || null,
    offer_url: String(p.offer_url ?? "").trim() || null, location_ids: ids, publish_at: at, repeat_weekly: !!p.repeat_weekly, status: "scheduled",
  };
  const { data: post, error } = await db.from("google_posts").insert(row).select("id").single();
  must(!error && post, "Не вдалося зберегти пост");
  await db.from("google_post_targets").insert(ids.map((id) => ({ post_id: post!.id, location_id: id })));
  // Now: published right away (about a second per location); later: the 10-minute schedule picks it up.
  if (Date.parse(at) <= Date.now() + 60000) await processPosts(post!.id);
  return (await postsList()).find((x) => x.id === post!.id);
}

async function setHours(ids: number[], date: string, closed: boolean, open: string, close: string) {
  must(/^\d{4}-\d{2}-\d{2}$/.test(date), "Виберіть дату");
  must(closed || (/^\d{2}:\d{2}$/.test(open) && /^\d{2}:\d{2}$/.test(close)), "Вкажіть години роботи");
  const token = await accessToken();
  must(token, "Google не підключено");
  const locs = (await gLocs()).filter((l) => ids.includes(l.id));
  const t = (s: string) => ({ hours: +s.slice(0, 2), minutes: +s.slice(3, 5) });
  const period = closed ? { startDate: gDate(date), endDate: gDate(date), closed: true }
    : { startDate: gDate(date), openTime: t(open), endDate: gDate(close <= open ? addDays(date, 1) : date), closeTime: t(close) };
  const out: { id: number; name: string; ok: boolean; error?: string }[] = [];
  for (const l of locs) {
    try {
      const cur = await google(`${INFO}/${short(l.gbp_name)}?readMask=specialHours`, token!);
      const keep = (cur.specialHours?.specialHourPeriods ?? []).filter((x: { startDate: { year: number; month: number; day: number } }) => fromG(x.startDate) !== date);
      await google(`${INFO}/${short(l.gbp_name)}?updateMask=specialHours`, token!, { method: "PATCH", body: JSON.stringify({ specialHours: { specialHourPeriods: [...keep, period] } }) });
      await readProfile(token!, l).catch(() => null);
      out.push({ id: l.id, name: l.name, ok: true });
    } catch (e) {
      out.push({ id: l.id, name: l.name, ok: false, error: (e as Error).message.slice(0, 200) });
    }
  }
  return out;
}
async function setProfile(ids: number[], field: "description" | "website", value: string) {
  const v = value.trim();
  if (field === "description") must(v.length <= 750, "Опис до 750 символів");
  else must(!v || /^https?:\/\//.test(v), "Посилання має починатися з https://");
  const token = await accessToken();
  must(token, "Google не підключено");
  const locs = (await gLocs()).filter((l) => ids.includes(l.id));
  const out: { id: number; name: string; ok: boolean; error?: string }[] = [];
  for (const l of locs) {
    try {
      const [mask, body] = field === "description" ? ["profile.description", { profile: { description: v } }] : ["websiteUri", { websiteUri: v }];
      await google(`${INFO}/${short(l.gbp_name)}?updateMask=${mask}`, token!, { method: "PATCH", body: JSON.stringify(body) });
      await readProfile(token!, l).catch(() => null);
      out.push({ id: l.id, name: l.name, ok: true });
    } catch (e) {
      out.push({ id: l.id, name: l.name, ok: false, error: (e as Error).message.slice(0, 200) });
    }
  }
  return out;
}

const CATS = ["FOOD_AND_DRINK", "INTERIOR", "EXTERIOR", "TEAMS", "MENU", "COVER", "LOGO", "ADDITIONAL"];
// deno-lint-ignore no-explicit-any
async function uploadPhoto(u: User, p: any) {
  const ids: number[] = (Array.isArray(p.location_ids) ? p.location_ids : []).map(Number).filter(Number.isInteger);
  must(ids.length, "Виберіть точки");
  const cat = CATS.includes(p.category) ? p.category : "FOOD_AND_DRINK";
  must(p.photo?.data, "Додайте фото");
  const url = await publicPhoto(String(p.photo.data), String(p.photo.mime ?? "image/jpeg"));
  const token = await accessToken();
  must(token, "Google не підключено");
  const locs = (await gLocs()).filter((l) => ids.includes(l.id));
  const errors: { name: string; error: string }[] = [];
  let done = 0;
  for (const l of locs) {
    try {
      await google(`${V4}/${l.gbp_name}/media`, token!, { method: "POST", body: JSON.stringify({ mediaFormat: "PHOTO", locationAssociation: { category: cat }, sourceUrl: url }) });
      done++;
    } catch (e) {
      errors.push({ name: l.name, error: (e as Error).message.slice(0, 200) });
    }
  }
  await db.from("google_uploads").insert({ url, category: cat, location_ids: ids, done, errors, created_by: u.tg_id, author: u.name });
  // The counts on the Photos page are read again for these locations.
  await db.from("google_media").update({ checked_at: "2000-01-01T00:00:00Z" }).in("location_id", ids);
  collectMedia(token!, Date.now() + 40000).catch(console.error);
  return { done, errors, url };
}

// ---- the app's actions (api function): admins see everything; the communication team answers reviews ----
// deno-lint-ignore no-explicit-any
export async function gcabAction(u: User, a: string, p: any): Promise<unknown> {
  const admin = u.role === "admin", staff = admin || u.role === "comms";
  // the «google» role (Валентин) runs the content side: statistics, points, posts, photos, hours and description
  const content = admin || u.role === "google";
  const ids = (x: unknown) => (Array.isArray(x) ? x : []).map(Number).filter(Number.isInteger);
  switch (a) {
    case "g_overview":
      must(content, "Немає доступу");
      return await overview(String(p.month ?? kyivToday().slice(0, 7)));
    case "g_loc":
      must(content, "Немає доступу");
      return await locPage(Number(p.id), String(p.month ?? kyivToday().slice(0, 7)));
    case "g_variants":
      must(staff, "Немає доступу");
      return { variants: await variants(Number(p.key)) };
    case "g_posts":
      must(content, "Немає доступу");
      return await postsList();
    case "g_post_save":
      must(content, "Немає доступу");
      return await savePost(u, p);
    case "g_post_retry": {
      must(content, "Немає доступу");
      const pid = Number(p.post_id);
      await db.from("google_post_targets").update({ state: "waiting", error: null, gname: null, told_at: null }).eq("post_id", pid).in("location_id", ids(p.location_ids)).in("state", ["error", "REJECTED"]);
      await db.from("google_posts").update({ status: "scheduled", publish_at: new Date().toISOString() }).eq("id", pid);
      await processPosts(pid);
      return (await postsList()).find((x) => x.id === pid);
    }
    case "g_post_delete": {
      must(content, "Немає доступу");
      const pid = Number(p.post_id);
      const token = await accessToken();
      const { data: t } = await db.from("google_post_targets").select("location_id,gname").eq("post_id", pid);
      let removed = 0;
      for (const x of t ?? []) {
        if (x.gname && token) {
          try {
            await google(`${V4}/${x.gname}`, token, { method: "DELETE" });
            removed++;
          } catch (e) {
            if (!/404/.test((e as Error).message)) console.error("post delete", (e as Error).message);
          }
        }
      }
      await db.from("google_post_targets").update({ state: "deleted" }).eq("post_id", pid);
      await db.from("google_posts").update({ status: "deleted", repeat_weekly: false }).eq("id", pid);
      return { ok: true, removed };
    }
    case "g_media": {
      must(content, "Немає доступу");
      const { data } = await db.from("google_media").select("*");
      const { data: up } = await db.from("google_uploads").select("*").order("created_at", { ascending: false }).limit(20);
      return { media: data ?? [], uploads: up ?? [] };
    }
    case "g_photo":
      must(content, "Немає доступу");
      return await uploadPhoto(u, p);
    case "g_profiles": {
      must(content, "Немає доступу");
      const { data } = await db.from("google_profile").select("*");
      return data ?? [];
    }
    case "g_hours":
      must(content, "Немає доступу");
      return await setHours(ids(p.location_ids), String(p.date ?? ""), !!p.closed, String(p.open ?? ""), String(p.close ?? ""));
    case "g_profile_set":
      must(content, "Немає доступу");
      return await setProfile(ids(p.location_ids), p.field === "website" ? "website" : "description", String(p.value ?? ""));
    case "g_ai": {
      must(admin, "Немає доступу");
      const month = String(p.month ?? kyivToday().slice(0, 7));
      if (!p.refresh) {
        const { data } = await db.from("google_ai").select("*").eq("month", `${month}-01`).maybeSingle();
        if (data) return data;
        return null;
      }
      return await analyse(month, u.name);
    }
    case "g_settings": {
      must(staff, "Немає доступу");
      const { data } = await db.from("google_settings").select("*").eq("id", 1).maybeSingle();
      const { data: jobs } = await db.from("google_jobs").select("*");
      const { data: auth } = await db.from("google_auth").select("connected_at,last_sync,last_error").maybeSingle();
      const { data: people } = admin ? await db.from("users").select("name,role").eq("active", true).in("role", ["admin", "comms"]) : { data: [] };
      return { settings: data, jobs: jobs ?? [], reviews: auth ?? null, people: people ?? [] };
    }
    case "g_settings_save": {
      must(admin, "Немає доступу");
      const tpl = (Array.isArray(p.templates) ? p.templates : []).map((t: unknown) => String(t ?? "").trim().slice(0, 1000)).filter(Boolean).slice(0, 10);
      must(tpl.length, "Потрібен хоча б один шаблон");
      const row = { auto5: !!p.auto5, auto4: !!p.auto4, templates: tpl, style: String(p.style ?? "").slice(0, 2000), updated_by: u.name, updated_at: new Date().toISOString(), next_tpl: 0 };
      const { data } = await db.from("google_settings").update(row).eq("id", 1).select().single();
      return data;
    }
    case "g_refresh": {
      // The admin asks for fresh data now (photos and profiles; statistics come once a day from Google anyway).
      must(content, "Немає доступу");
      const token = await accessToken();
      must(token, "Google не підключено");
      const deadline = Date.now() + 50000;
      const what = String(p.what ?? "");
      if (what === "media") return await collectMedia(token!, deadline, true);
      if (what === "profile") return await collectProfiles(token!, deadline, true);
      return await collectMetrics(token!, deadline);
    }
  }
  return undefined;
}

