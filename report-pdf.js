/* Місячний звіт-аналіз «Відгуки» у PDF (pdfmake), у фірмовому стилі Кебабці (як «Щастя любить подарунки»):
   бірюза #14AFA8, Unbounded, логотип, нумеровані розділи, таблиці з бірюзовою шапкою, номери сторінок.
   Той самий файл працює в апці (браузер) і в Node.
   reportFacts(D) → короткі факти для ШІ-аналітика; buildReport(D, AI, logo) → документ pdfmake.
   AI = { headline, findings:[{title,text}], actions:[{task,who,when}], notes:{sources,topics,points,praise} } або null
   (тоді висновки пишуться за правилами з цифр). */
(function (root) {
  var C = {
    teal: "#14AFA8", tealDark: "#0B6F6B", tealSoft: "#E3F6F5", ink: "#15302F", ink2: "#4E6766", hint: "#8A9C9B",
    line: "#DCEAE8", pink: "#FDEAF1", pinkInk: "#C8325F", card: "#F4F8F7", bg2: "#E6EEEC", prevBar: "#B8C7C5", srcA: "#14AFA8", srcB: "#F2B84B", srcC: "#4C8DF0", srcD: "#8E6CE0", good: "#0B8F7F", bad: "#D8384F", warn: "#D98A1E",
    s5: "#14AFA8", s4: "#7FD3CF", s3: "#F2B84B", s2: "#F08A5D", s1: "#D8384F",
  };
  var MON = ["січень", "лютий", "березень", "квітень", "травень", "червень", "липень", "серпень", "вересень", "жовтень", "листопад", "грудень"];
  var MON_GEN = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];
  var MON_LOC = ["січні", "лютому", "березні", "квітні", "травні", "червні", "липні", "серпні", "вересні", "жовтні", "листопаді", "грудні"];
  var MON_SH = ["січ", "лют", "бер", "кві", "тра", "чер", "лип", "сер", "вер", "жов", "лис", "гру"];
  var FEEDS = ["Оцінки в додатку", "Google", "Glovo", "Bolt"];
  var W = 515, MX = 40;

  // ---------- helpers ----------
  function num(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " "); }
  function dec(x, k) { return x == null || isNaN(x) ? "—" : x.toFixed(k == null ? 2 : k).replace(".", ","); }
  function pct(a, b) { return b ? Math.round((a / b) * 100) + "%" : "—"; }
  function plural(n, a, b, c) { var m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; }
  function sk(n) { return num(n) + " " + plural(n, "скарга", "скарги", "скарг"); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function avg(list) { var s = 0, n = 0; list.forEach(function (r) { if (r.st) { s += r.st; n++; } }); return n ? s / n : null; }
  function count(list, fn) { var m = {}; list.forEach(function (r) { var ks = fn(r); (Array.isArray(ks) ? ks : [ks]).forEach(function (k) { if (k != null) m[k] = (m[k] || 0) + 1; }); }); return m; }
  function top(m, n) { return Object.keys(m).map(function (k) { return [k, m[k]]; }).sort(function (a, b) { return b[1] - a[1] || a[0].localeCompare(b[0], "uk"); }).slice(0, n || 99); }
  function day(iso) {
    if (!iso) return "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso.slice(8, 10) + "." + iso.slice(5, 7);
    var p = new Intl.DateTimeFormat("uk-UA", { timeZone: "Europe/Kyiv", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso)).reduce(function (a, x) { a[x.type] = x.value; return a; }, {});
    return p.day + "." + p.month;
  }
  function clean(t) { return String(t || "").replace(/\r/g, "").replace(/ʼ/g, "’").replace(/\s+/g, " ").trim(); }
  function cut(t, n) { t = clean(t); return t.length > n ? t.slice(0, n).replace(/\s+\S*$/, "") + "…" : t; }
  var EMO = /((?:[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}‍️⃣])+)/u;
  function rich(t) { // emoji drawn with Noto Emoji; skin-tone marks dropped
    var parts = String(t).split(EMO), out = [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      if (i % 2) { var e = parts[i].replace(/[️\u{1F3FB}-\u{1F3FF}]/gu, ""); if (e) out.push({ text: e, font: "Emoji" }); } else out.push(parts[i]);
    }
    return out.length ? out : [""];
  }
  function delta(now, was, lowerIsBetter, isDec) {
    if (was == null || now == null) return null;
    var d = now - was, z = Math.abs(d) < 0.0001, txt = (z ? "±" : d > 0 ? "+" : "−") + (isDec ? dec(Math.abs(d)) : num(Math.round(Math.abs(d))));
    return { text: txt, color: z ? C.hint : (lowerIsBetter ? d < 0 : d > 0) ? C.good : C.bad, bold: true };
  }

  // ---------- facts: everything the report counts, in one place ----------
  function facts(D) {
    var F = {};
    var mi = Number(D.month.slice(5, 7)) - 1, year = D.month.slice(0, 4);
    F.mi = mi; F.year = year;
    // One month (as before) or a run of months D.from..D.to, compared with as many months just before it.
    var n = D.months || 1, fm = Number((D.from || D.month).slice(5, 7)) - 1, fy = (D.from || D.month).slice(0, 4);
    F.single = n === 1; F.n = n;
    if (F.single) {
      F.monthName = MON[mi] + " " + year; F.vsLoc = "у " + MON_LOC[(mi + 11) % 12]; F.vsGen = "до " + MON_GEN[(mi + 11) % 12];
      F.colPrev = "У " + MON_LOC[(mi + 11) % 12]; F.curShort = cap(MON[mi]); F.prevShort = cap(MON[(mi + 11) % 12]); F.prevName = MON[(mi + 11) % 12];
    } else {
      F.monthName = fy === year ? MON[fm] + " – " + MON[mi] + " " + year : MON[fm] + " " + fy + " – " + MON[mi] + " " + year;
      var pe = (fm + 11) % 12, ps = ((fm - n) % 12 + 12) % 12;
      F.vsLoc = "за попер. " + n + " міс."; F.vsGen = "до попередніх " + n + " міс."; F.colPrev = "Попередні " + n + " міс.";
      F.curShort = cap(MON_SH[fm]) + "–" + MON_SH[mi]; F.prevShort = cap(MON_SH[ps]) + "–" + MON_SH[pe]; F.prevName = MON[ps] + " – " + MON[pe];
    }
    // Glovo has come in automatically since 30 Oct 2026 and Bolt since Nov 2026: a comparison with months before is partial.
    var pStart = (function () { var y = +fy, m = fm - n; while (m < 0) { m += 12; y--; } return y + "-" + String(m + 1).padStart(2, "0"); })();
    F.prevPartial = pStart < "2026-11";
    F.word = F.single ? "місяць" : "період"; F.wordGen = F.single ? "місяця" : "періоду";
    var LOC = {}; D.locs.forEach(function (l) { LOC[l.id] = l.name; });
    F.lname = function (id) { return id ? LOC[id] || "Точка №" + id : "Без точки"; };
    F.short = function (id) { return F.lname(id).replace(/^Львів, /, ""); };
    F.tiny = function (id) { return F.short(id).replace(/ \(.*\)$/, "").replace(/^Івано-Франківськ, /, "Франк. ").replace(/, бульвар Шевченка$/, "").replace("Чернівці, Небесної Сотні", "Чернівці").replace("Бельведерська 28", "Бельведерська"); };
    var cs = F.cs = D.c || [], app = D.app || [], g = D.g || [], gl = D.glovo || [], bolt = D.bolt || [];
    var prev = F.prev = D.prev || { c: [], app: [] };
    var mk = D.months ? "cur" : D.month + "-01", pmk = D.months ? "prev" : null; if (!D.months) pmk = (function () { var y = +year, m = mi; if (m === 0) { y--; m = 12; } return y + "-" + String(m).padStart(2, "0") + "-01"; })();
    var checks = {}, checksPrev = {}; (D.checks || []).forEach(function (k) { if (k.m === mk) checks[k.l] = k.n; else if (k.m === pmk) checksPrev[k.l] = k.n; });
    var GM = {}; (D.gm || []).forEach(function (x) { if (x.m === mk) GM[x.l] = x; });
    var glovoTotal = (D.glovo_n || []).reduce(function (s, x) { return s + x.n; }, 0);
    var hasText = function (r) { return String(r.t || "").trim().length > 0; };
    F.open = cs.filter(function (c) { return !c.r; }); F.solvedN = cs.length - F.open.length; F.takenN = F.open.filter(function (c) { return c.tk; }).length;
    F.chOf = count(cs, function (c) { return c.ch; }); F.chPrev = count(prev.c, function (c) { return c.ch; });
    function per1000(list, ck) { var n = 0, k = 0; Object.keys(ck).forEach(function (l) { k += ck[l]; n += list.filter(function (c) { return String(c.l) === l; }).length; }); return k ? (n / k) * 1000 : null; }
    F.rateNow = per1000(cs, checks); F.ratePrev = per1000(prev.c, checksPrev);
    F.appAvg = avg(app); var pN = 0, pS = 0; prev.app.forEach(function (x) { pN += x.n; pS += x.s; }); F.appPrevAvg = pN ? pS / pN : null;
    F.topicNow = count(cs, function (c) { return c.tp && c.tp.length ? c.tp : null; }); F.topicPrev = count(prev.c, function (c) { return c.tp && c.tp.length ? c.tp : null; });
    F.noTopic = cs.filter(function (c) { return !c.tp || !c.tp.length; }).length; F.topics = top(F.topicNow);
    var ids = D.locs.map(function (l) { return l.id; }); cs.forEach(function (c) { if (ids.indexOf(c.l) < 0) ids.push(c.l); });
    F.L = ids.map(function (id) {
      var mine = cs.filter(function (c) { return c.l === id; }), ap = app.filter(function (r) { return r.l === id; });
      return { id: id, n: mine.length, prev: prev.c.filter(function (c) { return c.l === id; }).length, open: mine.filter(function (c) { return !c.r; }).length,
        untaken: mine.filter(function (c) { return !c.r && !c.tk; }).length, ck: checks[id], rate: checks[id] ? (mine.length / checks[id]) * 1000 : null, app: avg(ap), gm: GM[id],
        tps: top(count(mine, function (c) { return c.tp && c.tp.length ? c.tp : null; }), 2) };
    }).sort(function (a, b) { return b.n - a.n || (b.rate || 0) - (a.rate || 0) || F.lname(a.id).localeCompare(F.lname(b.id), "uk"); });
    var dupMap = {}; cs.forEach(function (c) { var t = clean(c.t).toLowerCase(); if (t.length > 15) (dupMap[c.l + "|" + t.slice(0, 80)] = dupMap[c.l + "|" + t.slice(0, 80)] || []).push(c); });
    F.dups = Object.keys(dupMap).map(function (k) { return dupMap[k]; }).filter(function (x) { return x.length > 1; });
    F.dupExtra = F.dups.reduce(function (s, x) { return s + x.length - 1; }, 0);
    F.SRC = [{ name: "Оцінки в додатку", rows: app, total: app.length }, { name: "Google", rows: g, total: g.length }, { name: "Glovo", rows: gl, total: glovoTotal, noStars: true }, { name: "Bolt", rows: bolt, total: bolt.length }]
      .map(function (s) {
        var list = cs.filter(function (c) { return c.ch === s.name; }), dist = [0, 0, 0, 0, 0, 0];
        s.rows.forEach(function (r) { if (r.st) dist[r.st]++; });
        s.text = s.rows.filter(hasText).length; s.comp = list.length; s.ok = list.filter(function (c) { return c.r; }).length;
        s.avg = s.noStars ? null : avg(s.rows); s.dist = dist; s.low = dist[1] + dist[2] + dist[3]; return s;
      });
    // «Сайт» (operators) is always listed, even with 0, so an empty month is visible
    Object.keys(F.chOf).concat(F.chOf["Сайт"] ? [] : ["Сайт"]).filter(function (ch) { return FEEDS.indexOf(ch) < 0; }).sort(function (a, b) { return a.localeCompare(b, "uk"); }).forEach(function (ch) {
      var list = cs.filter(function (c) { return c.ch === ch; }); F.SRC.push({ name: ch, total: list.length, text: list.length, comp: list.length, ok: list.filter(function (c) { return c.r; }).length, manual: true });
    });
    F.totalReviews = F.SRC.reduce(function (s, x) { return s + x.total; }, 0); F.totalText = F.SRC.reduce(function (s, x) { return s + x.text; }, 0);
    F.pos = app.concat(g).concat(bolt).filter(function (r) { return r.st >= 4 && hasText(r); });
    var PRAISE = [["Смачно", /смач|смак|топ|імба|бомба|файно|кайф|супер/i], ["Персонал і сервіс", /персонал|касир|дівчат|хлопц|обслуг|сервіс|привітн|ввічлив/i], ["Швидко", /швидк|оперативн/i],
      ["Атмосфера, чисто", /атмосфер|затишн|чисто/i], ["Великі порції, ситно", /порці|ситн|великий|багато/i], ["Свіже, якісно", /свіж|якіс/i]];
    F.praise = PRAISE.map(function (p) { return [p[0], F.pos.filter(function (r) { return p[1].test(r.t); }).length]; }).sort(function (a, b) { return b[1] - a[1]; });
    return F;
  }

  // Compact facts for the AI analyst (numbers + a few complaint texts per topic); no guest names or phones.
  function reportFacts(D) {
    var F = facts(D);
    return {
      period: F.monthName, months: F.n, prev_period: F.prevName, prev_period_partial: F.prevPartial, points: D.locs.length, only_chosen_points: !!D.only,
      totals: { reviews: F.totalReviews, with_text: F.totalText, complaints: F.cs.length, complaints_prev: F.prev.c.length, solved: F.solvedN, taken_not_solved: F.takenN,
        untaken: F.open.length - F.takenN, per_1000_checks: F.rateNow && +F.rateNow.toFixed(2), per_1000_checks_prev: F.ratePrev && +F.ratePrev.toFixed(2),
        app_avg: F.appAvg && +F.appAvg.toFixed(2), app_avg_prev: F.appPrevAvg && +F.appPrevAvg.toFixed(2) },
      sources: F.SRC.map(function (s) { return { name: s.name, reviews: s.total, with_text: s.text, avg: s.avg && +s.avg.toFixed(2), low_1_3: s.low, complaints: s.comp, complaints_prev: F.chPrev[s.name] || 0, solved: s.ok }; }),
      topics: F.topics.map(function (t) { return { topic: t[0], now: t[1], prev: F.topicPrev[t[0]] || 0,
        where: top(count(F.cs.filter(function (c) { return (c.tp || []).indexOf(t[0]) >= 0; }), function (c) { return c.l; }), 3).map(function (w) { return F.short(+w[0]) + " " + w[1]; }),
        examples: F.cs.filter(function (c) { return (c.tp || []).indexOf(t[0]) >= 0; }).slice(0, 4).map(function (c) { return cut(c.t, 140); }) }; }),
      no_topic: F.noTopic,
      locations: F.L.filter(function (x) { return x.n || x.prev; }).map(function (x) { return { point: F.short(x.id), complaints: x.n, prev: x.prev, open: x.open, untaken: x.untaken,
        per_1000: x.rate && +x.rate.toFixed(2), app_avg: x.app && +x.app.toFixed(2), google: x.gm ? [x.gm.a, x.gm.b] : null, top_topic: x.tps[0] ? x.tps[0][0] : null }; }),
      no_complaints: F.L.filter(function (x) { return !x.n; }).map(function (x) { return F.short(x.id); }),
      duplicates: F.dups.map(function (x) { return { point: F.short(x[0].l), times: x.length, text: cut(x[0].t, 80) }; }),
      praise: { positive_with_text: F.pos.length, mentions: F.praise.map(function (p) { return p[0] + " " + p[1]; }) },
    };
  }

  // ---------- brand pieces ----------
  function tableLayout(pad) {
    return { hLineWidth: function (i, n) { return i <= 1 ? 0 : i === n.table.body.length ? 0.8 : 0.6; }, vLineWidth: function () { return 0; },
      hLineColor: function () { return C.line; }, fillColor: function (i) { return i === 0 ? C.teal : null; },
      paddingLeft: function () { return 7; }, paddingRight: function () { return 7; }, paddingTop: function (i) { return i === 0 ? 6 : pad; }, paddingBottom: function (i) { return i === 0 ? 6 : pad; } };
  }
  function th(t, right) { return { text: t, style: "th", alignment: right ? "right" : "left" }; }
  function td(t, right, extra) { var o = { text: t, alignment: right ? "right" : "left" }; for (var k in extra || {}) o[k] = extra[k]; return o; }
  function heading(n, title, lead, newPage) { // numbered teal circle + title + teal lead sentence
    return { stack: [
      { columns: [{ width: 20, stack: [{ canvas: [{ type: "ellipse", x: 9, y: 9.5, r1: 9, r2: 9, color: C.teal }] }, { text: String(n), style: "hNum", relativePosition: { x: 0, y: -16 }, alignment: "center", width: 18 }] },
        { width: "*", text: title, style: "h1", id: "s" + n }], columnGap: 6 },
      lead ? { text: rich(lead), style: "leadTeal", margin: [0, 9, 0, 0] } : ""], margin: [0, 0, 0, 16], pageBreak: newPage ? "before" : undefined };
  }
  function typo(o) { // straight and modifier apostrophes → ’ in every text of the document
    if (Array.isArray(o)) { for (var i = 0; i < o.length; i++) { if (typeof o[i] === "string") o[i] = o[i].replace(/['ʼ]/g, "’"); else typo(o[i]); } return; }
    if (!o || typeof o !== "object") return;
    for (var k in o) { if (k === "image" || k === "canvas") continue; if (typeof o[k] === "string" && k === "text") o[k] = o[k].replace(/['ʼ]/g, "’"); else if (typeof o[k] === "object") typo(o[k]); }
  }
  function sectionStart(content, from) { content[from].headlineLevel = 1; }
  function keep(content, from) { content.push({ stack: content.splice(from), unbreakable: true, margin: [0, 0, 0, 28] }); } // heading never parted from its table
  function sub(title) { return { text: title, style: "h2", margin: [0, 20, 0, 9] }; }
  function cards(items) {
    var gap = 8, w = (W - gap * (items.length - 1)) / items.length;
    return { columns: items.map(function (k) {
      return { width: w, table: { widths: ["*"], body: [[{ stack: [{ text: k[0], style: "cardLabel" }, { text: k[1], style: "cardNum" }, { text: k[2] || " ", style: "cardNote" }], margin: [10, 8, 8, 8] }]] },
        layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.tealSoft; } } };
    }), columnGap: gap };
  }
  function conclusion(text, first) { // first: right under the heading, the takeaway before the evidence
    if (!text) return "";
    return { table: { widths: [3, "*"], body: [[{ text: "", fillColor: C.teal }, { stack: [{ text: "Висновок", style: "calloutT" }, { text: rich(text), style: "body", margin: [0, 3, 0, 0] }], margin: [10, 9, 10, 9] }]] },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 0; }, paddingTop: function () { return 0; }, paddingBottom: function () { return 0; }, fillColor: function (i, n, c) { return c === 0 ? C.teal : C.tealSoft; } },
      margin: first ? [0, 0, 0, 14] : [0, 12, 0, 0], unbreakable: true };
  }
  function callout(title, body) {
    return { table: { widths: ["*"], body: [[{ stack: [{ text: title, style: "calloutT" }, { text: body, style: "body", margin: [0, 4, 0, 0] }], margin: [12, 10, 12, 10] }]] },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.tealSoft; } }, margin: [0, 0, 0, 8], unbreakable: true };
  }
  function hbar(value, max, width) {
    var w = max ? Math.max(value ? 2 : 0, (value / max) * width) : 0;
    return { canvas: [{ type: "rect", x: 0, y: 0, w: width, h: 8, r: 4, color: C.tealSoft }].concat(w ? [{ type: "rect", x: 0, y: 0, w: w, h: 8, r: 4, color: C.teal }] : []), margin: [0, 3, 0, 0] };
  }
  function pairBar(now, was, max, width) { // this month (teal) over last month (grey)
    var a = max ? Math.max(now ? 2 : 0, (now / max) * width) : 0, b = max ? Math.max(was ? 2 : 0, (was / max) * width) : 0;
    return { canvas: [{ type: "rect", x: 0, y: 0, w: width, h: 7, r: 3.5, color: C.bg2 }].concat(a ? [{ type: "rect", x: 0, y: 0, w: a, h: 7, r: 3.5, color: C.teal }] : [])
      .concat(b ? [{ type: "rect", x: 0, y: 10, w: b, h: 3, r: 1.5, color: C.prevBar }] : []), margin: [0, 2, 0, 0] };
  }
  function legend(items) {
    return { text: items.map(function (it, i) { return [{ text: "■ ", font: "UnbH", color: it[0] }, it[1] + (i < items.length - 1 ? "     " : "")]; }).reduce(function (a, b) { return a.concat(b); }, []), style: "tiny", margin: [0, 6, 0, 0] };
  }
  function statusBar(ok, work, wait, width) { // how complaints are closed: solved / in work / waiting
    var t = ok + work + wait, x = 0, r = [];
    [[ok, C.good], [work, C.warn], [wait, C.bad]].forEach(function (p) { if (!p[0]) return; var w = (p[0] / t) * width; r.push({ type: "rect", x: x, y: 0, w: w, h: 10, color: p[1] }); x += w; });
    return { canvas: r.length ? r : [{ type: "rect", x: 0, y: 0, w: width, h: 10, color: C.bg2 }], margin: [0, 2, 0, 0] };
  }
  function shareBar(parts, width) { // 100% bar: share of all reviews by source
    var t = parts.reduce(function (s, p) { return s + p[1]; }, 0), x = 0, r = [];
    parts.forEach(function (p) { var w = (p[1] / t) * width; r.push({ type: "rect", x: x, y: 0, w: Math.max(w - 1.5, 0.5), h: 16, color: p[2] }); x += w; });
    return { stack: [{ canvas: r }, { columns: parts.map(function (p) { return { width: Math.max((p[1] / t) * width, 52), stack: [{ text: p[0], style: "small", bold: true, color: C.ink }, { text: num(p[1]) + " · " + pct(p[1], t), style: "tiny" }] }; }), columnGap: 0, margin: [0, 5, 0, 0] }], margin: [0, 0, 0, 16] };
  }
  function stack5(dist, width) {
    var tot = dist[1] + dist[2] + dist[3] + dist[4] + dist[5], x = 0, rects = [];
    if (!tot) return { text: "—", color: C.hint };
    [5, 4, 3, 2, 1].forEach(function (s) { var w = (dist[s] / tot) * width; if (w > 0) rects.push({ type: "rect", x: x, y: 0, w: w, h: 9, color: C["s" + s] }); x += w; });
    return { canvas: rects, margin: [0, 3, 0, 0] };
  }
  function miniStat(label, value, note, color) {
    return { stack: [{ text: label, style: "cardLabel" }, { text: value, style: "statNum", color: color || C.ink }, { text: note || " ", style: "cardNote" }] };
  }
  function starRows(dist) { // 5 → 1 stars: label, bar, count
    var tot = dist[1] + dist[2] + dist[3] + dist[4] + dist[5], max = Math.max(dist[1], dist[2], dist[3], dist[4], dist[5]);
    return { table: { widths: [34, "*", 30], body: [5, 4, 3, 2, 1].map(function (k) {
      var w = max ? Math.max(dist[k] ? 2 : 0, (dist[k] / max) * 120) : 0;
      return [{ text: k + (k === 1 ? " зірка" : " зірки").replace("5 зірки", "5 зірок"), style: "small" },
        { canvas: [{ type: "rect", x: 0, y: 0, w: 120, h: 7, r: 3.5, color: C.bg2 }].concat(w ? [{ type: "rect", x: 0, y: 0, w: w, h: 7, r: 3.5, color: C["s" + k] }] : []), margin: [0, 3, 0, 0] },
        { text: num(dist[k]) + (tot ? "" : ""), style: "small", alignment: "right", color: C.ink }];
    }) }, layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 0; }, paddingTop: function () { return 1; }, paddingBottom: function () { return 1; } } };
  }
  function listLines(title, items, empty) {
    return { stack: [{ text: title, style: "cardLabel", margin: [0, 0, 0, 4] }].concat(items.length ? items.map(function (it) {
      return { columns: [{ text: it[0], style: "small", color: C.ink }, { width: 24, text: String(it[1]), style: "small", bold: true, color: C.ink, alignment: "right" }], margin: [0, 0, 0, 2.5] };
    }) : [{ text: empty, style: "small", color: C.hint }]) };
  }
  function sourceBlock(F, s) {
    var list = F.cs.filter(function (c) { return c.ch === s.name; }), was = F.chPrev[s.name];
    var tps = top(count(list, function (c) { return c.tp && c.tp.length ? c.tp : null; }), 4);
    var pts = top(count(list, function (c) { return c.l; }), 4).map(function (x) { return [F.tiny(+x[0]), x[1]]; });
    var ex = list.filter(function (c) { var n = clean(c.t).length; return n > 40 && n < 170; }).slice(-1)[0];
    var dC = delta(s.comp, was, true);
    var head = { columns: [{ text: s.name, style: "h2" }, { width: "auto", text: s.noStars ? "не ставить зірок" : "", style: "small", color: C.hint, margin: [0, 2, 0, 0] }], margin: [0, 0, 0, 6] };
    var stats = { columns: [
      miniStat("Відгуків", num(s.total), num(s.text) + " з текстом"),
      miniStat("Середня", s.noStars ? "—" : dec(s.avg), s.noStars ? "лише текст" : pct(s.low, s.total) + " на 1–3 зірки"),
      miniStat("Скарг", String(s.comp), was != null ? [dC || "", { text: "  " + F.vsLoc + " " + was, color: C.ink2 }] : " "),
      miniStat("Вирішено", s.comp ? pct(s.ok, s.comp) : "—", s.ok + " з " + s.comp, !s.comp ? C.hint : s.ok / s.comp >= 0.5 ? C.good : C.bad),
    ], columnGap: 10, margin: [0, 0, 0, 7] };
    var cols = { columns: [
      { width: 190, stack: s.noStars ? [{ text: "Оцінки", style: "cardLabel", margin: [0, 0, 0, 4] }, { text: "Glovo не передає зірок, тому скаргою вважаємо відгук з негативним текстом.", style: "small" }]
        : [{ text: "Оцінки", style: "cardLabel", margin: [0, 0, 0, 4] }, starRows(s.dist)] },
      { width: "*", stack: [listLines("Про що скарги", tps, "скарг немає")] },
      { width: "*", stack: [listLines("Де найбільше скарг", pts, "скарг немає")] },
    ], columnGap: 18 };
    var body = [head, stats, cols];
    if (ex) body.push({ text: [{ text: "Приклад скарги, " + F.tiny(ex.l) + ", " + day(ex.d) + ":  ", bold: true, color: C.ink2 }].concat(rich("«" + clean(ex.t) + "»")), style: "small", margin: [0, 9, 0, 0] });
    return { table: { widths: ["*"], body: [[{ stack: body, margin: [14, 10, 14, 10] }]] },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.card; } }, margin: [0, 0, 0, 10], unbreakable: true };
  }
  function sourceManual(F, man) {
    return { table: { widths: ["*"], body: [[{ stack: [{ text: "Сайт, Instagram, Telegram та інші, що вносять вручну", style: "h2", margin: [0, 0, 0, 6] },
      { text: man.map(function (s) { return s.name + ": " + sk(s.comp) + ", вирішено " + s.ok; }).join(" · ") + ". Тут рахуються лише скарги, які хтось вніс в апку, а не всі відгуки." + (man.some(function (s) { return s.name === "Сайт" && !s.comp; }) ? " З сайту оператори за " + F.word + " не внесли жодної скарги." : ""), style: "small" }], margin: [14, 12, 14, 12] }]] },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.card; } }, margin: [0, 0, 0, 10], unbreakable: true };
  }
  function status(c) { return c.r ? { text: "вирішено", color: C.good } : c.tk ? { text: "в роботі", color: C.warn } : { text: "чекає", color: C.bad }; }

  // ---------- rule-based analysis, used when the AI did not answer ----------
  function autoAnalysis(F) {
    var A = { headline: "", findings: [], actions: [], notes: {} }, cs = F.cs, bySrc = top(F.chOf, 2);
    var dC = F.prev.c.length ? cs.length - F.prev.c.length : null;
    A.headline = "За " + F.monthName + " — " + sk(cs.length) + (dC != null ? " (" + (dC >= 0 ? "+" : "−") + Math.abs(dC) + " " + F.vsGen + ")" : "") + ", вирішено " + pct(F.solvedN, cs.length) + "." +
      (F.topics[0] ? " Головна тема — «" + F.topics[0][0] + "»." : "");
    if (bySrc.length) A.findings.push({ title: "Звідки скарги", text: "Найбільше з «" + bySrc[0][0] + "» (" + bySrc[0][1] + ")" + (bySrc[1] ? " і «" + bySrc[1][0] + "» (" + bySrc[1][1] + ")" : "") + "." });
    if (F.topics.length) A.findings.push({ title: "На що скаржаться", text: F.topics.slice(0, 3).map(function (x) { return "«" + x[0] + "» " + x[1]; }).join(", ") + "." });
    var w = F.L.filter(function (x) { return x.n; }).slice(0, 3);
    if (w.length > 1) A.findings.push({ title: "Де найбільше", text: w.map(function (x) { return F.short(x.id) + " (" + x.n + ")"; }).join(", ") + "." });
    A.findings.push({ title: "Рішення", text: "Вирішено " + F.solvedN + " з " + cs.length + ". " + sk(F.open.length - F.takenN) + " ще ніхто не взяв у роботу." });
    if (F.dupExtra) A.findings.push({ title: "Схожі на дублі", text: sk(F.dupExtra) + " дослівно повторюють іншу на тій самій точці." });
    var un = F.L.filter(function (x) { return x.untaken; }).sort(function (a, b) { return b.untaken - a.untaken; }).slice(0, 3);
    if (un.length) A.actions.push({ task: "Взяти в роботу скарги без відповідального: " + un.map(function (x) { return F.short(x.id) + " (" + x.untaken + ")"; }).join(", "), who: "адміни точок", when: "цього тижня" });
    if (F.topics[0]) A.actions.push({ task: "Розібрати причину теми «" + F.topics[0][0] + "»" + (F.L.length > 1 ? " на точках, де її найбільше" : ""), who: "операційний відділ", when: "до наступного звіту" });
    return A;
  }

  function buildReport(D, AI, logo) {
    var F = facts(D), cs = F.cs, A = AI && AI.headline ? AI : autoAnalysis(F), N = A.notes || {};
    var madeTxt = new Intl.DateTimeFormat("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(D.made || Date.now()));
    var dC = delta(cs.length, F.prev.c.length || null, true);
    var content = [];

    // ================= Cover =================
    content.push(logo ? { image: logo, width: 118 } : { text: "Кебабця", style: "h1" });
    content.push({ margin: [0, 250, 0, 0], table: { body: [[{ text: "Відділ маркетингу · сформовано " + madeTxt, style: "chip", margin: [7, 4, 7, 4] }]] },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.pink; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 0; }, paddingTop: function () { return 0; }, paddingBottom: function () { return 0; } } });
    content.push({ text: "Відгуки за", style: "cover", margin: [0, 16, 0, 0] });
    content.push({ text: F.monthName, style: "cover", color: C.teal, fontSize: F.monthName.length > 24 ? 26 : 34 });
    if (D.only) content.push({ text: D.locs.length <= 3 ? D.locs.map(function (l) { return l.name; }).join(" · ") : D.locs.length + " " + plural(D.locs.length, "точка", "точки", "точок") + ": " + D.locs.map(function (l) { return F.tiny(l.id); }).join(", "), style: "h2", color: C.ink, margin: [0, 10, 40, 0] });
    content.push({ text: (F.single ? "Місячний звіт-аналіз" : "Звіт-аналіз за " + F.n + " міс.") + " по всіх джерелах: додаток, Google, Glovo, Bolt, Instagram, Telegram. Що змінилося за " + F.word + ", на що скаржаться гості, " + (D.only && D.locs.length === 1 ? "що потребує уваги" : "які точки потребують уваги") + " і що зробити.", style: "coverLead", margin: [0, 14, 70, 0] });
    content.push({ absolutePosition: { x: MX, y: 676 }, table: { widths: [W], body: [[{ columns: [
      { stack: [{ text: num(F.totalReviews), style: "bandNum" }, { text: "відгуків і оцінок з усіх джерел, " + num(F.totalText) + " з текстом", style: "bandNote" }] },
      { stack: [{ text: sk(cs.length), style: "bandNum" }, { text: (dC ? dC.text + " " + F.vsGen + ", " : "") + "вирішено " + pct(F.solvedN, cs.length), style: "bandNote" }] },
      { stack: [{ text: D.locs.length + " " + plural(D.locs.length, "точка", "точки", "точок"), style: "bandNum" }, { text: D.only ? "вибрані точки, лише їхні відгуки" : "уся мережа, рейтинг точок усередині", style: "bandNote" }] },
    ], columnGap: 14, margin: [18, 18, 18, 18] }]] }, layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.teal; } } });

    // ================= 1. Головне =================
    var hn = 0, one = D.locs.length === 1;
    content.push(heading(++hn, "Головне за " + F.word, A.headline, true));
    var dR = delta(F.rateNow, F.ratePrev, true, true), dA = delta(F.appAvg, F.appPrevAvg, false, true);
    var vs = function (d, was) { return d ? [d, { text: "  " + F.vsLoc + " " + was, color: C.ink2 }] : ""; };
    content.push(cards([
      ["Скарг", num(cs.length), vs(dC, F.prev.c.length)],
      ["На 1000 чеків", dec(F.rateNow, 1), vs(dR, dec(F.ratePrev, 1))],
      ["Вирішено", pct(F.solvedN, cs.length), F.solvedN + " з " + cs.length + ", ще " + F.takenN + " в роботі"],
      ["Оцінка в додатку", dec(F.appAvg), vs(dA, dec(F.appPrevAvg))],
    ]));
    if (F.prevPartial) content.push({ text: "Порівняння з " + (F.single ? F.prevName : "попередніми " + F.n + " міс. (" + F.prevName + ")") + " неповне: Glovo підтягується автоматично з 30 жовтня 2026, Bolt з листопада 2026, тож раніше з них було менше відгуків і скарг.", style: "tiny", margin: [0, 8, 0, 0] });
    content.push(sub(F.single ? "Що показав місяць" : "Що показав період"));
    content.push({ table: { headerRows: 1, widths: [112, "*"], body: [[th("Що"), th("Деталі")]].concat(A.findings.slice(0, 6).map(function (f) { return [{ text: f.title, style: "bodyB" }, { text: rich(f.text), style: "body" }]; })) }, layout: tableLayout(3.5) });
    if (A.actions && A.actions.length) {
      var kA = content.length; content.push(sub("Що зробити"));
      content.push({ table: { headerRows: 1, widths: ["*", 96, 80], body: [[th("Задача"), th("Хто"), th("До коли")]].concat(A.actions.slice(0, 5).map(function (a) { return [{ text: rich(a.task), style: "body" }, { text: a.who, style: "small" }, { text: a.when, style: "small" }]; })) }, layout: tableLayout(3.5) });
      keep(content, kA);
    }

    // ================= 2. Джерела =================
    var k0 = content.length;
    content.push(heading(++hn, "Відгуки по джерелах", "Усі відгуки й оцінки за " + F.word + " з кожного джерела. Скарга — це негативний відгук, який пішов адмінам точки на рішення."));
    content.push(conclusion(N.sources, true));
    content.push(shareBar(F.SRC.filter(function (s) { return !s.manual && s.total; }).map(function (s, i) { return [s.name.replace("Оцінки в додатку", "Додаток"), s.total, [C.srcA, C.srcB, C.srcC, C.srcD][i % 4]]; }).sort(function (a, b) { return b[1] - a[1]; }), W));
    var sb = [[th("Джерело"), th("Відгуків", 1), th("З текстом", 1), th("Середня", 1), th("Оцінки 5 → 1"), th("Скарг", 1), th(F.colPrev, 1), th("Вирішено", 1)]];
    F.SRC.forEach(function (s) {
      var flat = s.noStars || s.manual, was = F.chPrev[s.name];
      sb.push([{ stack: [{ text: s.name.replace("Оцінки в додатку", "Додаток"), style: "bodyB" }, s.manual ? { text: "лише скарги, вручну", style: "tiny" } : s.noStars ? { text: "не дає зірок", style: "tiny" } : ""] },
        td(num(s.total), 1), td(num(s.text), 1), td(flat ? "—" : dec(s.avg), 1, { bold: !flat, color: flat ? C.hint : C.ink }),
        flat ? { text: "—", color: C.hint } : stack5(s.dist, 84), td(String(s.comp), 1, { bold: true }),
        td([{ text: was != null ? String(was) : "—", color: C.hint }, "  ", delta(s.comp, was, true) || ""], 1),
        td(pct(s.ok, s.comp), 1, { bold: true, color: !s.comp ? C.hint : s.ok / s.comp >= 0.5 ? C.good : C.bad })]);
    });
    sb.push([td("Разом", 0, { bold: true }), td(num(F.totalReviews), 1, { bold: true }), td(num(F.totalText), 1, { bold: true }), "", "", td(String(cs.length), 1, { bold: true }),
      td([{ text: String(F.prev.c.length), color: C.hint }, "  ", delta(cs.length, F.prev.c.length, true) || ""], 1), td(pct(F.solvedN, cs.length), 1, { bold: true })]);
    content.push({ table: { headerRows: 1, widths: ["*", 44, 46, 40, 88, 30, 52, 46], body: sb, dontBreakRows: true, keepWithHeaderRows: 1 }, layout: tableLayout(6) });
    content.push({ text: [{ text: "Оцінки 5 → 1: ", bold: true, color: C.ink }, { text: "■ ", font: "UnbH", color: C.s5 }, "5  ", { text: "■ ", font: "UnbH", color: C.s4 }, "4  ", { text: "■ ", font: "UnbH", color: C.s3 }, "3  ", { text: "■ ", font: "UnbH", color: C.s2 }, "2  ", { text: "■ ", font: "UnbH", color: C.s1 }, "1 зірка"], style: "tiny", margin: [0, 6, 0, 0] });
    var kS = content.length;
    content.push(sub("Як закриваємо скарги з кожного джерела"));
    var stRows = F.SRC.filter(function (s) { return s.comp; }).map(function (s) {
      var l = cs.filter(function (c) { return c.ch === s.name; }), ok = l.filter(function (c) { return c.r; }).length, work = l.filter(function (c) { return !c.r && c.tk; }).length, wait = l.length - ok - work;
      return [{ text: s.name.replace("Оцінки в додатку", "Додаток"), style: "bodyB" }, statusBar(ok, work, wait, 196), td(String(l.length), 1, { style: "num" }),
        td([{ text: String(ok), color: C.good, bold: true }, { text: " · ", color: C.hint }, { text: String(work), color: C.warn, bold: true }, { text: " · ", color: C.hint }, { text: String(wait), color: C.bad, bold: true }], 1)];
    });
    var wTot = F.open.length - F.takenN;
    stRows.push([{ text: "Разом", style: "bodyB" }, statusBar(F.solvedN, F.takenN, wTot, 196), td(String(cs.length), 1, { style: "num" }),
      td([{ text: String(F.solvedN), color: C.good, bold: true }, { text: " · ", color: C.hint }, { text: String(F.takenN), color: C.warn, bold: true }, { text: " · ", color: C.hint }, { text: String(wTot), color: C.bad, bold: true }], 1)]);
    content.push({ table: { headerRows: 1, widths: [90, 206, 36, "*"], body: [[th("Джерело"), th("Статус скарг"), th("Скарг", 1), th("Вирішено · в роботі · чекає", 1)]].concat(stRows) }, layout: tableLayout(3) });
    content.push(legend([[C.good, "вирішено"], [C.warn, "взяли в роботу"], [C.bad, "ніхто не взяв"]]));
    keep(content, kS);

    // ================= 3. Теми =================
    // ----- кожне джерело окремо (Роман: «всі відгуки за місяць в розрізі кожного джерела») -----
    content.push(sub("Кожне джерело окремо"));
    content[content.length - 1].margin = [0, 6, 0, 9];
    F.SRC.filter(function (s) { return !s.manual; }).forEach(function (s, i) { content.push(sourceBlock(F, s)); if (i === 0) keep(content, content.length - 2); });
    var man = F.SRC.filter(function (s) { return s.manual; });
    if (man.length) content.push(sourceManual(F, man));

    k0 = content.length;
    content.push(heading(++hn, "На що скаржаться гості", "Одна скарга може мати кілька тем." + (F.noTopic ? " Ще " + sk(F.noTopic) + " без чіткої теми." : "")));
    content.push(conclusion(N.topics, true));
    var pTop = top(F.topicPrev), maxT = Math.max(F.topics.length ? F.topics[0][1] : 0, pTop.length ? pTop[0][1] : 0);
    var tb = [[th("Тема"), th(F.curShort), th("", 1), th(F.prevShort, 1), th("Де найбільше")]];
    F.topics.forEach(function (x) {
      var wh = top(count(cs.filter(function (c) { return (c.tp || []).indexOf(x[0]) >= 0; }), function (c) { return c.l; }), 2), was = F.topicPrev[x[0]] || 0;
      tb.push([{ text: x[0], style: "bodyB" }, pairBar(x[1], was, maxT, 118), td(String(x[1]), 1, { style: "num" }), td([{ text: String(was), color: C.hint }, "  ", delta(x[1], was, true) || ""], 1),
        { text: wh.map(function (w) { return F.tiny(+w[0]) + " " + w[1]; }).join(" · "), style: "small" }]);
    });
    content.push({ table: { headerRows: 1, widths: [100, 124, 22, 56, "*"], body: tb }, layout: tableLayout(5) });
    content.push(legend([[C.teal, F.single ? F.curShort : cap(F.monthName)], [C.prevBar, F.single ? F.prevShort : cap(F.prevName)]]));
    sectionStart(content, k0);

    // ================= 4. Точки (not for a one-location report) =================
    if (!one) {
    k0 = content.length;
    content.push(heading(++hn, "Рейтинг точок", "Зверху точки з найбільшою кількістю скарг. «/1000 ч.» — скарг на 1000 чеків, чесно порівнює великі й малі точки: рожевим — більше за середнє по мережі (" + dec(F.rateNow, 1) + "), яскравіше — удвічі більше."));
    content.push(conclusion(N.points, true));
    var pb = [[th("Точка"), th("Скарг", 1), th("Зміна", 1), th("/1000 ч.", 1), th("Чекає", 1), th("Дод.", 1), th("Google", 1), th("Головна тема")]];
    F.L.filter(function (x) { return x.n; }).forEach(function (x) {
      var gmTxt = x.gm && x.gm.a != null ? (x.gm.a === x.gm.b ? dec(x.gm.b, 1) : dec(x.gm.a, 1) + "→" + dec(x.gm.b, 1)) : "—";
      var hot = x.rate != null && F.rateNow && x.rate >= 2 * F.rateNow;
      pb.push([{ text: F.tiny(x.id), style: "small", color: C.ink }, td(String(x.n), 1, { bold: true }), td([delta(x.n, x.prev, true) || "—"], 1),
        td(x.rate != null ? dec(x.rate, 1) : "—", 1, { color: hot ? C.bad : C.ink2, bold: hot, fillColor: x.rate == null || !F.rateNow ? null : x.rate >= 2 * F.rateNow ? "#FAD7DE" : x.rate >= 1.4 * F.rateNow ? "#FDEDF0" : null }), td(String(x.open), 1, { color: x.open ? C.bad : C.hint, bold: !!x.open }),
        td(dec(x.app), 1, { color: C.ink2 }), td(gmTxt, 1, { color: x.gm && x.gm.b < x.gm.a ? C.bad : x.gm && x.gm.b > x.gm.a ? C.good : C.ink2 }),
        { text: x.tps.length ? x.tps[0][0] : "—", style: "small" }]);
    });
    content.push({ table: { headerRows: 1, widths: ["*", 30, 34, 40, 38, 36, 46, 84], body: pb }, layout: tableLayout(2.1), style: "tblS" });
    sectionStart(content, k0);
    var zero = F.L.filter(function (x) { return !x.n; });
    }
    if (!one && zero.length) content.push({ text: [{ text: "Без жодної скарги: ", bold: true, color: C.ink }, zero.map(function (x) { return F.tiny(x.id); }).join(", ") + "."], style: "small", margin: [0, 8, 0, 0] });

    // ================= 5. Похвали =================
    k0 = content.length;
    content.push(heading(++hn, "Що хвалять гості", num(F.pos.length) + " відгуків на 4–5 зірок з текстом (додаток, Google, Bolt)."));
    content.push(conclusion(N.praise, true));
    var maxP = F.praise[0] ? F.praise[0][1] : 0;
    content.push({ table: { headerRows: 1, widths: [124, "*", 40, 40], body: [[th("Що згадують"), th(""), th("Разів", 1), th("Частка", 1)]].concat(F.praise.map(function (p) {
      return [{ text: p[0], style: "body" }, hbar(p[1], maxP, 220), td(num(p[1]), 1, { style: "num" }), td(pct(p[1], F.pos.length), 1, { color: C.ink2 })]; })) }, layout: tableLayout(5) });
    sectionStart(content, k0);
    var seen = {}, qs = [];
    F.pos.filter(function (r) { var n = clean(r.t).length; return n > 80 && n < 240 && r.st === 5; }).sort(function (a, b) { return clean(b.t).length - clean(a.t).length; })
      .forEach(function (r) { if (qs.length < 3 && !seen[r.l]) { seen[r.l] = 1; qs.push(r); } });
    if (qs.length) {
      k0 = content.length; content.push(sub("Як пишуть самі гості"));
      qs.forEach(function (r, i) { if (i === 1) keep(content, k0); var q = clean(r.t); content.push(callout(F.short(r.l) + " · " + day(r.d), rich(q.charAt(0).toUpperCase() + q.slice(1)))); });
      if (qs.length === 1) keep(content, k0);
    }

    // ================= 6. Скарги (довідка для точок) =================
    content.push(heading(++hn, one ? "Усі скарги" : "Усі скарги по точках", "Кожна скарга " + F.wordGen + (one ? "" : " по точках") + ", з рішенням і статусом. Однакові скарги згорнуто, оцінки без тексту зібрано в один рядок. Фото і повна переписка є в апці.", true));
    var idx = one ? [] : F.L.filter(function (x) { return x.n; });
    content.push({ columns: [0, 1, 2].map(function (col) { var per = Math.ceil(idx.length / 3); return { stack: idx.slice(col * per, (col + 1) * per).map(function (x) {
      return { columns: [{ text: F.tiny(x.id), style: "small", color: C.ink }, { width: 40, text: [{ text: "с. ", color: C.hint, bold: false }, { text: "", pageReference: "p" + x.id }], style: "small", bold: true, color: C.tealDark, alignment: "right", noWrap: true }], margin: [0, 0, 0, 2] }; }) }; }), columnGap: 22, margin: [0, 0, 0, 16] });
    var noText = function (c) { var t = clean(c.t); return t.length < 6 || /^оцінка \d без коментаря$/i.test(t); };
    var STAT = { "вирішено": C.good, "в роботі": C.warn, "чекає": C.bad };
    F.L.filter(function (x) { return x.n; }).forEach(function (x) {
      var mine = cs.filter(function (c) { return c.l === x.id; }).sort(function (a, b) { return String(a.d).localeCompare(String(b.d)) || a.id - b.id; });
      var seenT = {}, rows = [], bare = [];
      mine.forEach(function (c) {
        if (noText(c)) { bare.push(c); return; }
        var k = clean(c.t).toLowerCase() + "|" + c.ch; if (seenT[k]) { seenT[k].times++; return; } c.times = 1; seenT[k] = c; rows.push(c);
      });
      var ok = mine.filter(function (c) { return c.r; }).length, work = mine.filter(function (c) { return !c.r && c.tk; }).length, wait = mine.length - ok - work;
      var hdr = { columns: [{ text: F.lname(x.id), style: "th", fontSize: 8.6, id: "p" + x.id }, { width: "auto", text: sk(x.n) + "  ·  вирішено " + ok + (work ? "  ·  в роботі " + work : "") + (wait ? "  ·  чекає " + wait : ""), style: "th", fontSize: 7.8, bold: false }] };
      var body = [[Object.assign(hdr, { colSpan: 3 }), {}, {}]].concat(rows.map(function (c) {
        var st = status(c), t = cut(c.t, 190), txt = rich(t.charAt(0).toUpperCase() + t.slice(1));
        if (c.times > 1) txt = [{ text: "×" + c.times + " однакових  ", bold: true, color: C.warn }].concat(txt);
        if (c.r) txt = txt.concat([{ text: "   Рішення: " + cut(c.r, 80), color: C.good, fontSize: 7.4 }]);
        return [{ text: [{ text: day(c.d), color: C.ink, bold: true }, "  " + c.ch.replace("Оцінки в додатку", "Додаток") + (c.st ? " " + c.st + "/5" : "")], style: "tiny", color: C.ink2, margin: [0, 0.8, 0, 0] },
          { text: txt, style: "small", color: C.ink },
          { text: [{ text: "● ", font: "UnbH", color: STAT[st.text] }, st.text], style: "small", bold: true, color: STAT[st.text], alignment: "right" }];
      }));
      if (bare.length) {
        var stars = top(count(bare, function (c) { return c.st ? c.st + "/5" : "без оцінки"; })).map(function (z) { return z[0] + (z[1] > 1 ? " ×" + z[1] : ""); }).join(", ");
        body.push([{ text: "", style: "small" }, { text: (rows.length ? "Ще " : "") + bare.length + " " + plural(bare.length, "оцінка", "оцінки", "оцінок") + " без тексту: " + stars, style: "small", color: C.ink2, italics: false },
          { text: bare.every(function (c) { return c.r; }) ? "вирішено" : "", style: "small", color: C.good, alignment: "right" }]);
      }
      content.push({ table: { headerRows: 1, widths: [82, "*", 56], body: body, dontBreakRows: true, keepWithHeaderRows: 1 }, layout: tableLayout(4.5), margin: [0, 0, 0, 12], unbreakable: body.length <= 5 });
    });

    typo(content);
    return {
      pageSize: "A4", pageMargins: [MX, 46, MX, 52],
      info: { title: "Відгуки за " + F.monthName + (D.only && D.locs.length === 1 ? " · " + D.locs[0].name : ""), author: "Кебабця · Відділ маркетингу" },
      defaultStyle: { font: "Body", fontSize: 9, color: C.ink, lineHeight: 1.35 },
      content: content,
      pageBreakBefore: function (node) { return node.headlineLevel === 1 && node.pageBreak !== "before" && node.startPosition.top > 520; },
      footer: function (cur, total) {
        if (cur === 1) return null;
        return { margin: [MX, 16, MX, 0], columns: [{ text: "Кебабця · Відгуки за " + F.monthName + (D.only ? " · " + (D.locs.length === 1 ? F.tiny(D.locs[0].id) : D.locs.length + " " + plural(D.locs.length, "точка", "точки", "точок")) : ""), style: "foot" },
          { width: 52, stack: [{ canvas: [{ type: "rect", x: 0, y: 0, w: 52, h: 16, r: 8, color: C.tealSoft }] }, { text: cur + " / " + total, style: "pageNum", relativePosition: { x: 0, y: -13 }, width: 52, alignment: "center" }] }] };
      },
      styles: {
        cover: { font: "UnbH", fontSize: 34, bold: true, color: C.ink, lineHeight: 1.05 },
        coverLead: { fontSize: 11.5, color: C.ink2, lineHeight: 1.5 },
        chip: { fontSize: 7.5, bold: true, color: C.pinkInk },
        bandNum: { font: "UnbH", fontSize: 17, bold: true, color: "#FFFFFF" },
        bandNote: { fontSize: 8, color: "#E3F6F5", margin: [0, 4, 0, 0], lineHeight: 1.35 },
        hNum: { font: "UnbH", fontSize: 9.5, bold: true, color: "#FFFFFF" },
        h1: { font: "UnbH", fontSize: 17, bold: true, color: C.ink, lineHeight: 1.1 },
        leadTeal: { fontSize: 11, bold: true, color: C.tealDark, lineHeight: 1.45 },
        h2: { font: "UnbH", fontSize: 11, bold: true, color: C.ink },
        statNum: { font: "UnbH", fontSize: 13, bold: true, margin: [0, 2, 0, 1] },
        th: { fontSize: 8, bold: true, color: "#FFFFFF" },
        cardLabel: { fontSize: 8, bold: true, color: C.tealDark },
        cardNum: { font: "UnbH", fontSize: 19, bold: true, color: C.ink, margin: [0, 5, 0, 3], lineHeight: 1.1 },
        cardNote: { fontSize: 7.6, color: C.ink2 },
        calloutT: { fontSize: 8.2, bold: true, color: C.tealDark },
        body: { fontSize: 9, color: C.ink, lineHeight: 1.45 },
        bodyB: { fontSize: 9, bold: true, color: C.ink },
        num: { fontSize: 9.4, bold: true, color: C.ink },
        small: { fontSize: 8, color: C.ink2, lineHeight: 1.4 },
        tblS: { fontSize: 8.2 },
        tiny: { fontSize: 7.2, color: C.hint },
        foot: { fontSize: 7.4, color: C.hint, margin: [0, 3, 0, 0] },
        pageNum: { fontSize: 7.6, bold: true, color: C.tealDark },
      },
    };
  }

  root.buildReport = buildReport;
  root.reportFacts = reportFacts;
  if (typeof module !== "undefined") module.exports = { buildReport: buildReport, reportFacts: reportFacts };
})(typeof window !== "undefined" ? window : globalThis);
