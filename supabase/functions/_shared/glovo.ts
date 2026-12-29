// Glovo reviews from the daily «Відгуки щодня» report, the «беру в роботу» alerts for Glovo and Bolt complaints
// and the daily report about them for the owner, Роман and Юра.
// Glovo emails only a link to its portal, so the owner forwards the .csv to the bot (owner 2026-10-30).
import { negativeReviews } from "./ai.ts";
import { activeLocations, db, esc, hasComment, itemUrl, type Location, tabUrl, tg } from "./common.ts";
import { ownerId } from "./survey.ts";

export const GLOVO_REPORTS = "https://portal.glovoapp.com/report-builder";

// RFC 4180: quoted fields may hold commas, quotes ("") and line breaks (Дрогобич's store name spans three lines).
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

// The header is in the portal's language; the columns are found by name, Ukrainian or English.
const COLS: Record<string, RegExp> = {
  date: /^(дата|date)$/i,
  store: /^(назва закладу|store name|store)$/i,
  storeId: /^(id закладу|store id)$/i,
  order: /^(id замовлення|order id)$/i,
  rating: /^(рейтинг|rating)$/i,
  text: /^(текст відгуку|review text|review)$/i,
};
export function isGlovoReport(text: string): boolean {
  const head = parseCsv(text.slice(0, 2000))[0] ?? [];
  return ["storeId", "order", "text"].every((k) => head.some((h) => COLS[k].test(h.trim())));
}

// A store missing from locations.glovo_ids: match the street in its name, «Kebabtsia / Кебабця (вулиця Валова) [LVI]».
function guessLocation(name: string, locs: Location[]): Location | undefined {
  const inner = (name.match(/\(([^)]*)\)/)?.[1] ?? name).toLowerCase().replace(/\s+/g, " ");
  const words = inner.replace(/\b(вулиця|вул\.|проспект|просп\.|проїзд|бульвар|ukraine|львів|львівська)\b/g, " ")
    .split(/[^a-zа-яіїєґ']+/i).filter((w) => w.length >= 4);
  const hits = locs.filter((l) => [l.name, ...l.aliases].some((n) => words.some((w) => n.toLowerCase().includes(w))));
  return hits.length === 1 ? hits[0] : undefined;
}

export type ImportResult = {
  days: string[]; rows: number; fresh: number; withText: number; negative: number; existing: number; complaints: { id: number; loc: string }[];
  unknown: string[];
};

export async function importGlovo(text: string): Promise<ImportResult> {
  const [head, ...rows] = parseCsv(text);
  const col = (k: string) => head.findIndex((h) => COLS[k].test(h.trim()));
  const ix = Object.fromEntries(Object.keys(COLS).map((k) => [k, col(k)]));
  const locs = await activeLocations();
  const { data: mapped } = await db.from("locations").select("id,glovo_ids").not("glovo_ids", "is", null);
  const byStore = new Map<number, Location>();
  for (const m of mapped ?? []) for (const s of m.glovo_ids ?? []) {
    const l = locs.find((x) => x.id === m.id);
    if (l) byStore.set(s, l);
  }
  const res: ImportResult = { days: [], rows: rows.length, fresh: 0, withText: 0, negative: 0, existing: 0, complaints: [], unknown: [] };
  const texts: { order: string; day: string; body: string; loc?: Location }[] = [];
  for (const r of rows) {
    const order = (r[ix.order] ?? "").trim(), storeId = Number(r[ix.storeId]);
    if (!order || !storeId) continue;
    const storeName = (r[ix.store] ?? "").replace(/\s+/g, " ").trim();
    const day = (r[ix.date] ?? "").trim().slice(0, 10);
    if (!res.days.includes(day)) res.days.push(day);
    let loc = byStore.get(storeId);
    if (!loc) {
      loc = guessLocation(storeName, locs);
      if (loc) {
        // Remember it, so the next report finds the store by its ID.
        const { data: cur } = await db.from("locations").select("glovo_ids").eq("id", loc.id).single();
        await db.from("locations").update({ glovo_ids: [...(cur?.glovo_ids ?? []), storeId] }).eq("id", loc.id);
        byStore.set(storeId, loc);
      } else if (!res.unknown.includes(storeName)) res.unknown.push(storeName);
    }
    const body = (r[ix.text] ?? "").trim();
    const rating = ix.rating >= 0 && r[ix.rating]?.trim() ? Number(r[ix.rating]) : null;
    const { data: ins } = await db.from("glovo_reviews").upsert({
      order_id: order, store_id: storeId, store_name: storeName, location_id: loc?.id ?? null, rated_on: day,
      rating: Number.isFinite(rating) ? rating : null, text: body,
    }, { onConflict: "order_id", ignoreDuplicates: true }).select("order_id");
    if (!ins?.length) continue;
    res.fresh++;
    if (hasComment(body)) texts.push({ order, day, body, loc });
  }
  // Only negative reviews become complaints (owner 2026-10-30); the AI reads the texts, the stars are always 0.
  res.withText = texts.length;
  const verdicts = await negativeReviews(texts.map((x) => x.body));
  for (const [i, x] of texts.entries()) {
    if (!verdicts[i].negative) continue;
    res.negative++;
    if (!x.loc) continue;
    const { data: c } = await db.from("complaints").insert({
      location_id: x.loc.id, channel: "Glovo", happened_on: x.day, text: x.body, topics: verdicts[i].topics,
      source: "glovo", external_id: `glovo:${x.order}`,
    }).select("id").single();
    if (!c) {
      // Already in the app (added by hand earlier): link it instead of making a second one.
      const { data: had } = await db.from("complaints").select("id").eq("external_id", `glovo:${x.order}`).maybeSingle();
      if (had) {
        res.existing++;
        await db.from("glovo_reviews").update({ complaint_id: had.id }).eq("order_id", x.order);
      }
      continue;
    }
    await db.from("glovo_reviews").update({ complaint_id: c.id }).eq("order_id", x.order);
    res.complaints.push({ id: c.id, loc: x.loc.name });
    await alertTake(c.id);
  }
  res.days.sort();
  return res;
}

// ---------- «беру в роботу» ----------
type Comp = { id: number; location_id: number; channel: string; text: string; rating: number | null; source: string; created_by: number | null; taken_by: number | null; taken_at: string | null; created_at: string };

const hm = (iso: string) => new Date(iso).toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit" });

async function alertText(c: Comp, viewer: number, taker: string | null, head = "🔴 <b>Нова скарга"): Promise<string> {
  const { data: loc } = await db.from("locations").select("name").eq("id", c.location_id).single();
  let from = "";
  if (c.source === "glovo") from = "🤖 бот знайшов у звіті Glovo";
  else if (c.source === "bolt") from = "🤖 бот знайшов у Bolt Merchant";
  else if (c.source === "google") from = "🤖 бот знайшов у Google";
  else if (c.created_by) {
    const { data: a } = await db.from("users").select("name").eq("tg_id", c.created_by).maybeSingle();
    from = `додав(ла) ${esc(a?.name ?? "")}`;
  }
  const lines = [
    `${head} · ${esc(c.channel)}</b>`,
    "",
    `<b>Точка:</b> ${esc(loc?.name ?? "")}`,
    from ? `<b>Звідки:</b> ${from}` : "",
    isGoogle(c) && c.rating ? `${"★".repeat(c.rating)}${"☆".repeat(5 - c.rating)} · ${c.rating} з 5` : "",
    `<blockquote>${esc(c.text)}</blockquote>`,
  ].filter((x, i) => x || i === 1);
  // Google: admins only read and mark; Аня й Олена answer in Google (owner 2026-12-28).
  if (isGoogle(c)) lines.push("<i>Відповідають у Google Аня й Олена, вам писати відповідь не треба. Ознайомтеся і натисніть кнопку.</i>");
  if (c.taken_at) {
    const did = isGoogle(c) ? "ознайомилися" : "взяли в роботу";
    lines.push(c.taken_by === viewer ? `✅ <b>Ви ${did} о ${hm(c.taken_at)}</b>`
      : `✅ <b>${isGoogle(c) ? "Ознайомився(лась)" : "Взяв(ла) в роботу"} ${esc(taker ?? "")} о ${hm(c.taken_at)}</b>`);
  }
  return lines.join("\n");
}

// A low Google review sent to the location's admins (from 2026-12-28): the same «taken» mark, but it means «read it».
const isGoogle = (c: Comp) => c.channel === "Google" && c.source === "google";
export const GOOGLE_ALERTS_SINCE = "2026-12-28";

function alertKb(c: Comp, canTake: boolean) {
  const rows = [];
  if (!c.taken_at && canTake) rows.push([{ text: isGoogle(c) ? "👀 Ознайомився(лась)" : "👀 Переглянув, беру в роботу", callback_data: `tk:${c.id}` }]);
  rows.push([{ text: "Відкрити скаргу", web_app: { url: itemUrl(c.id) } }]);
  return { inline_keyboard: rows };
}

async function loadComp(id: number): Promise<Comp | null> {
  const { data } = await db.from("complaints").select("id,location_id,channel,text,rating,source,created_by,taken_by,taken_at,created_at").eq("id", id).maybeSingle();
  return data as Comp | null;
}

// Each new Glovo or Bolt complaint goes only to the location's admins: they react first (owner 2026-10-30).
// The owner, Роман and Юра get one report a day instead (dailyReport). Whoever added it gets the button on their
// own «Збережено» message (skip).
// A location without an admin: its Glovo/Bolt alerts and reminders go to Роман, the operations director
// (2026-11-10: «Приходять Роману нехай йому йдуть»). He is found by name among the active admins.
async function locAdmins(locationId: number): Promise<number[]> {
  const { data: la } = await db.from("user_locations").select("tg_id").eq("location_id", locationId);
  const { data: active } = await db.from("users").select("tg_id").eq("active", true).eq("role", "loc_admin");
  const live = new Set((active ?? []).map((u) => u.tg_id));
  const admins = [...new Set((la ?? []).map((r) => r.tg_id))].filter((t) => live.has(t));
  if (admins.length) return admins;
  const { data: roman } = await db.from("users").select("tg_id").eq("active", true).eq("role", "admin").ilike("name", "роман%").limit(1);
  return (roman ?? []).map((u) => u.tg_id);
}

export async function alertTake(id: number, skip?: number): Promise<number> {
  const c = await loadComp(id);
  if (!c || c.location_id == null) return 0;
  const admins = (await locAdmins(c.location_id)).filter((t) => t !== skip);
  let sent = 0;
  for (const to of admins) {
    const r = await tg("sendMessage", { chat_id: to, parse_mode: "HTML", text: await alertText(c, to, null), reply_markup: alertKb(c, true) })
      .catch(console.error);
    if (!r?.ok) continue;
    sent++;
    await db.from("complaint_alerts").upsert({ complaint_id: c.id, chat_id: to, message_id: r.result.message_id });
  }
  return sent;
}

// The «беру в роботу» button: the first press wins, and every alert about the complaint shows who took it.
export async function take(id: number, by: { tg_id: number; name: string }): Promise<string> {
  const { data: upd } = await db.from("complaints").update({ taken_by: by.tg_id, taken_at: new Date().toISOString() })
    .eq("id", id).is("taken_at", null).select("id");
  const c = await loadComp(id);
  if (!c) return "Скаргу не знайдено";
  const { data: t } = c.taken_by ? await db.from("users").select("name").eq("tg_id", c.taken_by).maybeSingle() : { data: null };
  const { data: alerts } = await db.from("complaint_alerts").select("chat_id,message_id").eq("complaint_id", id);
  for (const a of alerts ?? []) {
    await tg("editMessageText", {
      chat_id: a.chat_id, message_id: a.message_id, parse_mode: "HTML",
      text: await alertText(c, a.chat_id, t?.name ?? null), reply_markup: alertKb(c, false),
    }).catch(console.error);
  }
  if (isGoogle(c)) return upd?.length ? "Відмічено: ознайомилися" : `Уже ознайомився(лась) ${t?.name ?? "інший адмін"}`;
  return upd?.length ? "Взято в роботу" : `Уже взяв(ла) ${t?.name ?? "інший адмін"}`;
}

// A Glovo or Bolt complaint nobody took yet (Bolt added 2026-11-16, owner: «так»; Bolt rows typed in from the sheet are left out): the location's admins are reminded 3 times a day until one of them presses
// «беру в роботу» (owner 2026-11-04: «нагадування по 3 рази на день поки не візьмуть»). Each reminder replaces the
// button on the previous message, so only the newest one can be pressed. A complaint younger than 2 hours waits for
// the next slot. Complaints from before the button existed (2026-10-30) are left alone.
export async function remindTake(today: string, slot: string): Promise<Record<string, unknown>> {
  const { error: dup } = await db.from("bot_announcements").insert({ key: `take-remind-${today}-${slot}`, info: {} });
  if (dup) return { ok: true, sent: 0, reason: "already sent this slot" };
  // Google 1–3★ (owner 2026-12-28): reminded the same way until an admin marks «ознайомився».
  const { data } = await db.from("complaints").select("id").or(`channel.eq.Glovo,source.eq.bolt,and(source.eq.google,created_at.gte.${GOOGLE_ALERTS_SINCE})`).is("taken_at", null).is("resolved_at", null)
    .gte("created_at", "2026-10-30").lt("created_at", new Date(Date.now() - 2 * 3600000).toISOString()).order("created_at");
  let sent = 0, complaints = 0;
  const noAdmins: number[] = [];
  for (const { id } of data ?? []) {
    const c = await loadComp(id);
    // «Без точки»: nobody to remind until a location is set (2026-12-17)
    if (!c || c.location_id == null) continue;
    const admins = await locAdmins(c.location_id);
    if (!admins.length) { noAdmins.push(c.location_id); continue; }
    complaints++;
    const { data: old } = await db.from("complaint_alerts").select("chat_id,message_id").eq("complaint_id", id);
    for (const to of admins) {
      const r = await tg("sendMessage", {
        chat_id: to, parse_mode: "HTML", text: await alertText(c, to, null, isGoogle(c) ? "⏰ <b>Нагадування: з відгуком ще ніхто не ознайомився" : "⏰ <b>Нагадування: скаргу ще ніхто не взяв у роботу"),
        reply_markup: alertKb(c, true),
      }).catch(console.error);
      if (!r?.ok) continue;
      sent++;
      const prev = (old ?? []).find((a) => a.chat_id === to);
      if (prev) await tg("editMessageReplyMarkup", { chat_id: to, message_id: prev.message_id, reply_markup: alertKb(c, false) }).catch(console.error);
      await db.from("complaint_alerts").upsert({ complaint_id: c.id, chat_id: to, message_id: r.result.message_id });
    }
  }
  const escalated = slot === "10" ? await escalateToRoman((data ?? []).map((r) => r.id)) : 0;
  return { ok: true, complaints, sent, no_admins: [...new Set(noAdmins)], escalated };
}

// Complaints nobody took for more than 3 days go to Роман, naming the location and the admins who did not mark them
// (owner 2026-11-29: «якщо хтось не бере в роботу це більше 3 днів пиши роману», «що такато такато локація і адмін
// не відмітилися»; «так»). One message grouped by location, with the 10:00 reminder, every day until they are taken.
async function escalateToRoman(ids: number[]): Promise<number> {
  const { data: roman } = await db.from("users").select("tg_id").eq("active", true).eq("role", "admin").ilike("name", "роман%").limit(1);
  const to = roman?.[0]?.tg_id;
  if (!to) return 0;
  const byLoc = new Map<number, string[]>();
  let n = 0;
  for (const id of ids) {
    const c = await loadComp(id);
    if (!c || c.location_id == null) continue;
    const days = Math.floor((Date.now() - Date.parse(c.created_at)) / 86400000);
    if (days <= 3) continue;
    n++;
    const day = new Date(c.created_at).toLocaleDateString("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit" });
    const t = c.text.replace(/\s+/g, " ").trim();
    const line = `• #${c.id} ${esc(c.channel)}${c.rating ? ` ${c.rating}★` : ""}, ${day} (${days} дн.): «${esc(t.length > 70 ? t.slice(0, 70) + "…" : t)}»`;
    byLoc.set(c.location_id, [...(byLoc.get(c.location_id) ?? []), line]);
  }
  if (!n) return 0;
  const blocks: string[] = [];
  for (const [locId, lines] of byLoc) {
    const { data: loc } = await db.from("locations").select("name").eq("id", locId).single();
    const { data: la } = await db.from("user_locations").select("tg_id").eq("location_id", locId);
    const tgIds = [...new Set((la ?? []).map((r) => r.tg_id))];
    const { data: admins } = tgIds.length
      ? await db.from("users").select("name").in("tg_id", tgIds).eq("active", true).eq("role", "loc_admin")
      : { data: [] };
    const names = (admins ?? []).map((a) => a.name).filter(Boolean);
    blocks.push([`📍 <b>${esc(loc?.name ?? "")}</b>`, `👤 Не відмітилися: ${names.length ? esc(names.join(", ")) : "адміна немає"}`, ...lines].join("\n"));
  }
  // Telegram takes up to 4096 characters per message, so a long list goes in several parts.
  const parts: string[] = [];
  let cur = `🚨 <b>Скарги без «беру в роботу» понад 3 дні: ${n}</b>\n`;
  for (const line of blocks.join("\n\n").split("\n")) {
    if (cur.length + line.length + 1 > 3900) { parts.push(cur); cur = line; } else cur += "\n" + line;
  }
  parts.push(cur);
  let sent = 0;
  for (const [i, text] of parts.entries()) {
    const kb = i === parts.length - 1 ? { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] } : undefined;
    const r = await tg("sendMessage", { chat_id: to, parse_mode: "HTML", text, reply_markup: kb }).catch(console.error);
    if (r?.ok) sent++;
  }
  return sent;
}

export async function takeButtonFor(id: number) {
  const c = await loadComp(id);
  return c ? alertKb(c, true) : undefined;
}

// Evening check of both feeds for the owner (owner 2026-10-30: «ти просто будеш писати мені, що скинь файл»;
// 2026-12-08: «щоб вони самі себе перевіряли і шукали чи не пропустили»). The Chrome extension (Glovo, 18:50) and the
// Gmail script (Bolt, hourly) fetch on their own and also retry older days; at 19:00 this lists every day of the last
// 14 still missing, so only what they could not find is asked for. Sent once a day, and only when something is missing.
export async function remindGlovo(today: string): Promise<Record<string, unknown>> {
  // Only from 19:00 Kyiv: before that yesterday's Glovo (18:50) and Bolt (~13:00) are not due yet, and a run at night
  // (GitHub's schedule came 9 hours late on 2026-12-09) listed them as missing and used up the day's message.
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  if (hour < 19) return { ok: true, sent: 0, reason: "before 19:00 Kyiv" };
  const day = (n: number) => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0, 10);
  const since = day(14);
  const { data: g } = await db.from("glovo_reviews").select("rated_on").gte("rated_on", since).lt("rated_on", today);
  const { data: b } = await db.from("bolt_reviews").select("rated_at").gte("rated_at", `${since}T00:00:00Z`);
  const kyivDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date(iso));
  const haveG = new Set((g ?? []).map((r) => r.rated_on));
  const haveB = new Set((b ?? []).map((r) => kyivDay(r.rated_at)));
  const days = Array.from({ length: 14 }, (_, i) => day(14 - i)); // oldest first, up to yesterday
  // Bolt's file for a day comes at about 13:00 the next day, so by 19:00 yesterday's should be there too.
  const missG = days.filter((d) => !haveG.has(d));
  const missB = days.filter((d) => d >= "2026-11-09" && !haveB.has(d)); // Bolt sends files since 9.11
  if (!missG.length && !missB.length) return { ok: true, sent: 0, reason: "nothing missing" };
  const key = `feeds-check-${today}`;
  const { error: dup } = await db.from("bot_announcements").insert({ key, info: { glovo: missG, bolt: missB } });
  if (dup) return { ok: true, sent: 0, reason: "already sent today", glovo: missG, bolt: missB };
  const owner = await ownerId();
  if (!owner) return { ok: false, sent: 0, reason: "no owner" };
  const dm = (d: string) => d.slice(8, 10) + "." + d.slice(5, 7);
  const lines = ["📥 <b>Не вистачає звітів</b>", ""];
  if (missG.length) lines.push(`<b>Glovo:</b> ${missG.map(dm).join(", ")}`);
  if (missB.length) lines.push(`<b>Bolt:</b> ${missB.map(dm).join(", ")}`);
  lines.push("", "Розширення і скрипт пошти вже шукали їх самі і не знайшли. Перешліть сюди файл за ці дні: Glovo — зі звітів Glovo («Завантажити»), Bolt — з листа «Ratings and Comments».");
  const r = await tg("sendMessage", {
    chat_id: owner, parse_mode: "HTML", text: lines.join("\n"),
    reply_markup: missG.length ? { inline_keyboard: [[{ text: "Відкрити звіти Glovo", url: GLOVO_REPORTS }]] } : undefined,
  });
  return { ok: !!r?.ok, sent: r?.ok ? 1 : 0, glovo: missG, bolt: missB };
}

// One report a day for the owner, Роман and Юра (owner 2026-10-30): Glovo and Bolt complaints added yesterday and
// whether the location's admin took each of them. Sent with the morning digest, once a day.
export async function dailyReport(today: string): Promise<number> {
  const y = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const kyivDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date(iso));
  const { data: near } = await db.from("complaints").select("id,location_id,channel,taken_by,taken_at,created_at")
    .in("channel", ["Glovo", "Bolt"]).gte("created_at", new Date(Date.parse(y) - 86400000).toISOString()).lt("created_at", `${today}T23:59:59Z`).order("location_id");
  const rows = (near ?? []).filter((r) => kyivDay(r.created_at) === y);
  // Bolt 1–2★ with no text are not complaints, but the bosses see them here (owner 2026-11-09: «в звіт додавай просто
  // і пиши просто поставили і не написали причину»). Bolt's file comes ~13:00, so this lists what arrived since yesterday's report.
  const { data: low } = await db.from("bolt_reviews").select("location_id,rating,rated_at").lte("rating", 2).eq("text", "")
    .gte("created_at", new Date(Date.now() - 86400000).toISOString()).order("rated_at");
  if (!rows.length && !low?.length) return 0;
  const { error: dup } = await db.from("bot_announcements").insert({ key: `glovo-day-${today}`, info: { n: rows.length, low: low?.length ?? 0 } });
  if (dup) return 0;
  const locs = await activeLocations();
  const takers = [...new Set(rows.map((r) => r.taken_by).filter(Boolean))];
  const { data: who } = takers.length ? await db.from("users").select("tg_id,name").in("tg_id", takers) : { data: [] };
  const name = (id: number | null) => id == null ? "Без точки" : (locs.find((l) => l.id === id)?.name ?? "").replace(/^Львів, /, "");
  const taken = rows.filter((r) => r.taken_at).length;
  const lines = [`📦 <b>Glovo і Bolt за ${y.slice(8, 10)}.${y.slice(5, 7)}</b>`, "", `Нових скарг: <b>${rows.length}</b>, адміни взяли в роботу: <b>${taken}</b>.`, ""];
  for (const r of rows.slice(0, 15)) {
    const mins = r.taken_at ? Math.max(0, Math.round((Date.parse(r.taken_at) - Date.parse(r.created_at)) / 60000)) : 0;
    const after = mins < 60 ? `${mins} хв` : mins < 1440 ? `${Math.round(mins / 60)} год` : `${Math.round(mins / 1440)} дн`;
    const by = (who ?? []).find((w) => w.tg_id === r.taken_by)?.name ?? "адмін";
    lines.push(`· ${esc(name(r.location_id))} · ${r.channel} · ${r.taken_at ? `✅ ${esc(by)}, через ${after}` : "⏳ ще не взяли"}`);
  }
  if (rows.length > 15) lines.push(`· і ще ${rows.length - 15}`);
  if (low?.length) {
    lines.push("", `⭐ <b>Низькі оцінки Bolt без тексту</b> (${low.length}):`);
    const dm = (iso: string) => new Intl.DateTimeFormat("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit" }).format(new Date(iso));
    for (const r of low.slice(0, 15)) lines.push(`· ${esc(r.location_id ? name(r.location_id) : "невідома точка")} · ${r.rating}★ · ${dm(r.rated_at)} · поставили і не написали причину`);
    if (low.length > 15) lines.push(`· і ще ${low.length - 15}`);
  }
  const owner = await ownerId();
  const { data: bosses } = await db.from("users").select("tg_id").eq("active", true).eq("can_grant", true);
  let sent = 0;
  for (const to of new Set([owner, ...(bosses ?? []).map((b) => b.tg_id)].filter((t): t is number => !!t))) {
    const r = await tg("sendMessage", {
      chat_id: to, parse_mode: "HTML", text: lines.join("\n"),
      reply_markup: { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] },
    }).catch(console.error);
    if (r?.ok) sent++;
  }
  return sent;
}
