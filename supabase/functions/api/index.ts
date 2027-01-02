// Mini-app backend. Every request: POST { initData, action, ...args }; the Telegram user is taken from initData.
import { syncSheet } from "../_shared/sheet.ts";
import { findDuplicate, googleMatch } from "../_shared/dedupe.ts";
import * as XLSX from "npm:xlsx@0.18.5";
import { parseComplaint, reportAnalysis } from "../_shared/ai.ts";
import {
  activeLocations, APP_URL, bootstrapAdmin, channelsFor, CHANNELS, db, esc, getUser, keywordTopics, kyivToday, newCode, ownLocations, redeemCode,
  RESULTS, ROLES, savePhotos, telegramUser, tg, TOPICS, type User,
} from "../_shared/common.ts";
import { FEEDBACK_KB, followUp, inviteText, locked, MIN, ownerId, SETS, setOf, type SurveyUser } from "../_shared/survey.ts";
import { aiDraft, loadReview, mayReply, sendReply } from "../_shared/greviews.ts";
import { gcabAction, isGcabFail } from "../_shared/gcab.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });

class Fail extends Error {}
const must = (ok: unknown, msg: string) => {
  if (!ok) throw new Fail(msg);
};
const isStaff = (u: User) => u.role === "admin" || u.role === "comms";

// Screenshots sent by the app: up to 6 per complaint (a long chat takes several). Older app versions send one as `photo`.
const MAX_PHOTOS = 6;
// deno-lint-ignore no-explicit-any
function photosIn(p: any): { data: string; mime: string }[] {
  const list = Array.isArray(p.photos) ? p.photos : p.photo ? [p.photo] : [];
  return list.filter((x: { data?: unknown }) => x && typeof x.data === "string" && x.data)
    .slice(0, MAX_PHOTOS).map((x: { data: string; mime?: string }) => ({ data: x.data, mime: String(x.mime || "image/jpeg") }));
}

function monthRange(month: string): [string, string] {
  must(/^\d{4}-\d{2}$/.test(month), "Невірний місяць");
  const [y, m] = month.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return [`${month}-01`, `${next}-01`];
}
function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}

// Only what this user may see: a location admin sees their location, an operator sees what they entered.
// deno-lint-ignore no-explicit-any
function scope(q: any, u: User) {
  const own = ownLocations(u);
  if (own) return q.in("location_id", own.length ? own : [-1]);
  return q;
}

let botName = "";
async function botUsername(): Promise<string> {
  if (!botName) botName = (await tg("getMe", {})).result?.username ?? "";
  return botName;
}

async function monthData(u: User, month: string) {
  const [from] = monthRange(shiftMonth(month, -1));
  const [, to] = monthRange(month);
  const [sixFrom] = monthRange(shiftMonth(month, -5));
  const locations = await activeLocations();
  const cols = "id,location_id,channel,happened_on,text,topics,solution,result,who,photo_path,photo_paths,rating,source,created_by,created_at,resolved_at,taken_by,taken_at";
  const { data: items } = await scope(db.from("complaints").select(cols), u)
    .gte("happened_on", from).lt("happened_on", to).order("happened_on", { ascending: false }).order("id", { ascending: false });
  const { data: hist } = await scope(db.from("complaints").select("location_id,happened_on"), u)
    .gte("happened_on", sixFrom).lt("happened_on", to);
  const counts: Record<string, number> = {};
  for (const r of hist ?? []) {
    const k = `${r.location_id}|${String(r.happened_on).slice(0, 7)}`;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  const { data: google } = await db.from("google_monthly").select("*").gte("month", sixFrom).lt("month", to);
  const { data: checks } = await db.from("checks_monthly").select("*").gte("month", from).lt("month", to);
  // App order ratings per location and month: all of them, and how many were negative (1–3 stars).
  // Read in pages: the server returns at most 1000 rows per request, and a month has hundreds of ratings.
  const rated: { location_id: number; rated_on: string; rating: number }[] = [];
  for (let at = 0;; at += 1000) {
    const { data: page } = await scope(db.from("app_ratings").select("location_id,rated_on,rating"), u)
      .gte("rated_on", sixFrom).lt("rated_on", to).order("id").range(at, at + 999);
    rated.push(...(page ?? []));
    if ((page ?? []).length < 1000) break;
  }
  const app: Record<string, { n: number; neg: number; sum: number }> = {};
  for (const r of rated) {
    const k = `${r.location_id}|${String(r.rated_on).slice(0, 7)}`;
    const x = app[k] ??= { n: 0, neg: 0, sum: 0 };
    x.n++;
    x.sum += r.rating;
    if (r.rating <= 3) x.neg++;
  }
  const { data: staff } = await db.from("users").select("name,role").eq("active", true).in("role", ["admin", "comms"]);
  // Names of whoever added or took a complaint, so the app can always show «хто додав» (also for people whose access was switched off).
  const authors = [...new Set((items ?? []).flatMap((r: { created_by: number | null; taken_by: number | null }) => [r.created_by, r.taken_by]).filter(Boolean))];
  const { data: who } = authors.length ? await db.from("users").select("tg_id,name").in("tg_id", authors) : { data: [] };
  const people: Record<string, string> = {};
  for (const p of who ?? []) people[p.tg_id] = p.name;
  return {
    month,
    locations: ownLocations(u) ? locations.filter((l) => ownLocations(u)!.includes(l.id)) : locations,
    items: items ?? [],
    counts,
    google: google ?? [],
    checks: checks ?? [],
    app,
    who: (staff ?? []).map((s) => s.name),
    people,
  };
}

async function exportMonth(u: User, month: string) {
  const [from, to] = monthRange(month);
  const locations = await activeLocations();
  const { data: rows } = await scope(db.from("complaints").select("*"), u)
    .gte("happened_on", from).lt("happened_on", to).order("happened_on");
  const { data: google } = await db.from("google_monthly").select("*").eq("month", from);
  const { data: checks } = await db.from("checks_monthly").select("*").eq("month", from);
  const aoa: (string | number)[][] = [["ЗАКЛАД", "ДАТА", "СОЦМЕРЕЖА", "СУТЬ ПРОБЛЕМИ", "РІШЕННЯ", "РЕЗУЛЬТАТ", "ХТО ВІВ"]];
  for (const l of locations) {
    const mine = (rows ?? []).filter((r: { location_id: number }) => r.location_id === l.id);
    const g = (google ?? []).find((x) => x.location_id === l.id);
    const c = (checks ?? []).find((x) => x.location_id === l.id);
    if (!mine.length && !g && !c) continue;
    aoa.push([l.name]);
    for (const r of mine) {
      aoa.push(["", r.happened_on.split("-").reverse().join("."), r.channel, r.text, r.solution, r.result, r.who]);
    }
    if (g) {
      aoa.push([`відгуків у Google - ${g.total ?? ""} (нових ${g.new_reviews ?? ""})`]);
      aoa.push([`Позитивні - ${g.positive ?? ""}`], [`Негативні - ${g.negative ?? ""}`]);
      aoa.push([`Початкова оцінка місяця - ${g.start_rating ?? ""}`], [`Кінцева оцінка місяця - ${g.end_rating ?? ""}`]);
    }
    if (c) aoa.push([`Чеків за місяць - ${c.checks}; скарг - ${mine.length} (${c.checks ? ((mine.length / c.checks) * 100).toFixed(2) : "—"}%)`]);
    aoa.push([]);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 28 }, { wch: 11 }, { wch: 16 }, { wch: 60 }, { wch: 45 }, { wch: 28 }, { wch: 12 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, month);
  const bytes: ArrayBuffer = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  const form = new FormData();
  form.append("chat_id", String(u.tg_id));
  form.append("caption", `Скарги за ${month}`);
  form.append("document", new Blob([bytes]), `vidguky-${month}.xlsx`);
  const res = await fetch(`https://api.telegram.org/bot${Deno.env.get("TELEGRAM_BOT_TOKEN")}/sendDocument`, { method: "POST", body: form });
  must((await res.json()).ok, "Не вдалося надіслати файл. Спершу відкрийте чат з ботом і натисніть «Старт».");
}

// Monthly PDF report (owner 2026-12-01: «PDF замість Excel, із усім детально, без втрати»). The app builds the PDF
// from this data with report-pdf.js (in the browser: the server has a 2 s CPU limit), then sends it back to be posted.
// Every review of the month from every source; a location admin gets only their own locations.
// Any run of whole months (owner 2027-01-01: «за будь-який період … за будь-яку локацію»): p.from..p.to, up to 12 months,
// compared with the same number of months just before; p.locs narrows it to chosen locations (within the user's own).
const REPORT_MAX_MONTHS = 12;
function reportRange(p: Record<string, unknown>) {
  const fromM = String(p.from ?? p.month ?? ""), toM = String(p.to ?? p.month ?? "");
  monthRange(fromM); monthRange(toM);
  must(fromM <= toM, "Початок періоду пізніше за кінець");
  must(toM <= kyivToday().slice(0, 7), "Цей місяць ще не настав");
  const [fy, fm] = fromM.split("-").map(Number), [ty, tm] = toM.split("-").map(Number);
  const n = (ty - fy) * 12 + (tm - fm) + 1;
  must(n <= REPORT_MAX_MONTHS, `Не більше ${REPORT_MAX_MONTHS} місяців за раз`);
  const locs = Array.isArray(p.locs) ? [...new Set(p.locs.map(Number).filter((x) => Number.isInteger(x) && x > 0))] : [];
  return { fromM, toM, n, locs };
}
async function reportData(u: User, p: Record<string, unknown>) {
  const R = reportRange(p);
  const month = R.toM;
  const from = monthRange(R.fromM)[0], to = monthRange(R.toM)[1];
  // Month borders at Kyiv midnight (UTC+2 in winter, +3 in summer).
  const kyivMidnight = (day: string) => {
    const guess = new Date(`${day}T00:00:00Z`);
    const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", hour12: false }).format(guess));
    return new Date(guess.getTime() - h * 3600_000).toISOString();
  };
  const fromTs = kyivMidnight(from), toTs = kyivMidnight(to);
  const mine = ownLocations(u);
  const own = R.locs.length ? (mine ? R.locs.filter((id) => mine.includes(id)) : R.locs) : mine;
  must(!R.locs.length || (own && own.length), "Немає доступу до цих точок");
  // The chosen locations, or the user's own; complaints without a location only in the whole-network report.
  // deno-lint-ignore no-explicit-any
  const scope = (q: any, _u: User) => own ? q.in("location_id", own.length ? own : [-1]) : q;
  // deno-lint-ignore no-explicit-any
  async function all(make: () => any, order: string): Promise<any[]> {
    const out = [];
    for (let at = 0;; at += 1000) {
      const { data, error } = await make().order(order).range(at, at + 999);
      must(!error, "Не вдалося прочитати відгуки");
      out.push(...(data ?? []));
      if ((data ?? []).length < 1000) return out;
    }
  }
  const locs = (await activeLocations()).filter((l) => !own || own.includes(l.id)).map((l) => ({ id: l.id, name: l.name }));
  const comps = await all(() => scope(db.from("complaints").select("id,location_id,channel,happened_on,text,topics,solution,result,who,rating,external_id,taken_by,created_by,created_at,resolved_at"), u)
    .gte("happened_on", from).lt("happened_on", to), "id");
  const ids = [...new Set(comps.flatMap((c) => [c.taken_by, c.created_by]).filter(Boolean))];
  const { data: who } = ids.length ? await db.from("users").select("tg_id,name").in("tg_id", ids) : { data: [] };
  const nm = new Map((who ?? []).map((x) => [x.tg_id, x.name]));
  const app = await all(() => scope(db.from("app_ratings").select("id,location_id,rated_on,rating,comment,external_id"), u).gte("rated_on", from).lt("rated_on", to), "id");
  const g = await all(() => scope(db.from("google_reviews").select("id,gbp_name,location_id,rating,text,author,published_at,reply,reply_at"), u)
    .gte("published_at", fromTs).lt("published_at", toTs), "published_at");
  const glovo = await all(() => scope(db.from("glovo_reviews").select("order_id,location_id,rated_on,text,complaint_id"), u).gte("rated_on", from).lt("rated_on", to), "order_id");
  const bolt = await all(() => scope(db.from("bolt_reviews").select("id,location_id,rated_at,rating,text,tags,complaint_id"), u).gte("rated_at", fromTs).lt("rated_at", toTs), "rated_at");
  // Previous month and monthly figures, for «було → стало» in the report.
  const pFromM = shiftMonth(R.fromM, -R.n), pFrom = monthRange(pFromM)[0], pTo = from;
  const prevC = await all(() => scope(db.from("complaints").select("id,location_id,channel,text,topics"), u).gte("happened_on", pFrom).lt("happened_on", pTo), "id");
  const prevRated = await all(() => scope(db.from("app_ratings").select("id,location_id,rating,comment"), u).gte("rated_on", pFrom).lt("rated_on", pTo), "id");
  const prevApp: Record<string, { l: number; n: number; s: number; t: number }> = {};
  for (const r of prevRated) {
    const x = prevApp[r.location_id] ??= { l: r.location_id, n: 0, s: 0, t: 0 };
    x.n++; x.s += r.rating; if (String(r.comment ?? "").trim()) x.t++;
  }
  const { data: gmAll } = await scope(db.from("google_monthly").select("location_id,month,total,new_reviews,start_rating,end_rating"), u).gte("month", from).lt("month", to).order("month");
  const { data: ckAll } = await scope(db.from("checks_monthly").select("location_id,month,checks"), u).gte("month", pFrom).lt("month", to);
  // Google per location over the period: rating at the start of the first month → end of the last, new reviews summed.
  const gmBy = new Map<number, { location_id: number; month: string; total: number; new_reviews: number; start_rating: number | null; end_rating: number | null }>();
  for (const x of gmAll ?? []) {
    const y = gmBy.get(x.location_id);
    if (!y) gmBy.set(x.location_id, { ...x, month: "cur" });
    else { y.total = x.total; y.new_reviews = (y.new_reviews ?? 0) + (x.new_reviews ?? 0); y.end_rating = x.end_rating; if (y.start_rating == null) y.start_rating = x.start_rating; }
  }
  const gm = [...gmBy.values()];
  // Checks summed per location for the period and for the period before it.
  const ckBy = new Map<string, { location_id: number; month: string; checks: number }>();
  for (const x of ckAll ?? []) {
    const m = x.month >= from ? "cur" : "prev", k = `${x.location_id}|${m}`;
    const y = ckBy.get(k); if (y) y.checks += x.checks ?? 0; else ckBy.set(k, { location_id: x.location_id, month: m, checks: x.checks ?? 0 });
  }
  const ck = [...ckBy.values()];
  const topicsOf = (c: { text: string; topics: string[] | null }) => (c.topics?.length ? c.topics : keywordTopics(c.text ?? ""));
  const glovoN: Record<string, number> = {};
  for (const r of glovo) glovoN[r.location_id ?? 0] = (glovoN[r.location_id ?? 0] ?? 0) + 1;
  return {
    month, from: R.fromM, to: R.toM, months: R.n, only: R.locs.length > 0, made: new Date().toISOString(), locs,
    c: comps.sort((a, b) => a.happened_on.localeCompare(b.happened_on) || a.id - b.id).map((c) => ({
      id: c.id, l: c.location_id, ch: c.channel, d: c.happened_on, t: c.text, tp: topicsOf(c), s: c.solution, r: c.result, w: c.who, st: c.rating, x: c.external_id,
      tk: c.taken_by ? nm.get(c.taken_by) ?? null : null, by: c.created_by ? nm.get(c.created_by) ?? null : null, ca: c.created_at, ra: c.resolved_at,
    })),
    app: app.map((r) => ({ l: r.location_id, d: r.rated_on, st: r.rating, t: r.comment, x: r.external_id })),
    g: g.map((r) => ({ id: r.id, gn: r.gbp_name, l: r.location_id, d: r.published_at, st: r.rating, t: r.text, a: r.author, rp: r.reply, rpa: r.reply_at })),
    glovo: glovo.filter((r) => String(r.text ?? "").trim()).sort((a, b) => a.rated_on.localeCompare(b.rated_on))
      .map((r) => ({ l: r.location_id, d: r.rated_on, t: r.text, cid: r.complaint_id })),
    glovo_n: Object.entries(glovoN).map(([l, n]) => ({ l: Number(l) || null, n })),
    bolt: bolt.map((r) => ({ l: r.location_id, d: r.rated_at, st: r.rating, t: r.text, tg: r.tags, cid: r.complaint_id })),
    prev: { c: prevC.map((c) => ({ l: c.location_id, ch: c.channel, tp: topicsOf(c) })), app: Object.values(prevApp) },
    gm: (gm ?? []).map((x) => ({ l: x.location_id, m: x.month, total: x.total, nw: x.new_reviews, a: x.start_rating, b: x.end_rating })),
    checks: (ck ?? []).map((x) => ({ l: x.location_id, m: x.month, n: x.checks })),
  };
}

async function reportSend(u: User, month: string, pdf: string, caption: string) {
  // File name part: «2026-12», «2026-10_2026-12», optionally with a short location slug.
  must(/^\d{4}-\d{2}(_\d{4}-\d{2})?(-[a-z0-9-]{1,40})?$/.test(month), "Невірний період");
  must(typeof pdf === "string" && pdf.length > 100 && pdf.length < 30_000_000, "Файл не сформувався");
  const bytes = Uint8Array.from(atob(pdf), (ch) => ch.charCodeAt(0));
  must(new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-", "Файл не сформувався");
  const form = new FormData();
  form.append("chat_id", String(u.tg_id));
  form.append("caption", String(caption || `Відгуки за ${month}`).slice(0, 900));
  form.append("document", new Blob([bytes], { type: "application/pdf" }), `vidguky-${month}.pdf`);
  const res = await fetch(`https://api.telegram.org/bot${Deno.env.get("TELEGRAM_BOT_TOKEN")}/sendDocument`, { method: "POST", body: form });
  const sent = (await res.json()).ok === true;
  // The same file for downloading right in the app (Telegram downloadFile needs a link), kept in the private photos bucket.
  const path = `reports/${u.tg_id}/vidguky-${month}-${Date.now()}.pdf`;
  let url: string | null = null;
  const up = await db.storage.from("photos").upload(path, bytes, { contentType: "application/pdf", upsert: true });
  if (!up.error) url = (await db.storage.from("photos").createSignedUrl(path, 3600, { download: `vidguky-${month}.pdf` })).data?.signedUrl ?? null;
  must(sent || url, "Не вдалося надіслати файл. Спершу відкрийте чат з ботом і натисніть «Старт».");
  return { sent, url, name: `vidguky-${month}.pdf` };
}

// All survey answers and app remarks in one Excel file, sent to the asker in Telegram (owner 2026-10-27: a clean
// file Claude can read in full). One sheet per question set, the questions written out in full.
async function sendSurveyFile(u: User) {
  const { data: users } = await db.from("users").select("*").eq("active", true).order("created_at");
  const { data: answers } = await db.from("survey_answers").select("tg_id,q,answer,asked,updated_at").order("q");
  const { data: feedback } = await db.from("app_feedback").select("*").order("created_at");
  const { data: ul } = await db.from("user_locations").select("tg_id,location_id");
  const locName = new Map((await activeLocations()).map((l) => [l.id, l.name]));
  const kyiv = (iso?: string | null) => iso ? new Date(iso).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", dateStyle: "short", timeStyle: "short" }) : "";
  const people = ((users ?? []) as SurveyUser[]).filter((x) => setOf(x) !== "none");
  const locsOf = (x: SurveyUser) => (ul ?? []).filter((r) => r.tg_id === x.tg_id).map((r) => locName.get(r.location_id) ?? "").filter(Boolean).join(", ");
  const wb = XLSX.utils.book_new();
  const add = (name: string, aoa: unknown[][], cols: number[]) => {
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = cols.map((wch) => ({ wch }));
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(aoa.length - 1, 0), c: cols.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  };
  add("Хто пройшов", [["Ім'я", "Роль", "Набір питань", "Точки", "Запрошено", "Опитування", "Екскурсія", "Відповідей"],
    ...people.map((x) => [x.name, ROLES[x.role] ?? x.role, SETS[setOf(x)]?.who ?? setOf(x), locsOf(x), kyiv(x.survey_due_at), kyiv(x.survey_done_at) || "ще ні", kyiv(x.tour_done_at) || "ще ні",
      (answers ?? []).filter((a) => a.tg_id === x.tg_id).length])], [22, 18, 18, 40, 16, 16, 16, 11]);
  for (const [key, set] of Object.entries(SETS)) {
    if (!set.q.length) continue;
    const rows: unknown[][] = [];
    for (const x of people.filter((x) => setOf(x) === key)) {
      for (const a of (answers ?? []).filter((a) => a.tg_id === x.tg_id)) {
        rows.push([x.name, locsOf(x), a.q + 1, set.q[a.q]?.t ?? "", set.q[a.q]?.q ?? "", a.answer, a.asked ?? "", kyiv(a.updated_at)]);
      }
    }
    if (rows.length) add(set.who, [["Хто", "Точки", "№", "Тема", "Питання", "Відповідь", "Уточнення від ШІ", "Коли"], ...rows], [20, 30, 4, 18, 50, 90, 40, 15]);
  }
  add("Зауваження до апки", [["Коли", "Хто", "Роль", "Зауваження"],
    ...(feedback ?? []).map((f) => [kyiv(f.created_at), f.name, ROLES[((users ?? []) as SurveyUser[]).find((x) => x.tg_id === f.tg_id)?.role ?? ""] ?? "", f.text])], [16, 22, 18, 100]);
  const bytes: ArrayBuffer = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  const form = new FormData();
  form.append("chat_id", String(u.tg_id));
  form.append("caption", `Опитування команди: ${people.filter((x) => x.survey_done_at).length} з ${people.length} пройшли. Перешліть цей файл Claude.`);
  form.append("document", new Blob([bytes]), `opytuvannia-${kyivToday()}.xlsx`);
  const res = await fetch(`https://api.telegram.org/bot${Deno.env.get("TELEGRAM_BOT_TOKEN")}/sendDocument`, { method: "POST", body: form });
  must((await res.json()).ok, "Не вдалося надіслати файл. Спершу відкрийте чат з ботом і натисніть «Старт».");
}

async function surveyState(u: SurveyUser) {
  const set = setOf(u);
  if (!u.survey_due_at || set === "none" || !SETS[set]) return { locked: false };
  const { data: answers } = await db.from("survey_answers").select("q,answer,asked").eq("tg_id", u.tg_id);
  // Joined through the shared link: name and locations come first.
  const pick = u.role === "loc_admin" && !u.locs_confirmed_at;
  return {
    locked: locked(u), set, who: SETS[set].who, min: MIN, questions: SETS[set].q, answers: answers ?? [],
    done: !!u.survey_done_at, toured: !!u.tour_done_at,
    ...(pick ? { pick: true, maxLocs: MAX_LOCS, locations: (await activeLocations()).map((l) => ({ id: l.id, name: l.name, city: l.city })), taken: Object.fromEntries(await takenLocs(u.tg_id)) } : {}),
  };
}

// Up to 4: one admin runs four locations, the rest three (owner 2026-10-26).
const MAX_LOCS = 4;
async function validLocs(ids: unknown): Promise<number[]> {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(Number))];
  const active = new Set((await activeLocations()).map((l) => l.id));
  must(want.length && want.every((id) => active.has(id)), "Виберіть свої точки");
  must(want.length <= MAX_LOCS, `Не більше ${MAX_LOCS} точок`);
  return want;
}
// A location already held by another active location admin can't be picked again (owner 2026-10-26).
async function takenLocs(except: number): Promise<Map<number, string>> {
  const { data: rows } = await db.from("user_locations").select("location_id,users!inner(tg_id,name,active,role,locs_confirmed_at)")
    .neq("tg_id", except).eq("users.active", true).eq("users.role", "loc_admin").not("users.locs_confirmed_at", "is", null);
  // deno-lint-ignore no-explicit-any
  return new Map((rows ?? []).map((r: any) => [r.location_id, r.users.name]));
}
async function setLocs(tgId: number, ids: number[]) {
  await db.from("user_locations").delete().eq("tg_id", tgId);
  await db.from("user_locations").insert(ids.map((location_id) => ({ tg_id: tgId, location_id })));
}

const GOOGLE_ROLE_ACTIONS = ["g_overview", "g_loc", "g_posts", "g_post_save", "g_post_retry", "g_post_delete", "g_media", "g_photo", "g_profiles", "g_hours", "g_profile_set", "g_refresh"];
const GRANT_ONLY = "Доступ дають тільки власник, Роман і Юра";

// deno-lint-ignore no-explicit-any
async function handle(u: User, a: string, p: any): Promise<unknown> {
  const su = u as SurveyUser;
  // Until the survey and the tour are done, only they are open (owner 2026-10-24).
  if (locked(su) && !["me", "locs_pick", "survey_save", "survey_finish", "tour_done"].includes(a)) throw new Fail("Спершу пройдіть знайомство з апкою");
  // Role «google» (Валентин, owner 2026-12-17): the Google cabinet only — no complaints, no review replies, no AI, no settings.
  if (u.role === "google") {
    if (a === "data") return { month: p.month, locations: await activeLocations(), items: [], counts: {}, google: [], checks: [], app: {}, who: [], people: {} };
    if (!["me", ...GOOGLE_ROLE_ACTIONS].includes(a)) throw new Fail("Немає доступу");
  }
  switch (a) {
    case "me":
      return { user: u, roles: ROLES, channels: channelsFor(u.role), allChannels: CHANNELS, topics: TOPICS, results: RESULTS, bot: await botUsername(), today: kyivToday(), survey: await surveyState(su) };

    case "locs_pick": {
      must(u.role === "loc_admin" && !su.locs_confirmed_at, "Точки вже вибрано");
      const name = String(p.name ?? "").trim().replace(/\s+/g, " ");
      must(name.length >= 2 && name.length <= 40, "Напишіть ім'я");
      const ids = await validLocs(p.location_ids);
      const taken = await takenLocs(u.tg_id);
      const clash = ids.find((id) => taken.has(id));
      if (clash) {
        const l = (await activeLocations()).find((x) => x.id === clash);
        throw new Fail(`Точку ${l?.name.replace(/^Львів, /, "") ?? ""} вже зайняв(ла) ${taken.get(clash)}. Якщо це помилка, напишіть власнику.`);
      }
      await setLocs(u.tg_id, ids);
      await db.from("users").update({ name, location_id: ids[0], locs_confirmed_at: new Date().toISOString() }).eq("tg_id", u.tg_id);
      // The owner sees every newcomer and can take the access back with one tap (owner 2026-10-26: start at once, notify).
      const owner = await ownerId();
      if (owner && owner !== u.tg_id) {
        const names = (await activeLocations()).filter((l) => ids.includes(l.id)).map((l) => l.name.replace(/^Львів, /, ""));
        await tg("sendMessage", {
          chat_id: owner, parse_mode: "HTML",
          text: `👤 <b>Новий адмін точки</b>\n${esc(name)}${u.username ? ` (@${esc(u.username)})` : ""}\nТочки: ${esc(names.join(", "))}\n\nЯкщо це не ваш адмін або точки не ті, приберіть доступ або поправте точки в «Налаштування → Доступи».`,
          reply_markup: { inline_keyboard: [[{ text: "Прибрати доступ", callback_data: `rm:${u.tg_id}` }]] },
        }).catch(console.error);
      }
      return { ok: true };
    }

    case "survey_save": {
      const set = SETS[setOf(su)];
      must(set, "Опитування для вас немає");
      const q = Number(p.q);
      must(Number.isInteger(q) && q >= 0 && q < set.q.length, "Невідоме питання");
      const text = String(p.text ?? "").trim();
      must(text.length >= MIN, `Напишіть детальніше, хоча б ${MIN} символів`);
      const { data: was } = await db.from("survey_answers").select("asked").eq("tg_id", u.tg_id).eq("q", q).maybeSingle();
      // One follow-up per question at most: once asked, the next save goes through.
      const ask = was?.asked ? null : await followUp(set.q[q].q, text);
      await db.from("survey_answers").upsert({ tg_id: u.tg_id, q, answer: text, asked: ask ?? was?.asked ?? null, updated_at: new Date().toISOString() });
      return { ok: true, ask };
    }
    case "survey_finish": {
      const set = SETS[setOf(su)];
      must(set, "Опитування для вас немає");
      const { count } = await db.from("survey_answers").select("q", { count: "exact", head: true }).eq("tg_id", u.tg_id);
      must((count ?? 0) >= set.q.length, "Дайте відповідь на всі питання");
      if (!su.survey_done_at) await db.from("users").update({ survey_done_at: new Date().toISOString() }).eq("tg_id", u.tg_id);
      await syncSheet().catch(console.error);
      return { ok: true };
    }
    case "tour_done":
      must(su.survey_done_at || !su.survey_due_at, "Спершу пройдіть опитування");
      if (!su.tour_done_at) {
        await db.from("users").update({ tour_done_at: new Date().toISOString() }).eq("tg_id", u.tg_id);
        const owner = await ownerId();
        if (owner && owner !== u.tg_id && setOf(su) === "tour") {
          await tg("sendMessage", { chat_id: owner, text: `✅ ${u.name} пройшов екскурсію, кабінет відкрито.` }).catch(console.error);
        }
        await tg("sendMessage", {
          chat_id: u.tg_id, parse_mode: "HTML",
          text: "✅ <b>Кабінет відкрито</b>\n\nДякуємо за відповіді! Скарги можна додавати просто тут: перешліть скриншот або текст.\n\nЯкщо є зауваження до апки, натисніть кнопку «Зауваження до апки» внизу.",
          reply_markup: FEEDBACK_KB,
        }).catch(console.error);
      }
      return { ok: true };

    case "survey_team": {
      must(u.role === "admin", "Немає доступу");
      const { data: users } = await db.from("users").select("*").eq("active", true).order("created_at");
      const { data: answers } = await db.from("survey_answers").select("tg_id,q,answer,asked,updated_at");
      const { data: feedback } = await db.from("app_feedback").select("*").order("created_at", { ascending: false }).limit(100);
      return {
        sets: SETS,
        people: (users ?? []).map((x: SurveyUser) => ({
          tg_id: x.tg_id, name: x.name, role: x.role, location_id: x.location_id, set: setOf(x),
          due: x.survey_due_at, done: x.survey_done_at, toured: x.tour_done_at,
          answers: (answers ?? []).filter((r: { tg_id: number }) => r.tg_id === x.tg_id),
        })),
        feedback: feedback ?? [],
      };
    }
    case "survey_file":
      must(u.role === "admin", "Немає доступу");
      await sendSurveyFile(u);
      return { ok: true };
    case "survey_invite": {
      must(u.role === "admin", "Немає доступу");
      const ids: number[] = (Array.isArray(p.tg_ids) ? p.tg_ids : []).map(Number).filter(Boolean);
      must(ids.length, "Оберіть, кого запросити");
      const { data: users } = await db.from("users").select("*").eq("active", true).in("tg_id", ids);
      let sent = 0;
      for (const x of (users ?? []) as SurveyUser[]) {
        if (setOf(x) === "none" || x.survey_done_at) continue;
        if (!x.survey_due_at) await db.from("users").update({ survey_due_at: new Date().toISOString() }).eq("tg_id", x.tg_id);
        const r = await tg("sendMessage", {
          chat_id: x.tg_id, parse_mode: "HTML", text: inviteText(x),
          reply_markup: { inline_keyboard: [[{ text: "Пройти опитування", web_app: { url: APP_URL } }]] },
        }).catch(console.error);
        if (r?.ok) sent++;
      }
      return { ok: true, sent };
    }

    case "data":
      return monthData(u, p.month);

    case "photo": {
      const { data: c } = await scope(db.from("complaints").select("photo_path,photo_paths"), u).eq("id", p.id).maybeSingle();
      must(c?.photo_path, "Фото немає");
      const paths: string[] = c!.photo_paths?.length ? c!.photo_paths : [c!.photo_path];
      const { data } = await db.storage.from("photos").createSignedUrls(paths, 600);
      const urls = (data ?? []).map((x) => x.signedUrl).filter(Boolean);
      return { url: urls[0], urls };
    }

    case "parse":
      return parseComplaint(await activeLocations(), { text: p.text, images: photosIn(p) });

    case "add": {
      const own = ownLocations(u);
      const locId = own ? (own.length === 1 ? own[0] : own.includes(Number(p.location_id)) ? Number(p.location_id) : null) : Number(p.location_id) || null;
      // A location admin always picks one of their points; anyone else may leave it empty — «Без точки», set later (2026-12-17).
      must(locId || !own, "Виберіть точку");
      must(channelsFor(u.role).includes(p.channel), "Виберіть канал");
      const text = String(p.text ?? "").trim();
      must(text, "Опишіть суть проблеми");
      const solution = String(p.solution ?? "").trim();
      const row = {
        location_id: locId,
        channel: p.channel,
        happened_on: /^\d{4}-\d{2}-\d{2}$/.test(p.date ?? "") ? p.date : kyivToday(),
        text,
        topics: Array.isArray(p.topics) && p.topics.length ? p.topics.filter((t: string) => TOPICS.includes(t)) : keywordTopics(text),
        solution,
        result: solution ? (RESULTS.includes(p.result) ? p.result : "Владнано") : "",
        who: solution ? String(p.who || u.name) : "",
        resolved_at: solution ? new Date().toISOString() : null,
        rating: Number.isInteger(p.rating) && p.rating > 0 ? p.rating : null,
        source: "app",
        created_by: u.tg_id,
        external_id: null as string | null,
      };
      // A Google review typed by hand takes the real date, stars and id of that review (2026-11-11 check).
      if (row.channel === "Google" && locId) {
        const g = await googleMatch(locId!, text, row.happened_on);
        if (g) {
          row.external_id = g.external_id;
          if (g.happened_on) row.happened_on = g.happened_on;
          row.rating ??= g.rating;
        }
      }
      const dup = await findDuplicate(row);
      if (dup) {
        const { data: old } = await db.from("complaints").select().eq("id", dup).single();
        return { ...old, duplicate: true };
      }
      const { data, error } = await db.from("complaints").insert(row).select().single();
      must(!error, "Не вдалося зберегти");
      const photos = photosIn(p);
      if (photos.length) {
        const paths = await savePhotos(data.id, photos.map((x) => ({ bytes: Uint8Array.from(atob(x.data), (c) => c.charCodeAt(0)), mime: x.mime })));
        data.photo_path = paths[0] ?? null;
        data.photo_paths = paths;
      }
      return data;
    }

    // A complaint added without a location gets one later: by staff or by whoever added it (2026-12-17).
    case "set_loc": {
      const { data: c } = await db.from("complaints").select("location_id,created_by").eq("id", p.id).maybeSingle();
      must(c, "Скаргу не знайдено");
      must(isStaff(u) || c!.created_by === u.tg_id, "Точку вказує комунікаційник або той, хто додав скаргу");
      must(c!.location_id == null, "У цієї скарги точка вже є");
      const locId = Number(p.location_id);
      must((await activeLocations()).some((l) => l.id === locId), "Виберіть точку");
      const { data, error } = await db.from("complaints").update({ location_id: locId, updated_at: new Date().toISOString() })
        .eq("id", p.id).is("location_id", null).select().single();
      must(!error && data, "Не вдалося зберегти");
      return data;
    }

    case "save": {
      if (!isStaff(u)) {
        // whoever added a complaint writes its solution (owner 2026-12-02: «треба щоб всі могли … оператори»);
        // a location admin on any complaint of their own points, whatever the channel: app ratings, Glovo, Bolt…
        // (Оля 2026-11-23 for app ratings; owner 2026-12-11: «всі адміни на такі ситуації матимуть можливість писати»)
        const { data: c } = await db.from("complaints").select("location_id,created_by").eq("id", p.id).maybeSingle();
        must(c && (c.created_by === u.tg_id ||
          (u.role === "loc_admin" && (ownLocations(u) ?? []).includes(c.location_id))),
          "Рішення до цієї скарги записує той, хто її додав, адмін точки або комунікаційник");
      }
      const solution = String(p.solution ?? "").trim();
      must(solution && RESULTS.includes(p.result), "Запишіть рішення і виберіть результат");
      const { data, error } = await db.from("complaints").update({
        solution, result: p.result, who: String(p.who ?? ""), updated_at: new Date().toISOString(), resolved_at: new Date().toISOString(),
      }).eq("id", p.id).select().single();
      must(!error, "Не вдалося зберегти");
      return data;
    }

    case "export":
      await exportMonth(u, p.month);
      return { ok: true };
    case "report_data":
      return await reportData(u, p);
    case "report_ai": {
      // The client builds the month's numbers from report_data; the AI writes the conclusions from them.
      const facts = p.facts;
      must(facts && typeof facts === "object" && JSON.stringify(facts).length < 200_000, "Немає даних для аналізу");
      return { ai: await reportAnalysis(facts) };
    }
    case "report_send":
      return await reportSend(u, String(p.name ?? p.month ?? ""), p.pdf, String(p.caption ?? ""));

    case "collabs": {
      const { data } = await db.from("collabs").select("*").order("happened_on", { ascending: false }).limit(200);
      return data ?? [];
    }
    case "collab_add": {
      must(isStaff(u), "Немає доступу");
      must(String(p.event ?? "").trim(), "Опишіть подію");
      const row = {
        happened_on: /^\d{4}-\d{2}-\d{2}$/.test(p.date ?? "") ? p.date : kyivToday(),
        event: String(p.event).trim(), partner: String(p.partner ?? ""), ours: String(p.ours ?? ""), theirs: String(p.theirs ?? ""),
        pros: String(p.pros ?? ""), cons: String(p.cons ?? ""), result: String(p.result ?? ""), created_by: u.tg_id,
      };
      const { data } = await db.from("collabs").insert(row).select().single();
      return data;
    }

    // ---- Google reviews (owner 2026-11-25): the team sees every review, answers in the bot, records the outcome here ----
    case "google_list": {
      must(isStaff(u), "Немає доступу");
      // 60 days by default; the Google cabinet can ask for half a year, a year or all (owner 2026-12-17).
      // Or one calendar month (p.month "YYYY-MM", Kyiv time), the default of the cabinet (owner 2026-12-17).
      const days = Math.min(3650, Math.max(1, Number(p.days) || 60));
      let since = new Date(Date.now() - days * 86400000).toISOString();
      let until = "9999-12-31T00:00:00Z";
      const mk = String(p.month ?? "");
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(mk)) {
        // Kyiv midnight on the 1st: +03:00 in April–October (summer time), +02:00 otherwise
        const off = (m: number) => (m >= 4 && m <= 10 ? "+03:00" : "+02:00");
        const y = Number(mk.slice(0, 4)), m = Number(mk.slice(5, 7));
        const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
        since = new Date(`${mk}-01T00:00:00${off(m)}`).toISOString();
        until = new Date(`${ny}-${String(nm).padStart(2, "0")}-01T00:00:00${off(nm)}`).toISOString();
      }
      const rows = [];
      for (let at = 0; at < 6000; at += 1000) {
        const { data: page } = await db.from("google_reviews")
          .select("key,location_id,rating,text,author,published_at,reply,reply_at,replied_by,complaint_id,result,note,notified_at,locations(name)")
          .gte("published_at", since).lt("published_at", until).order("published_at", { ascending: false }).range(at, at + 999);
        rows.push(...(page ?? []));
        if ((page ?? []).length < 1000) break;
      }
      const data = rows;
      // deno-lint-ignore no-explicit-any
      return (data ?? []).map(({ locations, ...r }: any) => ({ ...r, loc: locations?.name ?? "" }));
    }
    // Answer a Google review from the app, the same way as from the bot: an AI draft, then the reply goes to Google.
    case "google_draft": {
      const r = await loadReview(Number(p.key));
      must(r && await mayReply(u), "Немає доступу");
      const text = await aiDraft(r!);
      must(text, "Не вийшло скласти варіант, напишіть самі");
      return { text };
    }
    case "google_reply": {
      const r = await loadReview(Number(p.key));
      must(r && await mayReply(u), "Немає доступу");
      const text = String(p.text ?? "").trim().slice(0, 4000);
      must(text, "Напишіть текст відповіді");
      await sendReply(r!, text, u);
      const { data } = await db.from("google_reviews").select("reply,reply_at,replied_by,result").eq("key", r!.key).single();
      return data;
    }
    case "google_save": {
      must(isStaff(u), "Немає доступу");
      const key = Number(p.key);
      must(Number.isInteger(key), "Немає відгуку");
      const { data } = await db.from("google_reviews").update({ result: String(p.result ?? "").slice(0, 200) || null, note: String(p.note ?? "").slice(0, 2000) || null })
        .eq("key", key).select("key,result,note").maybeSingle();
      must(data, "Відгук не знайдено");
      return data;
    }

    // ---- administrator only ----
    case "users": {
      must(u.role === "admin", "Немає доступу");
      const { data: users } = await db.from("users").select("*").eq("active", true).order("created_at");
      const { data: invites } = await db.from("invites").select("*").is("used_by", null).eq("shared", false).order("created_at", { ascending: false });
      const { data: ul } = await db.from("user_locations").select("tg_id,location_id");
      const locsOf = (id: number) => (ul ?? []).filter((r) => r.tg_id === id).map((r) => r.location_id);
      return { users: (users ?? []).map((x) => ({ ...x, location_ids: locsOf(x.tg_id) })), invites: invites ?? [] };
    }
    case "invite": {
      must(u.role === "admin" && su.can_grant, GRANT_ONLY);
      must(ROLES[p.role], "Виберіть роль");
      must(p.role !== "loc_admin" || p.location_id, "Виберіть точку");
      must(String(p.name ?? "").trim(), "Вкажіть ім'я");
      const code = newCode();
      await db.from("invites").insert({ code, role: p.role, location_id: p.role === "loc_admin" ? p.location_id : null, name: String(p.name).trim(), created_by: u.tg_id });
      return { code, link: `https://t.me/${await botUsername()}?start=${code}` };
    }
    case "admin_link": {
      must(u.role === "admin" && su.can_grant, GRANT_ONLY);
      let { data: inv } = await db.from("invites").select("code,uses,closed_at").eq("shared", true).maybeSingle();
      if (!inv) {
        const code = newCode();
        await db.from("invites").insert({ code, role: "loc_admin", name: "Адміни точок (спільне посилання)", shared: true, created_by: u.tg_id });
        inv = { code, uses: 0, closed_at: null };
      }
      return { link: `https://t.me/${await botUsername()}?start=${inv.code}`, uses: inv.uses, closed: !!inv.closed_at };
    }
    case "admin_link_set":
      must(u.role === "admin" && su.can_grant, GRANT_ONLY);
      await db.from("invites").update({ closed_at: p.open ? null : new Date().toISOString() }).eq("shared", true);
      return { ok: true };
    case "user_locs": {
      must(u.role === "admin" && su.can_grant, GRANT_ONLY);
      const { data: x } = await db.from("users").select("role").eq("tg_id", p.tg_id).maybeSingle();
      must(x?.role === "loc_admin", "Точки є тільки в адмінів точок");
      const ids = await validLocs(p.location_ids);
      await setLocs(Number(p.tg_id), ids);
      await db.from("users").update({ location_id: ids[0], locs_confirmed_at: new Date().toISOString() }).eq("tg_id", p.tg_id);
      return { ok: true };
    }
    case "invite_del":
      must(u.role === "admin" && su.can_grant, GRANT_ONLY);
      await db.from("invites").delete().eq("code", p.code).is("used_by", null);
      return { ok: true };
    case "user_off":
      must(u.role === "admin" && su.can_grant, GRANT_ONLY);
      must(p.tg_id !== u.tg_id, "Себе вимкнути не можна");
      await db.from("users").update({ active: false }).eq("tg_id", p.tg_id);
      return { ok: true };
    case "checks_save": {
      must(u.role === "admin", "Немає доступу");
      const [from] = monthRange(p.month);
      const rows = Object.entries(p.values ?? {})
        .filter(([, v]) => v !== "" && v !== null && Number(v) >= 0)
        .map(([id, v]) => ({ location_id: Number(id), month: from, checks: Math.round(Number(v)) }));
      if (rows.length) await db.from("checks_monthly").upsert(rows);
      return { ok: true };
    }
    case "loc_save": {
      must(u.role === "admin", "Немає доступу");
      const name = String(p.name ?? "").trim();
      must(name, "Вкажіть назву");
      const row = {
        name,
        city: String(p.city ?? "").trim() || name.split(",")[0].trim(),
        aliases: String(p.aliases ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      };
      const q = p.id ? db.from("locations").update(row).eq("id", p.id) : db.from("locations").insert(row);
      const { error } = await q;
      must(!error, "Така точка вже є");
      return { ok: true };
    }
    case "loc_all": {
      must(u.role === "admin", "Немає доступу");
      const { data } = await db.from("locations").select("*").order("name");
      return data ?? [];
    }
  }
  // Google cabinet (owner 2026-12-17): statistics, posts, photos, profiles, AI, settings.
  if (String(a).startsWith("g_")) {
    const r = await gcabAction(u, a, p);
    if (r !== undefined) return r;
  }
  throw new Fail("Невідома дія");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method === "GET") {
    // Keep-alive ping from the GitHub schedule: touches the database so the free project is not paused.
    const { count } = await db.from("locations").select("id", { count: "exact", head: true });
    return json({ ok: true, locations: count });
  }
  try {
    const p = await req.json();
    const from = await telegramUser(p.initData);
    if (!from) return json({ error: "Відкрийте апку через бота в Telegram" }, 401);
    let u = await getUser(from.id);
    if (!u && p.action === "redeem") {
      u = await redeemCode(String(p.code ?? ""), from);
      if (!u) return json({ error: "Код не підходить або вже використаний" }, 400);
      return json({ ok: true });
    }
    if (!u) u = await bootstrapAdmin(from);
    if (!u) return json({ needCode: true }, 403);
    return json(await handle(u, p.action, p));
  } catch (e) {
    if (e instanceof Fail || isGcabFail(e)) return json({ error: (e as Error).message }, 400);
    console.error(e);
    return json({ error: "Помилка сервера, спробуйте ще раз" }, 500);
  }
});
