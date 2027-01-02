// Telegram webhook for @kebabtsia_vidguky_bot.
// A person sends a screenshot or text → AI fills location, channel and the complaint → buttons to fix and save.
// GET ?setup=1 (called by the deploy workflow) points the webhook and the menu button at this function.
import { syncSheet } from "../_shared/sheet.ts";
import { findDuplicate, googleMatch } from "../_shared/dedupe.ts";
import { importGirlsSheet } from "../_shared/girlsheet.ts";
import { b64, parseComplaint } from "../_shared/ai.ts";
import { listChats, onGroupMessage, onMembership } from "../_shared/uployal.ts";
import {
  activeLocations, APP_URL, bootstrapAdmin, channelsFor, db, getUser, glovoKey, itemUrl, kyivToday, type Location, ownLocations, redeemCode, ROLES,
  savePhoto, tabUrl, tg, tgFile, type User, webhookSecret,
} from "../_shared/common.ts";
import { recipients } from "../_shared/uployal.ts";
import { type BoltRow, importBolt, parseBoltReport } from "../_shared/bolt.ts";
import { alertTake, dailyReport, type ImportResult, importGlovo, isGlovoReport, remindGlovo, remindTake, take, takeButtonFor } from "../_shared/glovo.ts";
import { FEEDBACK_BTN, FEEDBACK_KB, inviteText, locked, ownerId, setOf, type SurveyUser } from "../_shared/survey.ts";
import { connectLink } from "../_shared/googlerev.ts";
import { onReviewButton, onReviewText } from "../_shared/greplybot.ts";
import { remindGoogle } from "../_shared/greviews.ts";
import { ackGoogleIntro, onBacklogTake, sendBacklogPick, sendGoogleHowto, sendGoogleIntro } from "../_shared/gintro.ts";

type Draft = {
  loc: number | null;
  ch: string | null;
  text: string;
  date: string;
  topics: string[];
  rating: number | null;
  photo: string | null; // Telegram file_id
  msg?: number;          // the draft's message, to update it after the text is corrected
  awaitText?: boolean;   // «Текст» pressed: the next message from this person replaces the text
};

const PAGE = 10;
const openApp = { text: "📊 Відкрити апку", web_app: { url: APP_URL } };
const googleApp = { text: "📍 Відкрити Google-кабінет", web_app: { url: `${APP_URL}?tab=google` } };
const startBtn = (u: SurveyUser) => ({ text: setOf(u) === "tour" ? "Почати екскурсію" : "Почати", web_app: { url: APP_URL } });
async function tellOwner(text: string, about: number) {
  const id = await ownerId();
  if (id && id !== about) await tg("sendMessage", { chat_id: id, parse_mode: "HTML", text }).catch(console.error);
}

function esc(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
}

function draftText(d: Draft, locs: Location[]): string {
  const loc = locs.find((l) => l.id === d.loc);
  const [y, m, day] = d.date.split("-");
  const lines = [
    "✨ <b>Перевірте скаргу</b>",
    "",
    `<b>Точка:</b> ${loc ? esc(loc.name) : "<i>не визначено, виберіть кнопкою</i>"}`,
    `<b>Канал:</b> ${d.ch ? esc(d.ch) : "<i>не визначено, виберіть кнопкою</i>"}${d.rating ? ` · ${"★".repeat(d.rating)}` : ""}`,
    `<b>Дата:</b> ${day}.${m}.${y}`,
  ];
  if (d.topics.length) lines.push(`<b>Тема:</b> ${esc(d.topics.join(", "))}`);
  lines.push(`<blockquote>${esc(d.text || "(без тексту)")}</blockquote>`);
  lines.push(d.awaitText ? "✏️ Надішліть правильний текст скарги наступним повідомленням."
    : d.loc && d.ch ? "Усе вірно? ШІ нічого не зберігає сам, натисніть «Зберегти»." : "Виберіть точку і канал, потім «Зберегти».");
  return lines.join("\n");
}

function draftKeyboard(id: number, d: Draft, u: User) {
  const rows = [];
  if (d.loc && d.ch && d.text) rows.push([{ text: "✓ Зберегти", callback_data: `s:${id}` }]);
  const edit = [];
  if ((ownLocations(u)?.length ?? 2) > 1) edit.push({ text: "Точка", callback_data: `lp:${id}:0` });
  edit.push({ text: "Канал", callback_data: `c:${id}` });
  edit.push({ text: "Текст", callback_data: `t:${id}` });
  rows.push(edit);
  rows.push([{ text: "✖ Скасувати", callback_data: `x:${id}` }]);
  return { inline_keyboard: rows };
}

async function showDraft(chat: number, msgId: number | null, id: number, d: Draft, u: User) {
  const locs = await activeLocations();
  const body = { chat_id: chat, text: draftText(d, locs), parse_mode: "HTML", reply_markup: draftKeyboard(id, d, u) };
  if (msgId) await tg("editMessageText", { ...body, message_id: msgId });
  else {
    const sent = await tg("sendMessage", body);
    if (sent.result?.message_id) await storeDraft(id, { ...d, msg: sent.result.message_id });
  }
}

async function loadDraft(id: number, u: User): Promise<Draft | null> {
  const { data } = await db.from("bot_drafts").select("data").eq("id", id).eq("tg_id", u.tg_id).maybeSingle();
  return (data?.data as Draft) ?? null;
}
async function storeDraft(id: number, d: Draft) {
  await db.from("bot_drafts").update({ data: d }).eq("id", id);
}

// What the bot answers after a Glovo report is imported, from a forwarded file or from the Chrome extension.
function glovoSummary(r: ImportResult, via = "") {
  const dm = (d: string) => d.split("-").reverse().slice(0, 2).join(".");
  const lines = [`📥 <b>Звіт Glovo${r.days.length ? ` за ${r.days.map(dm).join(", ")}` : ""}</b>`, ""];
  if (via) lines.splice(1, 0, via);
  if (!r.rows) lines.push("У звіті немає відгуків.");
  else if (!r.fresh) lines.push(`Усі ${r.rows} відгуків уже були додані раніше.`);
  else {
    lines.push(`Нових відгуків: <b>${r.fresh}</b>, з них з текстом: <b>${r.withText}</b>, негативних: <b>${r.negative}</b>.`);
    if (r.complaints.length) {
      lines.push("", `Нові скарги (${r.complaints.length}):`);
      for (const c of r.complaints) lines.push(`· №${c.id} ${esc(c.loc)}`);
      lines.push("", "Адміни точок отримали сповіщення. Вам, Роману та Юрі завтра зранку прийде звіт за день.");
    } else lines.push("", "Нових скарг немає.");
    if (r.existing) lines.push(`Уже були в апці раніше: ${r.existing}.`);
  }
  if (r.unknown.length) lines.push("", `⚠️ Не знайшов точку для: ${r.unknown.map(esc).join("; ")}. Їхні скарги не додано, напишіть розробнику.`);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] } };
}

// deno-lint-ignore no-explicit-any
async function onMessage(msg: any) {
  if (msg.chat?.type !== "private") return;
  const chat = msg.chat.id;
  const from = msg.from;
  const text: string = (msg.text ?? msg.caption ?? "").trim();
  let u = await getUser(from.id);

  if (text.startsWith("/start")) {
    const code = text.split(/\s+/)[1];
    if (!u) {
      try {
        u = await bootstrapAdmin(from);
      } catch (e) {
        console.error(e);
        await tg("sendMessage", { chat_id: chat, text: `Технічна помилка сервера: ${(e as Error).message}. Перешліть це повідомлення розробнику.` });
        return;
      }
    }
    if (!u && code) u = await redeemCode(code, from);
    if (!u) {
      await tg("sendMessage", { chat_id: chat, text: "Вітаю! Щоб користуватися ботом, потрібен код доступу. Попросіть його в адміністратора і надішліть сюди." });
      return;
    }
    const su = u as SurveyUser;
    if (locked(su)) {
      await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", text: inviteText(su), reply_markup: { inline_keyboard: [[startBtn(su)]] } });
      await tg("sendMessage", { chat_id: chat, text: "Якщо маєте зауваження до апки, натисніть кнопку внизу.", reply_markup: FEEDBACK_KB });
      if (code && setOf(su) === "tour") await tellOwner(`👋 ${esc(u.name)} відкрив бота й отримав привітання та екскурсію.`, u.tg_id);
      return;
    }
    if (u.role === "google") {
      await tg("sendMessage", {
        chat_id: chat, parse_mode: "HTML",
        text: `Вітаю, ${esc(u.name)}! Ваша роль: <b>${ROLES[u.role]}</b>.\n\n` +
          "В апці вам відкрито розділ Google: статистика й сторінки всіх точок, публікації (новини й акції одразу на всі або вибрані точки), фото, графік і опис у Google.\n\n" +
          "Натисніть кнопку нижче, щоб відкрити.",
        reply_markup: { inline_keyboard: [[googleApp]] },
      });
      if (code) await tellOwner(`👋 ${esc(u.name)} відкрив бота: доступ «${ROLES[u.role]}» (тільки розділ Google).`, u.tg_id);
      return;
    }
    await tg("sendMessage", {
      chat_id: chat,
      parse_mode: "HTML",
      text: `Вітаю, ${esc(u.name)}! Ваша роль: <b>${ROLES[u.role]}</b>.\n\n` +
        "Щоб додати скаргу, надішліть сюди скриншот або текст відгуку. Я сам визначу точку і канал, а ви підтвердите кнопкою.\n\n" +
        "Усі скарги, аналітика і рішення в апці.",
      reply_markup: { inline_keyboard: [[openApp]] },
    });
    await tg("sendMessage", { chat_id: chat, text: "Якщо маєте зауваження до апки, натисніть кнопку внизу.", reply_markup: FEEDBACK_KB });
    return;
  }

  if (!u) {
    const joined = text ? await redeemCode(text, from) : null;
    await tg("sendMessage", joined
      ? { chat_id: chat, text: `Готово, доступ відкрито. Ваша роль: ${ROLES[joined.role]}. Надсилайте скриншоти скарг сюди.`, reply_markup: { inline_keyboard: [[openApp]] } }
      : { chat_id: chat, text: "Код не підходить. Попросіть новий код в адміністратора і надішліть його сюди." });
    return;
  }

  // Remarks about the app: the button, then the next message (text or screenshot) within half an hour.
  const su = u as SurveyUser & { feedback_wait_at: string | null };
  if (text === FEEDBACK_BTN || text === "/feedback") {
    await db.from("users").update({ feedback_wait_at: new Date().toISOString() }).eq("tg_id", u.tg_id);
    await tg("sendMessage", { chat_id: chat, text: "Напишіть зауваження одним повідомленням: що незручно, що змінити, що додати. Можна прикласти скриншот.", reply_markup: FEEDBACK_KB });
    return;
  }
  if (su.feedback_wait_at && Date.now() - Date.parse(su.feedback_wait_at) < 30 * 60000 && (text || msg.photo)) {
    await db.from("users").update({ feedback_wait_at: null }).eq("tg_id", u.tg_id);
    await db.from("app_feedback").insert({ tg_id: u.tg_id, name: u.name, text: text || "(скриншот без тексту)" });
    await tg("sendMessage", { chat_id: chat, text: "Дякуємо! Зауваження збережено, ми його врахуємо.", reply_markup: FEEDBACK_KB });
    await syncSheet().catch(console.error);
    const { data: owner } = await db.from("users").select("tg_id").eq("survey_set", "none").eq("role", "admin").order("created_at").limit(1).maybeSingle();
    if (owner && owner.tg_id !== u.tg_id) {
      await tg("sendMessage", { chat_id: owner.tg_id, parse_mode: "HTML", text: `💬 <b>Зауваження до апки</b> від ${esc(u.name)}` }).catch(console.error);
      await tg("copyMessage", { chat_id: owner.tg_id, from_chat_id: chat, message_id: msg.message_id }).catch(console.error);
    }
    return;
  }
  // Role «google» (Валентин): no complaints through the bot, only the Google section of the app.
  if (u.role === "google") {
    await tg("sendMessage", { chat_id: chat, text: "Ваш доступ: розділ Google в апці (точки, фото, публікації, графік). Скарги тут не приймаються.", reply_markup: { inline_keyboard: [[googleApp]] } });
    return;
  }
  // A reply to a Google review, typed after «✍️ Відповісти».
  if (text && !msg.photo && !text.startsWith("/") && await onReviewText(chat, u, text)) return;

  // Survey not passed yet: complaints wait until the cabinet opens (owner 2026-10-24).
  if (locked(su) && setOf(su) !== "none") {
    await tg("sendMessage", {
      chat_id: chat, text: "Спершу пройдіть коротке знайомство з апкою, після нього можна буде додавати скарги.",
      reply_markup: { inline_keyboard: [[{ text: "Пройти опитування", web_app: { url: APP_URL } }]] },
    });
    return;
  }

  // «Текст» was pressed on a draft: this message is the corrected text.
  if (text && !msg.photo) {
    const { data: waiting } = await db.from("bot_drafts").select("id,data").eq("tg_id", u.tg_id).eq("data->>awaitText", "true")
      .gte("created_at", new Date(Date.now() - 6 * 3600000).toISOString()).order("id", { ascending: false }).limit(1).maybeSingle();
    if (waiting) {
      const d = { ...(waiting.data as Draft), text, awaitText: false };
      await storeDraft(waiting.id, d);
      if (d.msg) await tg("deleteMessage", { chat_id: chat, message_id: d.msg }).catch(() => {});
      await showDraft(chat, null, waiting.id, { ...d, msg: undefined }, u);
      return;
    }
  }

  // The key for the Chrome extension that sends the Glovo report by itself (owner 2026-10-30). Only the owner gets one.
  if (text === "/glovo_key") {
    await tg("sendMessage", u.role === "admin"
      ? { chat_id: chat, parse_mode: "HTML", text: "🧩 Ключ для розширення «Кебабця: звіт Glovo»:\n\n" +
        `<code>${await glovoKey(u.tg_id)}</code>\n\nНатисніть на ключ, щоб скопіювати, і вставте його в розширення. Нікому його не пересилайте.` }
      : { chat_id: chat, text: "Ключ для розширення Glovo видається лише власнику." });
    return;
  }

  // Connects the Google Business Profile once (all reviews + replies). Only an admin; the link works 30 minutes.
  if (text === "/google") {
    await tg("sendMessage", u.role === "admin"
      ? { chat_id: chat, parse_mode: "HTML",
        text: "🔗 <b>Підключення Google</b>\n\nНатисніть кнопку і увійдіть у Google під поштою, де видно всі точки «Кебабця». " +
          "Пароль вводите лише на сторінці Google. Потім натисніть «Дозволити». Кнопка працює 30 хвилин.",
        reply_markup: { inline_keyboard: [[{ text: "Підключити Google", url: await connectLink(u.tg_id) }]] } }
      : { chat_id: chat, text: "Google підключає власник." });
    return;
  }

  // Bolt's daily «Ratings_and_Comments» .xlsx, forwarded by hand when the Gmail script did not send it.
  if (msg.document && /\.xlsx$/i.test(msg.document.file_name ?? "")) {
    if (u.role !== "admin") {
      await tg("sendMessage", { chat_id: chat, text: "Звіти Bolt завантажує власник. Скарги надсилайте скриншотом або текстом." });
      return;
    }
    await tg("sendChatAction", { chat_id: chat, action: "typing" });
    const report = parseBoltReport((await tgFile(msg.document.file_id)).bytes);
    if (!report) {
      await tg("sendMessage", { chat_id: chat, text: "Це не схоже на звіт Bolt «Ratings and Comments». Надішліть файл із листа Bolt." });
      return;
    }
    const { res: _, ...summary } = await boltReportSummary(report);
    await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", ...summary });
    return;
  }

  // The Glovo «Відгуки щодня» report forwarded as a .csv file (owner 2026-10-30).
  if (msg.document && /\.csv$/i.test(msg.document.file_name ?? "")) {
    if (u.role !== "admin") {
      await tg("sendMessage", { chat_id: chat, text: "Звіти Glovo завантажує власник. Скарги надсилайте скриншотом або текстом." });
      return;
    }
    await tg("sendChatAction", { chat_id: chat, action: "typing" });
    const f = await tgFile(msg.document.file_id);
    const csv = new TextDecoder("utf-8").decode(f.bytes);
    if (!isGlovoReport(csv)) {
      await tg("sendMessage", { chat_id: chat, text: "Це не схоже на звіт Glovo «Відгуки щодня». Надішліть файл, завантажений зі звітів Glovo." });
      return;
    }
    await tg("sendMessage", { chat_id: chat, parse_mode: "HTML", ...glovoSummary(await importGlovo(csv)) });
    return;
  }

  const photoId: string | null = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id
    : msg.document?.mime_type?.startsWith("image/") ? msg.document.file_id : null;
  if (!photoId && !text) {
    await tg("sendMessage", { chat_id: chat, text: "Надішліть скриншот або текст скарги." });
    return;
  }

  await tg("sendChatAction", { chat_id: chat, action: "typing" });
  const locs = await activeLocations();
  let image;
  if (photoId) {
    const f = await tgFile(photoId);
    image = { data: b64(f.bytes), mime: f.mime };
  }
  const p = await parseComplaint(locs, { text, image });
  const allowed = channelsFor(u.role);
  const own = ownLocations(u);
  const d: Draft = {
    loc: own ? (own.length === 1 ? own[0] : own.includes(p.location_id ?? -1) ? p.location_id : null) : p.location_id,
    ch: p.channel && allowed.includes(p.channel) ? p.channel : allowed.length === 1 ? allowed[0] : null,
    text: p.text || text,
    date: p.date ?? kyivToday(),
    topics: p.topics,
    rating: p.rating,
    photo: photoId,
  };
  const { data } = await db.from("bot_drafts").insert({ tg_id: u.tg_id, data: d }).select("id").single();
  await showDraft(chat, null, data!.id, d, u);
}

// deno-lint-ignore no-explicit-any
async function onCallback(cb: any) {
  const u = await getUser(cb.from.id);
  const chat = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  const [kind, idStr, arg] = String(cb.data ?? "").split(":");
  const id = Number(idStr);
  if (!u || !chat) return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Немає доступу" });
  // The owner takes back access from someone who joined through the shared link.
  if (kind === "rm") {
    if (u.role !== "admin" || !(u as SurveyUser).can_grant || id === u.tg_id) return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Доступ міняють тільки власник, Роман і Юра" });
    const { data: x } = await db.from("users").update({ active: false }).eq("tg_id", id).select("name").maybeSingle();
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Доступ прибрано" });
    await tg("editMessageText", { chat_id: chat, message_id: msgId, text: `🚫 Доступ прибрано: ${x?.name ?? ""}. Ця людина більше не бачить апку.` });
    return;
  }
  if (kind === "gr") return await onReviewButton(cb, chat, msgId, u, id, arg);
  if (kind === "gi") return await ackGoogleIntro(cb, chat, msgId, u, tellOwner);
  if (kind === "gt") return await onBacklogTake(cb, chat, msgId, u, kyivToday(), tellOwner);
  if (kind === "tk") {
    const note = await take(id, u);
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: note });
    return;
  }
  const d = await loadDraft(id, u);
  if (!d) {
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Ця чернетка вже неактуальна" });
    return;
  }

  if (kind === "x") {
    await db.from("bot_drafts").delete().eq("id", id);
    await tg("editMessageText", { chat_id: chat, message_id: msgId, text: "Скасовано." });
  } else if (kind === "v") {
    await showDraft(chat, msgId, id, d, u);
  } else if (kind === "t") {
    d.awaitText = true;
    await storeDraft(id, d);
    await showDraft(chat, msgId, id, d, u);
  } else if (kind === "lp") {
    const own = ownLocations(u);
    const locs = (await activeLocations()).filter((l) => !own || own.includes(l.id));
    const page = Number(arg) || 0;
    const slice = locs.slice(page * PAGE, page * PAGE + PAGE);
    const rows = [];
    for (let i = 0; i < slice.length; i += 2) {
      rows.push(slice.slice(i, i + 2).map((l) => ({ text: l.name.replace("Львів, ", ""), callback_data: `ls:${id}:${l.id}` })));
    }
    const nav = [];
    if (page > 0) nav.push({ text: "← Назад", callback_data: `lp:${id}:${page - 1}` });
    if ((page + 1) * PAGE < locs.length) nav.push({ text: "Далі →", callback_data: `lp:${id}:${page + 1}` });
    if (nav.length) rows.push(nav);
    rows.push([{ text: "↩ До скарги", callback_data: `v:${id}` }]);
    await tg("editMessageText", { chat_id: chat, message_id: msgId, text: "Виберіть точку:", reply_markup: { inline_keyboard: rows } });
  } else if (kind === "ls") {
    if (!ownLocations(u) || ownLocations(u)!.includes(Number(arg))) d.loc = Number(arg);
    await storeDraft(id, d);
    await showDraft(chat, msgId, id, d, u);
  } else if (kind === "c") {
    const chs = channelsFor(u.role);
    const rows = [];
    for (let i = 0; i < chs.length; i += 2) {
      rows.push(chs.slice(i, i + 2).map((c, j) => ({ text: c, callback_data: `cs:${id}:${i + j}` })));
    }
    rows.push([{ text: "↩ До скарги", callback_data: `v:${id}` }]);
    await tg("editMessageText", { chat_id: chat, message_id: msgId, text: "Виберіть канал:", reply_markup: { inline_keyboard: rows } });
  } else if (kind === "cs") {
    d.ch = channelsFor(u.role)[Number(arg)] ?? d.ch;
    await storeDraft(id, d);
    await showDraft(chat, msgId, id, d, u);
  } else if (kind === "s") {
    if (!d.loc || !d.ch || !d.text) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Спершу виберіть точку і канал" });
      return;
    }
    const g = d.ch === "Google" ? await googleMatch(d.loc, d.text, d.date) : null;
    const draft = {
      location_id: d.loc, channel: d.ch, happened_on: g?.happened_on ?? d.date, text: d.text, topics: d.topics,
      rating: d.rating ?? g?.rating ?? null, external_id: g?.external_id ?? null,
    };
    const dup = await findDuplicate(draft);
    if (dup) {
      await db.from("bot_drafts").delete().eq("id", id);
      await tg("editMessageText", {
        chat_id: chat, message_id: msgId, parse_mode: "HTML",
        text: `ℹ️ <b>Така скарга вже є · №${dup}</b>\nДругу не додаю, щоб не було дубля.\n<blockquote>${esc(d.text)}</blockquote>`,
        reply_markup: { inline_keyboard: [[{ text: "Відкрити скаргу", web_app: { url: itemUrl(dup) } }]] },
      });
      await tg("answerCallbackQuery", { callback_query_id: cb.id });
      return;
    }
    const { data: row, error } = await db.from("complaints").insert({ ...draft, source: "bot", created_by: u.tg_id }).select("id").single();
    if (error) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Не вдалося зберегти, спробуйте ще раз" });
      return;
    }
    await db.from("bot_drafts").delete().eq("id", id);
    if (d.photo) {
      const f = await tgFile(d.photo);
      await savePhoto(row.id, f.bytes, f.mime);
    }
    const locs = await activeLocations();
    await tg("editMessageText", {
      chat_id: chat,
      message_id: msgId,
      parse_mode: "HTML",
      text: `✓ <b>Збережено · №${row.id}</b>\n${esc(locs.find((l) => l.id === d.loc)?.name ?? "")} · ${esc(d.ch)}\n<blockquote>${esc(d.text)}</blockquote>Скарга в апці у «Чекають рішення».`,
      reply_markup: d.ch === "Glovo" || d.ch === "Bolt" ? await takeButtonFor(row.id)
        : { inline_keyboard: [[{ text: "Відкрити скаргу", web_app: { url: itemUrl(row.id) } }]] },
    });
    // Glovo and Bolt: the location's other admins hear about it at once (owner 2026-10-27, 2026-10-30).
    if (d.ch === "Glovo" || d.ch === "Bolt") {
      await db.from("complaint_alerts").upsert({ complaint_id: row.id, chat_id: chat, message_id: msgId });
      await alertTake(row.id, u.tg_id);
    }
  }
  await tg("answerCallbackQuery", { callback_query_id: cb.id });
}

// Everyone invited before today who has not finished the survey and the tour gets one reminder a day (owner 2026-10-24).
async function surveyReminders(today: string): Promise<number> {
  const { data: users } = await db.from("users").select("*").eq("active", true).not("survey_due_at", "is", null).lt("survey_due_at", today);
  let n = 0;
  for (const u of (users ?? []) as SurveyUser[]) {
    if (!locked(u)) continue;
    const { error: dup } = await db.from("survey_reminders").insert({ tg_id: u.tg_id, day: today });
    if (dup) continue;
    const { count } = await db.from("survey_answers").select("q", { count: "exact", head: true }).eq("tg_id", u.tg_id);
    const text = u.survey_done_at ? "Лишилась коротка екскурсія по апці, 2 хвилини, і кабінет відкриється."
      : count ? `Ви відповіли на ${count} питань. Відповіді збережені, продовжуйте з того ж місця, і кабінет відкриється.`
      : "Ви ще не пройшли знайомство з апкою, тому кабінет закритий. Це близько 10 хвилин.";
    const r = await tg("sendMessage", {
      chat_id: u.tg_id, parse_mode: "HTML", text: `⏰ <b>Нагадування</b>\n\n${text}`,
      reply_markup: { inline_keyboard: [[{ text: "Продовжити", web_app: { url: APP_URL } }]] },
    }).catch(console.error);
    if (r?.ok) n++;
  }
  return n;
}

// GET ?digest=1, every morning from the «Ранкова зведенка» workflow: what waits for a decision (anything older than a day
// is listed, owner 2026-10-23) and where Google went down since the day before. Sent once a day, only when there is news.
const DAY = 86400000;
// Morning report for the people who lead the company (users.morning_report, owner 2026-10-26): yesterday at a glance,
// sent every day even when it was quiet, once per person per day.
async function morningReport(today: string): Promise<number> {
  const { data: to } = await db.from("users").select("tg_id").eq("active", true).eq("morning_report", true);
  if (!to?.length) return 0;
  const day = (n: number) => new Date(Date.parse(today) - n * DAY).toISOString().slice(0, 10);
  const y = day(1);
  const locs = await activeLocations();
  const name = (id: number | null) => id == null ? "Без точки" : (locs.find((l) => l.id === id)?.name ?? "").replace(/^Львів, /, "");
  const ua = (n: number, d = 1) => n.toFixed(d).replace(".", ",");
  const top = (xs: string[], k: number) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([x, n]) => `${esc(x)} ${n}`).join(", ");
  };
  const { data: fresh } = await db.from("complaints").select("location_id,channel").eq("happened_on", y);
  const { data: recent } = await db.from("complaints").select("resolved_at").gte("resolved_at", `${day(2)}T00:00:00Z`);
  const kyivDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date(iso));
  const solved = (recent ?? []).filter((c) => kyivDay(c.resolved_at) === y).length;
  const { data: openAll } = await db.from("complaints").select("location_id,happened_on").eq("result", "");
  const open = (openAll ?? []).filter((c) => c.location_id == null || locs.some((l) => l.id === c.location_id));
  const late = open.filter((c) => c.happened_on <= day(3)).length;
  const { data: rates } = await db.from("app_ratings").select("rating").eq("rated_on", y);
  const { data: snaps } = await db.from("google_daily").select("location_id,day,rating").gte("day", day(2)).order("day", { ascending: false });
  const month = y.slice(0, 8) + "01", prev = new Date(Date.parse(month) - DAY).toISOString().slice(0, 8) + "01";
  const prevSame = new Date(Date.parse(prev) + (Date.parse(y) - Date.parse(month))).toISOString().slice(0, 10);
  const { count: mtd } = await db.from("complaints").select("id", { count: "exact", head: true }).gte("happened_on", month).lte("happened_on", y);
  const { count: prevMtd } = await db.from("complaints").select("id", { count: "exact", head: true }).gte("happened_on", prev).lte("happened_on", prevSame);

  const f = fresh ?? [];
  const lines = [`☀️ <b>Відгуки за вчора, ${y.slice(8)}.${y.slice(5, 7)}</b>`, ""];
  lines.push(f.length ? `Нових скарг: <b>${f.length}</b> (${top(f.map((c) => c.channel), 4)})` : "Нових скарг: <b>0</b>");
  if (f.length) lines.push(`Найбільше: ${top(f.map((c) => name(c.location_id)), 3)}`);
  lines.push(`Вирішено за вчора: <b>${solved}</b>`);
  lines.push(`Чекають рішення: <b>${open.length}</b>${late ? `, з них довше 3 днів: <b>${late}</b>` : ""}`);
  const r = (rates ?? []).map((x) => x.rating);
  if (r.length) {
    const low = r.filter((x) => x <= 2).length;
    lines.push(`Оцінки в додатку: ${r.length}, середня <b>${ua(r.reduce((a, b) => a + b, 0) / r.length)}</b>${low ? `, низьких (1–2★): ${low}` : ""}`);
  }
  const g = (d: string) => (snaps ?? []).filter((s) => s.day === d && s.rating != null).map((s) => Number(s.rating));
  const gNow = g(today).length ? g(today) : g(y), gThen = g(today).length ? g(y) : g(day(2));
  if (gNow.length) {
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const diff = gThen.length ? avg(gNow) - avg(gThen) : 0;
    lines.push(`Google, середній по мережі: <b>${ua(avg(gNow), 2)}</b>${Math.abs(diff) >= 0.005 ? ` (${diff > 0 ? "+" : "−"}${ua(Math.abs(diff), 2)} за добу)` : ""}`);
  }
  lines.push("", `З початку місяця скарг: <b>${mtd ?? 0}</b>${prevMtd != null ? ` (минулого місяця за ті ж дні: ${prevMtd})` : ""}`);

  let sent = 0;
  for (const u of to) {
    const { error: dup } = await db.from("morning_reports").insert({ tg_id: u.tg_id, day: today });
    if (dup) continue;
    const res = await tg("sendMessage", {
      chat_id: u.tg_id, parse_mode: "HTML", text: lines.join("\n"),
      reply_markup: { inline_keyboard: [[{ text: "📊 Відкрити апку", web_app: { url: APP_URL } }]] },
    }).catch(console.error);
    if (res?.ok) sent++;
  }
  return sent;
}

async function digest(): Promise<Record<string, unknown>> {
  const today = kyivToday();
  const reminded = await surveyReminders(today);
  const reported = await morningReport(today).catch((e) => (console.error(e), 0));
  const glovo = await dailyReport(today).catch((e) => (console.error(e), 0));
  await syncSheet().catch(console.error);
  const { error: dup } = await db.from("bot_digests").insert({ day: today });
  if (dup) return { ok: true, sent: 0, reminded, reported, glovo, reason: "already sent today" };
  const locs = await activeLocations();
  const name = (id: number | null) => id == null ? "Без точки" : (locs.find((l) => l.id === id)?.name ?? "").replace(/^Львів, /, "");
  const { data: open } = await db.from("complaints").select("id,location_id,channel,happened_on,created_at,source").eq("result", "");
  const waited = (c: { happened_on: string; created_at: string; source: string }) => {
    const from = c.source === "sheet" ? c.happened_on : c.created_at.slice(0, 10) > c.happened_on ? c.created_at.slice(0, 10) : c.happened_on;
    return Math.round((Date.parse(today) - Date.parse(from)) / DAY);
  };
  const all = (open ?? []).filter((c) => c.location_id == null || locs.some((l) => l.id === c.location_id)).map((c) => ({ ...c, days: waited(c) })).sort((a, b) => b.days - a.days);
  const old = all.filter((c) => c.days >= 1);
  // Google: the two latest daily snapshots per location
  const { data: snaps } = await db.from("google_daily").select("location_id,day,rating").gte("day", new Date(Date.parse(today) - 3 * DAY).toISOString().slice(0, 10))
    .order("day", { ascending: false });
  const drops: string[] = [];
  for (const l of locs) {
    const s = (snaps ?? []).filter((x) => x.location_id === l.id && x.rating != null);
    if (s.length >= 2 && Number(s[0].rating) < Number(s[1].rating)) drops.push(`${esc(name(l.id))} ${String(s[1].rating).replace(".", ",")} → ${String(s[0].rating).replace(".", ",")}`);
  }
  if (!old.length && !drops.length) return { ok: true, sent: 0, reminded, reported, glovo, reason: "nothing to report" };
  const lines = ["☀️ <b>Ранкова зведенка</b>", ""];
  if (all.length) lines.push(`Чекають рішення: <b>${all.length}</b>${old.length ? `, з них довше доби: <b>${old.length}</b>` : ""}`);
  for (const c of old.slice(0, 8)) lines.push(`· ${esc(name(c.location_id))}, ${esc(c.channel)} · ${c.days} дн`);
  if (old.length > 8) lines.push(`· і ще ${old.length - 8}`);
  if (drops.length) lines.push("", `Google за добу впав: ${drops.slice(0, 6).join("; ")}${drops.length > 6 ? ` і ще ${drops.length - 6}` : ""}`);
  let sent = 0;
  for (const u of await recipients()) {
    const r = await tg("sendMessage", {
      chat_id: u.tg_id, parse_mode: "HTML", text: lines.join("\n"),
      reply_markup: { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] },
    }).catch(console.error);
    if (r?.ok) sent++;
  }
  return { ok: true, sent, reminded, reported, glovo, waiting: all.length, older: old.length, drops: drops.length };
}

// How to add website complaints: one text for operators, one for the managers who also close them.
const SITE_STEPS = [
  "<b>Як додати скаргу (10 секунд)</b>",
  "1. Відкрийте чат з цим ботом.",
  "2. Надішліть одне повідомлення: слово «Сайт», точка і що сталося. Можна додати скриншот від гостя.",
  "   Приклад: <i>«Сайт. Княгині Ольги. Замовляв бокс, приготували кебаб.»</i>",
  "   Якщо це було не сьогодні, допишіть дату: «вчора» або «14.11».",
  "3. Бот покаже картку «Перевірте скаргу». Якщо щось не так, виправте кнопками «Точка», «Канал» або «Текст».",
  "4. Натисніть «✓ Зберегти». Без цього нічого не збережеться.",
  "   Якщо бот відповів «Така скарга вже є», нічого робити не треба.",
];
const SITE_HOWTO: Record<string, string> = {
  op: [
    "🌐 <b>Скарги з сайту вносимо в «Відгуки»</b>",
    "",
    "Кожну скаргу гостя з сайту заносимо сюди, навіть якщо її вже вирішили. Найкраще одразу, найпізніше в кінці зміни. Так вона потрапить у місячний звіт окремим рядком «Сайт».",
    "",
    ...SITE_STEPS,
    "",
    "Рішення до скарги допишуть Аня або Олена.",
    "",
    "❗ Одна скарга = одне повідомлення. Телефон і дані гостя не пишемо, лише суть.",
  ].join("\n"),
  mgr: [
    "🌐 <b>Скарги з сайту вносимо в «Відгуки»</b>",
    "",
    "Кожну скаргу гостя з сайту заносимо сюди, навіть якщо її вже вирішили. Так вона потрапить у місячний звіт окремим рядком «Сайт». Google, Glovo, Bolt і оцінки в додатку збираються самі.",
    "",
    ...SITE_STEPS,
    "",
    "<b>Як записати, чим закінчилось</b>",
    "5. Під збереженою скаргою натисніть «Відкрити скаргу».",
    "6. У полі «Рішення» коротко напишіть, що зробили: «картка на безкоштовний кебаб», «переробили і довезли», «повернули кошти».",
    "7. Виберіть результат і натисніть «Вирішити». Якщо ще не домовились, натисніть «Пізніше»: скарга чекатиме у «Чекають рішення».",
    "",
    "Скарги з сайту, які внесуть операторки, теж чекатимуть вашого рішення там.",
    "",
    "❗ Одна скарга = одне повідомлення. Телефон і дані гостя не пишемо, лише суть.",
  ].join("\n"),
};
const SOLVE_HOWTO = [
  "✅ <b>Тепер рішення до скарги пишете ви самі</b>",
  "",
  "Рішення можна записати до кожної скарги, яку ви додали, і до тих, що вже внесли раніше.",
  "",
  "<b>Як записати</b>",
  "1. Під збереженою скаргою в цьому чаті натисніть «Відкрити скаргу». Або відкрийте апку «Відгуки» кнопкою внизу і знайдіть скаргу в «Чекають рішення».",
  "2. У полі «Рішення» коротко напишіть, що зробили: «надіслали картку на кебаб», «переробили і довезли», «повернули кошти».",
  "3. Виберіть результат, наприклад «Владнано».",
  "4. Натисніть «Вирішити». Якщо з гостем ще не домовились, натисніть «Пізніше» і допишіть потім.",
  "",
  "Якщо вже вирішили, коли додаєте скаргу в апці, рішення можна написати одразу в полі «Рішення».",
].join("\n");
// GET ?announce=KEY, called by the deploy workflow: a one-off message to one person, found by first name.
// Each key goes out once (bot_announcements); the reply carries counts only, because the deploy log is public.
const ANNOUNCE: Record<string, { who: RegExp; roles?: string[]; set?: string; text?: string; invite?: boolean; photos?: string[] }> = {
  // Аня and Олена, the comms managers (owner 2026-10-24 18:27): their survey, then the tour. They were added as
  // administrators, so the comms question set is pinned with survey_set and their rights stay as they are.
  "survey-start-anya": { who: /^(аня|анна|ганна|анюта|anya|anna|ania|hanna)(?![а-яіїєґa-z])/i, roles: ["comms", "admin"], set: "comm", invite: true },
  "survey-start-olena": { who: /^(олена|оленка|лена|olena|olenka|lena|elena)(?![а-яіїєґa-z])/i, roles: ["comms", "admin"], set: "comm", invite: true },
  // Юра, the CEO (owner 2026-10-26): a welcome and the tour, no questions. He had already signed up when this was built.
  "tour-start-yura": { who: /^(юра|юрій|юрко|yura|yurii|yuriy)(?![а-яіїєґa-z])/i, set: "tour", invite: true },
  // The survey is live: Роман goes first (owner 2026-10-24). Opens his survey and sends the start button.
  "survey-start-roman": { who: /^(роман|roman)(?![а-яіїєґa-z])/i, invite: true },
  "survey-roman": {
    who: /^(роман|roman)(?![а-яіїєґa-z])/i,
    text: [
      "👥 <b>Опитування команди</b>",
      "",
      "Романе, вітаємо! Ми запускаємо в «Відгуках» коротке опитування для всіх, хто працює зі скаргами: адмінів точок, операторок, Ані й Олени. Поки людина його не пройде, її кабінет закритий.",
      "",
      "<b>Ви пройдете першим.</b> Ваші 6 питань не про те, як є зараз, а про те, як має бути: які скарги доходять до вас, хто відповідає за скаргу, за який час її закривати, хто може дати компенсацію. З ваших відповідей складемо правила для всієї команди.",
      "",
      "Після вас попросимо вас написати адмінам, щоб вони теж пройшли. Коли все буде готово, бот надішле вам кнопку «Почати».",
    ].join("\n"),
  },
  // Роман asked for all reviews of the month by source (owner 2026-12-02: «відправ один пуш де ти роману пояснюєш де скачати»).
  "pdf-report-roman": {
    who: /^(роман|roman)(?![а-яіїєґa-z])/i,
    text: [
      "📄 <b>Місячний звіт по відгуках тепер у PDF</b>",
      "",
      "Романе, ви просили всі відгуки за місяць у розрізі кожного джерела. Зробили звіт-аналіз: головне за місяць і що зробити, кожне джерело окремо (додаток, Google, Glovo, Bolt, Instagram, Telegram), теми скарг, рейтинг точок і всі скарги по точках з рішеннями.",
      "",
      "<b>Як завантажити:</b>",
      "1. Відкрийте апку «Відгуки» кнопкою внизу цього чату.",
      "2. Угорі стрілкою ‹ перемкніть місяць на <b>листопад</b>.",
      "3. На телефоні: «Ще» → «Завантажити звіт PDF». На ноутбуці: кнопка «Завантажити звіт PDF» на сторінці «Огляд».",
      "4. Зачекайте до хвилини: ШІ пише висновки. Файл завантажиться і прийде сюди в чат.",
    ].join("\n"),
  },
  // Site complaints (owner 2026-12-02: «срочно відправити як працювати та вносити скарги … скинути інструкцію та відправити пуш»).
  // Operators may add only «Сайт»; Аня and Олена (admins) add and close.
  ...Object.fromEntries([
    ["valya", /^(валя|валентина|valya)(?![а-яіїєґa-z])/i, ["operator"], "op"],
    ["diana", /^(діана|диана|diana)(?![а-яіїєґa-z])/i, ["operator"], "op"],
    ["sofia", /^(софія|софия|sofia|sofiia)(?![а-яіїєґa-z])/i, ["operator"], "op"],
    ["olena", /^(олена|оленка|olena)(?![а-яіїєґa-z])/i, ["admin", "comms"], "mgr"],
    ["anya", /^(аня|анна|ганна|anya|anna)(?![а-яіїєґa-z])/i, ["admin", "comms"], "mgr"],
  ].map(([k, who, roles, t]) => [`site-howto-${k}`, { who: who as RegExp, roles: roles as string[], text: SITE_HOWTO[t as string] }])),
  // Operators now write the solution themselves (owner 2026-12-02: «треба щоб всі могли а саме … оператори»).
  ...Object.fromEntries([
    ["valya", /^(валя|валентина|valya)(?![а-яіїєґa-z])/i],
    ["diana", /^(діана|диана|diana)(?![а-яіїєґa-z])/i],
    ["sofia", /^(софія|софия|sofia|sofiia)(?![а-яіїєґa-z])/i],
  ].map(([k, who]) => [`solve-howto-${k}`, { who: who as RegExp, roles: ["operator"], text: SOLVE_HOWTO }])),
  // Katya Kovalchuk (Валова, Мазепи, Ню Поінт) gets Роман's access for January 2027 (owner 2027-01-01: «доступи як Роман …
  // тимчасово на січень … напиши їй, як скачати PDF-звіт за всі локації»). A pg_cron job puts her back on 2027-02-01.
  "full-access-katya": {
    who: /^(katya|katia|kate|катя|катерина|катруся)(?![а-яіїєґa-z])/i, roles: ["admin"],
    text: [
      "🔓 <b>Повний доступ на січень</b>",
      "",
      "Катю, на весь січень у вас у «Відгуках» такий самий доступ, як у Романа: усі точки, усі джерела (оцінки в додатку, Google, Glovo, Bolt, Instagram, Telegram, сайт) і будь-який місяць. Ви також можете давати доступ іншим. 1 лютого доступ сам повернеться до ваших точок: Валова, Мазепи, Ню Поінт.",
      "",
      "<b>Як завантажити PDF-звіт за всі точки</b>",
      "1. Закрийте апку «Відгуки», якщо вона відкрита, і відкрийте знову кнопкою внизу цього чату. Так апка побачить новий доступ.",
      "2. Угорі стрілками ‹ › виберіть місяць. Апка відкривається на поточному місяці, тож для грудня натисніть ‹ один раз. Звіт робиться за один місяць: за кілька місяців завантажте кожен окремо.",
      "3. На телефоні: «Ще» → «Завантажити звіт PDF». На ноутбуці: кнопка «Завантажити звіт PDF» на сторінці «Огляд».",
      "4. Зачекайте до хвилини, поки ШІ пише висновки. Файл прийде сюди в чат, його можна переслати.",
      "",
      "У звіті всі точки разом: головне за місяць і що зробити, кожне джерело окремо, теми скарг, рейтинг точок і всі скарги по кожній точці з рішеннями.",
      "",
      "<b>Як подивитися одну точку</b>",
      "Вкладка «Точки» → потрібна точка. Там усі її відгуки й скарги за вибраний місяць, з кожного джерела.",
    ].join("\n"),
  },
  // The PDF now takes any month, any run of months and any locations (owner 2027-01-01/02: «за будь-який період … за
  // будь-яку локацію»; Katya only managed January: «треба як в школі написати чітко із інструкцією» with pictures).
  // Pictures are img/instr/krok-N.png on main, sent as one album before the text.
  "pdf-period-katya": {
    who: /^(katya|katia|kate|катя|катерина|катруся)(?![а-яіїєґa-z])/i, roles: ["admin"],
    photos: [1, 2, 3, 4, 5, 6, 7].map((n) => `https://raw.githubusercontent.com/kebabtsiaua-prog/kebabtsia-vidguky/main/img/instr/krok-${n}.png`),
    text: [
      "📄 <b>Як завантажити PDF-звіт за будь-який місяць</b>",
      "",
      "Катю, ми оновили кнопку звіту: тепер місяць вибирається прямо у вікні звіту. Картинки вище показують кожен крок, рожевий кружечок з цифрою = куди натиснути.",
      "",
      "<b>На телефоні</b>",
      "1. Відкрийте апку «Відгуки» кнопкою внизу цього чату.",
      "2. Унизу екрана натисніть «Ще» (три крапки).",
      "3. Натисніть «Завантажити звіт PDF».",
      "4. У вікні «Звіт PDF» натисніть на поле з місяцем (там уже стоїть грудень 2026).",
      "5. Виберіть зі списку потрібний місяць.",
      "6. Натисніть чорну кнопку «Зробити PDF».",
      "7. Зачекайте до хвилини. Файл прийде сюди, в чат з ботом.",
      "",
      "<b>На ноутбуці</b>",
      "На сторінці «Огляд» угорі праворуч натисніть «Завантажити звіт PDF», далі кроки 4–7.",
      "",
      "<b>Якщо треба кілька місяців або окремі точки</b>",
      "• Кілька місяців: виберіть «Кілька місяців поспіль» і вкажіть, з якого по який (до 12).",
      "• Окремі точки: виберіть «Вибрати точки» і позначте потрібні. Для всієї мережі лишайте «Усі точки разом».",
      "",
      "Кожен місяць можна завантажити окремо, повторивши кроки 2–7. Якщо кнопки не бачите, закрийте апку й відкрийте знову.",
    ].join("\n"),
  },
  // A copy for the owner, to see what Katya got (owner 2027-01-02: «відправ в боті ту інструкцію»).
  "pdf-period-owner": { who: /^(назар|nazar)(?![а-яіїєґa-z])/i, roles: ["admin"], photos: [], text: "" },
  // Answers to the feedback button (owner 2026-12-01: «коли зробиш правки, напиши їм»), after PR #53.
  "feedback-fixed-olya": {
    who: /^(оля|ольга|olya|olha)(?![а-яіїєґa-z])/i, roles: ["loc_admin"],
    text: [
      "🛠 <b>Виправили</b>",
      "",
      "Олю, дякуємо за зауваження! Тепер адмін точки може записати рішення до скарги з оцінок у додатку.",
      "",
      "Відкрийте скаргу, напишіть, що зробили, виберіть результат і натисніть «Вирішити».",
    ].join("\n"),
  },
  "feedback-fixed-tetiana": {
    who: /^(tetiana|тетяна|таня|tanya)(?![а-яіїєґa-z])/i, roles: ["loc_admin"],
    text: [
      "🛠 <b>Виправили</b>",
      "",
      "Тетяно, дякуємо, що написали! Криву Липу прибрали з ваших точок, сповіщень і нагадувань звідти більше не буде. Інші ваші точки лишаються як були.",
    ].join("\n"),
  },
  // Тетяна (admin of УПА 73, Ольги, Вікторія Гарденс) asked why she can't write a solution on a Glovo complaint and
  // whether she must phone app guests herself (owner 2026-12-11: «напиши їй в боті те повідомлення»).
  "solve-all-tetiana": {
    who: /^(tetiana|tetyana|tatiana|тетяна|таня)(?![а-яіїєґa-z])/i,
    roles: ["loc_admin"],
    text: [
      "Тетяно, виправили: тепер рішення можна записати і на скаргах з Glovo, не тільки на оцінках з додатку.",
      "",
      "Дзвонити кожному гостю з додатку не обов'язково. У полі «Рішення» коротко пишіть, що зробили на точці: розібралися з кухарем, перевірили камеру, гостю подзвонили чи ні. У «Результаті» оберіть, чим усе закінчилось. Якщо з гостем говорила комунікаційниця, позначте її у «Хто вів комунікацію».",
    ].join("\n"),
  },
};
ANNOUNCE["pdf-period-owner"].photos = ANNOUNCE["pdf-period-katya"].photos;
ANNOUNCE["pdf-period-owner"].text = "Копія інструкції, яку отримала Катя:\n\n" + ANNOUNCE["pdf-period-katya"].text;
// GET ?feedback_invite=1 (owner 2026-12-01): one message to everyone with access — write your remarks with the button,
// with the two remarks we have just fixed as examples. Once per person (bot_announcements feedback-invite-<tg_id>); not to the owner.
const FEEDBACK_INVITE = [
  "💬 <b>Маєте зауваження до апки «Відгуки»? Пишіть!</b>",
  "",
  "Ми читаємо кожне і виправляємо. Наприклад, цього тижня:",
  "• адмін точки не міг записати рішення до скарги з оцінок у додатку: тепер може;",
  "• адміну приходили сповіщення з точки, яка вже закрита: прибрали.",
  "",
  `Натисніть кнопку «${FEEDBACK_BTN}» внизу чату і напишіть одним повідомленням, що незручно, що змінити чи додати. Можна прикласти скриншот.`,
].join("\n");
async function sendFeedbackInvite(): Promise<Record<string, unknown>> {
  const owner = await ownerId();
  const { data: users } = await db.from("users").select("tg_id").eq("active", true);
  let sent = 0, skipped = 0, failed = 0;
  for (const u of users ?? []) {
    if (u.tg_id === owner) continue;
    const key = `feedback-invite-${u.tg_id}`;
    const { data: done } = await db.from("bot_announcements").select("key").eq("key", key).maybeSingle();
    if (done) { skipped++; continue; }
    const r = await tg("sendMessage", { chat_id: u.tg_id, parse_mode: "HTML", text: FEEDBACK_INVITE, reply_markup: FEEDBACK_KB }).catch(() => null);
    if (!r?.ok) { failed++; continue; }
    await db.from("bot_announcements").insert({ key, info: { message_id: r.result?.message_id } });
    sent++;
  }
  return { ok: true, sent, skipped, failed };
}
async function announce(key: string): Promise<Record<string, unknown>> {
  const a = ANNOUNCE[key];
  if (!a) return { ok: false, reason: "unknown key" };
  const { data: done } = await db.from("bot_announcements").select("key").eq("key", key).maybeSingle();
  if (done) return { ok: true, key, sent: 0, reason: "already sent" };
  const { data: users } = await db.from("users").select("tg_id,name,role").eq("active", true);
  const named = (users ?? []).filter((u) => a.who.test(u.name.trim()));
  const to = named.filter((u) => !a.roles || a.roles.includes(u.role));
  if (to.length !== 1) {
    // Roles only, never names: the deploy log is public.
    return { ok: false, key, sent: 0, found: to.length, same_name_roles: named.map((u) => u.role), reason: "expected exactly one person" };
  }
  if (a.invite) {
    const { data: x } = await db.from("users").select("*").eq("tg_id", to[0].tg_id).single();
    if (!x.survey_due_at || (a.set && !x.survey_set)) {
      await db.from("users").update({ survey_due_at: x.survey_due_at ?? new Date().toISOString(), ...(a.set && !x.survey_set ? { survey_set: a.set } : {}), ...(a.set === "tour" && !x.survey_done_at ? { survey_done_at: new Date().toISOString() } : {}) }).eq("tg_id", x.tg_id);
    }
  }
  const r = a.invite
    ? await tg("sendMessage", {
      chat_id: to[0].tg_id, parse_mode: "HTML", text: inviteText((await getUser(to[0].tg_id)) as SurveyUser),
      reply_markup: { inline_keyboard: [[startBtn((await getUser(to[0].tg_id)) as SurveyUser)]] },
    })
    : await (async () => {
      if (a.photos?.length) {
        // The pictures first, as one album; the steps follow as text, so they stay readable and copyable.
        const p = await tg("sendMediaGroup", { chat_id: to[0].tg_id, media: a.photos.slice(0, 10).map((url) => ({ type: "photo", media: url })) }).catch(() => null);
        if (!p?.ok) return p;
      }
      return await tg("sendMessage", { chat_id: to[0].tg_id, parse_mode: "HTML", text: a.text });
    })();
  if (!r?.ok) return { ok: false, key, sent: 0, reason: r?.description ?? "telegram error" };
  await db.from("bot_announcements").insert({ key, info: { message_id: r.result?.message_id } });
  if (a.set === "tour") await tellOwner(`👋 ${esc(to[0].name)} отримав привітання й кнопку екскурсії.`, to[0].tg_id);
  return { ok: true, key, sent: 1 };
}

async function setup(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const self = `${Deno.env.get("SUPABASE_URL")}/functions/v1/bot`;
  const hook = await tg("setWebhook", {
    url: self,
    secret_token: await webhookSecret(),
    allowed_updates: ["message", "channel_post", "callback_query", "my_chat_member"],
    drop_pending_updates: false,
  });
  await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Відгуки", web_app: { url: APP_URL } } });
  await tg("setMyCommands", { commands: [{ command: "start", description: "Почати / відкрити апку" }, { command: "feedback", description: "Зауваження до апки" }] });
  await tg("setMyDescription", { description: "Скарги гостей Кебабці. Надішліть скриншот або текст відгуку, і бот додасть його в апку." });
  return Response.json({ ok: hook.ok, webhook: hook.description, host: url.host });
}

// The Chrome extension on the owner's computer sends the report it downloaded from the Glovo portal.
// Without a file it sends only what it saw on the page, so the auto-download can be fixed from the logs.
// The key from /glovo_key: only the owner's extension may send reports.
async function extensionUser(req: Request) {
  const key = req.headers.get("x-glovo-key")?.trim() ?? "";
  const tgId = Number(key.split(".")[0]);
  const u = tgId ? await getUser(tgId) : null;
  return u?.active && u.role === "admin" && key === await glovoKey(tgId) ? u : null;
}

async function glovoUpload(req: Request): Promise<Response> {
  const u = await extensionUser(req);
  if (!u) return Response.json({ ok: false, error: "key" }, { status: 403 });
  const { csv, diag } = await req.json().catch(() => ({}));
  console.log("glovo extension", JSON.stringify(diag ?? null).slice(0, 16000));
  if (csv === undefined) return Response.json({ ok: true, logged: true });
  if (typeof csv !== "string" || !isGlovoReport(csv)) return Response.json({ ok: false, error: "not a report" }, { status: 400 });
  const r = await importGlovo(csv);
  await tg("sendMessage", { chat_id: u.tg_id, parse_mode: "HTML", ...glovoSummary(r, "🧩 Розширення Chrome забрало звіт саме.") });
  return Response.json({ ok: true, days: r.days, rows: r.rows, fresh: r.fresh, complaints: r.complaints.length });
}

// The extension reads the Bolt Merchant reviews table whenever that page is open and sends the rows here.
// The owner hears about it only when something new turned up: a complaint or a store we do not know.
async function boltUpload(req: Request): Promise<Response> {
  const u = await extensionUser(req);
  if (!u) return Response.json({ ok: false, error: "key" }, { status: 403 });
  const { store, rows } = await req.json().catch(() => ({})) as { store?: string; rows?: BoltRow[] };
  if (!store || !Array.isArray(rows)) return Response.json({ ok: false, error: "no rows" }, { status: 400 });
  const r = await importBolt(store, rows);
  if (r.complaints.length || (!r.known && r.fresh)) {
    const lines = [`🟢 <b>Відгуки Bolt · ${esc(r.store)}</b>`, "🧩 Розширення Chrome прочитало сторінку Bolt.", ""];
    if (!r.known) lines.push(`⚠️ Не знаю, яка це точка: «${esc(r.store)}». Скарги не додано, напишіть розробнику.`);
    else {
      lines.push(`Нових відгуків: <b>${r.fresh}</b>. Нові скарги (${r.complaints.length}):`);
      for (const c of r.complaints) lines.push(`· №${c.id} ${esc(c.loc)}`);
      lines.push("", "Адміни точки отримали сповіщення.");
    }
    await tg("sendMessage", { chat_id: u.tg_id, parse_mode: "HTML", text: lines.join("\n"), reply_markup: { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] } });
  }
  return Response.json({ ok: true, ...r, complaints: r.complaints.length });
}

// Bolt's daily report: imported store by store, then one summary to the owner.
async function boltReportSummary(report: Map<string, BoltRow[]>, via = "") {
  const res = [];
  for (const [store, rows] of report) res.push(await importBolt(store, rows));
  const rated = res.reduce((n, r) => n + r.rows, 0), fresh = res.reduce((n, r) => n + r.fresh, 0);
  const comps = res.flatMap((r) => r.complaints), unknown = res.filter((r) => !r.known).map((r) => r.store);
  const lines = ["🟢 <b>Звіт Bolt</b>", via, "", `Оцінок і відгуків у файлі: <b>${rated}</b>, нових: <b>${fresh}</b>.`];
  if (comps.length) {
    lines.push(`Нові скарги (${comps.length}):`);
    for (const c of comps) lines.push(`· №${c.id} ${esc(c.loc)}`);
    lines.push("", "Адміни точок отримали сповіщення.");
  } else if (fresh) lines.push("Негативних відгуків немає 👍");
  else lines.push("Усі вже були додані раніше.");
  const low = [...report].flatMap(([store, rows]) => rows.filter((r) => r.rating !== null && r.rating <= 2 && !r.text).map((r) => ({ store, ...r })));
  if (low.length) {
    lines.push("", `⭐ Низькі оцінки без тексту (${low.length}), скаргами не стали:`);
    for (const r of low.slice(0, 15)) lines.push(`· ${esc(r.store)} · ${r.rating}★ · ${r.at.slice(0, 5)} · поставили і не написали причину`);
  }
  if (unknown.length) lines.push("", `⚠️ Не знаю, які це точки: ${unknown.map((x) => `«${esc(x)}»`).join(", ")}. Їхні відгуки збережено, але скарг не додано. Напишіть розробнику.`);
  return { text: lines.filter((x, i) => x || i !== 1).join("\n"), reply_markup: { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] }, res: { stores: res.length, rated, fresh, complaints: comps.length, unknown } };
}

// The Google Apps Script in the owner's Gmail sends the xlsx attached to Bolt's daily email (raw bytes).
async function boltReportUpload(req: Request): Promise<Response> {
  const u = await extensionUser(req);
  if (!u) return Response.json({ ok: false, error: "key" }, { status: 403 });
  const report = parseBoltReport(new Uint8Array(await req.arrayBuffer()));
  if (!report) return Response.json({ ok: false, error: "not a report" }, { status: 400 });
  const { res, ...msg } = await boltReportSummary(report, "📧 Скрипт забрав файл із листа Bolt сам.");
  if (res.fresh || res.unknown.length) await tg("sendMessage", { chat_id: u.tg_id, parse_mode: "HTML", ...msg });
  return Response.json({ ok: true, ...res });
}

// The girls' review sheet, sent by the Apps Script in it (apps-script/girls-sheet/Code.gs). The owner of the key gets
// a short note only when something new came in, so a quiet day sends nothing.
async function girlsSheetUpload(req: Request): Promise<Response> {
  const u = await extensionUser(req);
  if (!u) return Response.json({ ok: false, error: "key" }, { status: 403 });
  const { tabs } = await req.json().catch(() => ({ tabs: null }));
  if (!Array.isArray(tabs)) return Response.json({ ok: false, error: "no tabs" }, { status: 400 });
  const res = await importGirlsSheet(tabs);
  if (res.added.length) {
    const short = (n: string) => n.replace(/^Львів, /, "").replace(/ \(.*\)$/, "");
    const lines = [`📋 <b>Таблиця відгуків: ${res.added.length} нових, яких не було в апці</b>`, ""];
    for (const a of res.added.slice(0, 15)) {
      lines.push(`· ${esc(short(a.loc))}, ${esc(a.channel)}, ${a.day.slice(8)}.${a.day.slice(5, 7)}: ${esc(a.text.slice(0, 80))}${a.text.length > 80 ? "…" : ""}`);
    }
    if (res.added.length > 15) lines.push(`· і ще ${res.added.length - 15}`);
    lines.push("", `Уже були в апці: ${res.linked}. Усі нові — у «Чекають рішення».`);
    await tg("sendMessage", {
      chat_id: u.tg_id, parse_mode: "HTML", text: lines.join("\n"),
      reply_markup: { inline_keyboard: [[{ text: "Відкрити чергу", web_app: { url: tabUrl("queue") } }]] },
    }).catch(console.error);
  }
  return Response.json({ ok: true, added: res.added.length, linked: res.linked, tabs: res.tabs.length, skipped: res.skipped });
}

Deno.serve(async (req) => {
  try {
    if (req.method === "POST" && new URL(req.url).searchParams.has("glovo_csv")) return await glovoUpload(req);
    if (req.method === "POST" && new URL(req.url).searchParams.has("bolt_xlsx")) return await boltReportUpload(req);
    if (req.method === "POST" && new URL(req.url).searchParams.has("girls_sheet")) return await girlsSheetUpload(req);
    if (req.method === "POST" && new URL(req.url).searchParams.has("bolt")) return await boltUpload(req);
    if (req.method === "GET") {
      if (new URL(req.url).searchParams.has("chats")) return Response.json(await listChats());
      if (new URL(req.url).searchParams.has("digest")) return Response.json(await digest());
      if (new URL(req.url).searchParams.has("sheet")) return Response.json(await syncSheet());
      if (new URL(req.url).searchParams.has("glovo")) return Response.json(await remindGlovo(kyivToday()));
      const slot = new URL(req.url).searchParams.get("take_remind");
      if (slot && /^(10|14|18)$/.test(slot)) {
        const intro = await sendGoogleIntro(kyivToday(), slot).catch((e) => ({ error: (e as Error).message }));
        const google = await remindGoogle(kyivToday(), slot).catch((e) => ({ error: (e as Error).message }));
        return Response.json({ ...await remindTake(kyivToday(), slot), google, intro });
      }
      if (new URL(req.url).searchParams.has("report")) return Response.json({ ok: true, reported: await morningReport(kyivToday()) });
      if (new URL(req.url).searchParams.has("google_howto")) return Response.json(await sendGoogleHowto());
      if (new URL(req.url).searchParams.has("feedback_invite")) return Response.json(await sendFeedbackInvite());
      if (new URL(req.url).searchParams.has("google_pick")) {
        const { count } = await db.from("google_reviews").select("key", { count: "exact", head: true }).is("reply", null)
          .gt("published_at", new Date(Date.now() - 7 * 86400000).toISOString());
        return Response.json(await sendBacklogPick(kyivToday(), count ?? 0));
      }
      const key = new URL(req.url).searchParams.get("announce");
      if (key) return Response.json(await announce(key));
      return await setup(req);
    }
    if (req.headers.get("x-telegram-bot-api-secret-token") !== await webhookSecret()) {
      return new Response("forbidden", { status: 403 });
    }
    const update = await req.json();
    const post = update.message ?? update.channel_post;
    if (post && post.chat?.type !== "private") await onGroupMessage(post);
    else if (update.message) await onMessage(update.message);
    else if (update.my_chat_member) await onMembership(update.my_chat_member);
    else if (update.callback_query) await onCallback(update.callback_query);
  } catch (e) {
    console.error(e);
  }
  return new Response("ok");
});
