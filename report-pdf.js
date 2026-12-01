/* Місячний звіт-аналіз «Відгуки» у PDF (pdfmake). Той самий файл працює в апці (браузер) і в Node для зразка.
   Власник 2026-12-01: звіт для аналізу, стисло, з узагальненнями і висновками, читабельно.
   buildReport(D) → опис документа pdfmake. Дані D дає api «report_data»:
   { month, made, locs:[{id,name}], c:[скарги {id,l,ch,d,t,s,r,w,st,x,tk,tp}], app:[{l,d,st,t,x}], g:[{id,l,d,st,t,a,rp}],
     glovo:[з текстом {l,d,t,cid}], glovo_n:[{l,n}], bolt:[{l,d,st,t,cid}], prev:{c:[{l,ch,tp}], app:[{l,n,s,t}]},
     gm:[{l,m,total,nw,a,b}], checks:[{l,m,n}] } */
(function (root) {
  var C = {
    acc: "#6D3BF5", accSoft: "#EFE9FF", fg: "#16141F", fg2: "#4A4757", hint: "#85828F", line: "#E9E7EF",
    soft: "#F6F5F9", good: "#1F9D5C", goodSoft: "#E3F5EB", warn: "#D9822B", warnSoft: "#FDF1E3", bad: "#E5484D", badSoft: "#FDECEC",
    s5: "#1F9D5C", s4: "#7DBE55", s3: "#E8A23A", s2: "#E5734D", s1: "#E5484D",
  };
  var MON = ["січень", "лютий", "березень", "квітень", "травень", "червень", "липень", "серпень", "вересень", "жовтень", "листопад", "грудень"];
  var MON_INS = ["січнем", "лютим", "березнем", "квітнем", "травнем", "червнем", "липнем", "серпнем", "вереснем", "жовтнем", "листопадом", "груднем"];
  var MON_LOC = ["січні", "лютому", "березні", "квітні", "травні", "червні", "липні", "серпні", "вересні", "жовтні", "листопаді", "грудні"];
  var FEEDS = ["Оцінки в додатку", "Google", "Glovo", "Bolt"];
  var W = 515; // content width on A4 with 40 pt margins

  // ---------- small helpers ----------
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
    var p = new Intl.DateTimeFormat("uk-UA", { timeZone: "Europe/Kyiv", month: "2-digit", day: "2-digit" }).formatToParts(new Date(iso))
      .reduce(function (a, x) { a[x.type] = x.value; return a; }, {});
    return p.day + "." + p.month;
  }
  function clean(t) { return String(t || "").replace(/\r/g, "").replace(/ʼ/g, "’").replace(/\s+/g, " ").trim(); }
  function cut(t, n) { t = clean(t); return t.length > n ? t.slice(0, n).replace(/\s+\S*$/, "") + "…" : t; }
  // Emoji stay (some comments are only an emoji): drawn with the Noto Emoji font; skin-tone marks are dropped.
  var EMO = /((?:[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}‍️⃣])+)/u;
  function rich(t) {
    var parts = String(t).split(EMO), out = [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      if (i % 2) { var e = parts[i].replace(/[️\u{1F3FB}-\u{1F3FF}]/gu, ""); if (e) out.push({ text: e, font: "Emoji" }); } else out.push(parts[i]);
    }
    return out.length ? out : [""];
  }
  function delta(now, was, lowerIsBetter, isDec) { // «+10» coloured by meaning
    if (was == null || now == null) return null;
    var d = now - was, abs = Math.abs(d), txt = (d > 0.0001 ? "+" : d < -0.0001 ? "−" : "±") + (isDec ? dec(abs) : num(Math.round(abs)));
    var good = lowerIsBetter ? d < 0 : d > 0;
    return { text: txt, color: Math.abs(d) < 0.0001 ? C.hint : good ? C.good : C.bad, bold: true };
  }

  // ---------- layout pieces ----------
  function tableLayout(pad) {
    return { hLineWidth: function (i, n) { return i === 0 || i === n.table.body.length ? 0 : i === 1 ? 0.8 : 0.5; }, vLineWidth: function () { return 0; },
      hLineColor: function (i) { return i === 1 ? "#CFCBDA" : C.line; }, paddingLeft: function (i) { return i ? 6 : 0; }, paddingRight: function (i, n) { return i === n.table.widths.length - 1 ? 0 : 6; },
      paddingTop: function (i) { return i === 0 ? 0 : pad; }, paddingBottom: function (i) { return i === 0 ? 5 : pad; } };
  }
  var plain = { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 8; }, paddingTop: function () { return 4; }, paddingBottom: function () { return 4; } };
  function th(t, right) { return { text: t, style: "th", alignment: right ? "right" : "left" }; }
  function td(t, right, extra) { var o = { text: t, alignment: right ? "right" : "left" }; for (var k in extra || {}) o[k] = extra[k]; return o; }
  function section(title, sub) {
    return { stack: [{ text: title, style: "h2" }, sub ? { text: sub, style: "lead", margin: [0, 3, 0, 0] } : ""], margin: [0, 26, 0, 12] };
  }
  function sectionFirst(title, sub) { var x = section(title, sub); x.margin = [0, 0, 0, 12]; return x; }
  function pageTitle(kicker, title, sub) {
    return { stack: [{ text: kicker, style: "kicker" }, { text: title, style: "h1", margin: [0, 6, 0, 0] }, sub ? { text: sub, style: "lead", margin: [0, 6, 0, 0] } : ""], margin: [0, 0, 0, 20] };
  }
  function tiles(items) { // KPI cards: label, number, note
    var gap = 10, w = (W - gap * (items.length - 1)) / items.length;
    return { columns: items.map(function (k) {
      return { width: w, table: { widths: ["*"], body: [[{ stack: [{ text: k[0], style: "kpiLabel" }, { text: k[1], style: "kpi" }, { text: k[2] || " ", style: "kpiNote" }], margin: [12, 11, 10, 11] }]] },
        layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, fillColor: function () { return C.soft; } } };
    }), columnGap: gap };
  }
  function hbar(value, max, width, color) {
    var w = max ? Math.max(value ? 2 : 0, (value / max) * width) : 0;
    return { canvas: [{ type: "rect", x: 0, y: 0, w: width, h: 8, r: 4, color: C.soft }].concat(w ? [{ type: "rect", x: 0, y: 0, w: w, h: 8, r: 4, color: color }] : []), margin: [0, 3.5, 0, 0] };
  }
  function stack5(dist, width) { // one bar split 5★…1★
    var tot = dist[1] + dist[2] + dist[3] + dist[4] + dist[5], x = 0, rects = [];
    if (!tot) return { text: "—", color: C.hint };
    [5, 4, 3, 2, 1].forEach(function (s) { var w = (dist[s] / tot) * width; if (w > 0) rects.push({ type: "rect", x: x, y: 0, w: w, h: 9, color: C["s" + s] }); x += w; });
    return { canvas: rects, margin: [0, 3, 0, 0] };
  }
  function bullets(items) {
    return { table: { widths: [14, "*"], body: items.map(function (t) { return [{ canvas: [{ type: "ellipse", x: 3, y: 6.5, r1: 2.6, r2: 2.6, color: C.acc }] }, { text: t, style: "body" }]; }) },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 0; }, paddingTop: function () { return 3; }, paddingBottom: function () { return 6; } } };
  }
  function statusChip(c) {
    if (c.r) return { text: "вирішено", color: C.good };
    if (c.tk) return { text: "в роботі", color: C.warn };
    return { text: "чекає", color: C.bad };
  }

  function buildReport(D) {
    var mi = Number(D.month.slice(5, 7)) - 1, year = D.month.slice(0, 4), monthName = MON[mi] + " " + year;
    var prevMon = MON[(mi + 11) % 12];
    var LOC = {}; D.locs.forEach(function (l) { LOC[l.id] = l.name; });
    var lname = function (id) { return id ? LOC[id] || "Точка №" + id : "Точку не визначено"; };
    var short = function (id) { return lname(id).replace(/^Львів, /, ""); };
    var tiny = function (id) { return short(id).replace(/ \(.*\)$/, "").replace(/^Івано-/, "").replace(/, бульвар Шевченка$/, "").replace("Чернівці, Небесної Сотні", "Чернівці").replace("Бельведерська 28", "Бельведерська"); };
    var cs = D.c || [], app = D.app || [], g = D.g || [], gl = D.glovo || [], bolt = D.bolt || [];
    var prev = D.prev || { c: [], app: [] };
    var mk = D.month + "-01", pmk = (function () { var y = +year, m = mi; if (m === 0) { y--; m = 12; } return y + "-" + String(m).padStart(2, "0") + "-01"; })();
    var checks = {}, checksPrev = {}; (D.checks || []).forEach(function (k) { if (k.m === mk) checks[k.l] = k.n; else if (k.m === pmk) checksPrev[k.l] = k.n; });
    var GM = {}; (D.gm || []).forEach(function (x) { if (x.m === mk) GM[x.l] = x; });
    var glovoTotal = (D.glovo_n || []).reduce(function (s, x) { return s + x.n; }, 0);
    var hasText = function (r) { return String(r.t || "").trim().length > 0; };
    var open = cs.filter(function (c) { return !c.r; }), solvedN = cs.length - open.length, takenN = open.filter(function (c) { return c.tk; }).length;
    var chOf = count(cs, function (c) { return c.ch; }), chPrev = count(prev.c, function (c) { return c.ch; });
    var others = Object.keys(chOf).filter(function (ch) { return FEEDS.indexOf(ch) < 0; }).sort(function (a, b) { return a.localeCompare(b, "uk"); });

    // complaints per 1000 checks, over the locations that have checks
    function per1000(list, ck) { var n = 0, k = 0; Object.keys(ck).forEach(function (l) { k += ck[l]; n += list.filter(function (c) { return String(c.l) === l; }).length; }); return k ? (n / k) * 1000 : null; }
    var rateNow = per1000(cs, checks), ratePrev = per1000(prev.c, checksPrev);
    var appAvg = avg(app), pN = 0, pS = 0; prev.app.forEach(function (x) { pN += x.n; pS += x.s; });
    var appPrevAvg = pN ? pS / pN : null;

    var topicNow = count(cs, function (c) { return c.tp && c.tp.length ? c.tp : null; }), topicPrev = count(prev.c, function (c) { return c.tp && c.tp.length ? c.tp : null; });
    var noTopic = cs.filter(function (c) { return !c.tp || !c.tp.length; }).length;
    var topics = top(topicNow);

    var ids = D.locs.map(function (l) { return l.id; });
    cs.forEach(function (c) { if (ids.indexOf(c.l) < 0) ids.push(c.l); });
    var L = ids.map(function (id) {
      var mine = cs.filter(function (c) { return c.l === id; }), pm = prev.c.filter(function (c) { return c.l === id; });
      var ap = app.filter(function (r) { return r.l === id; });
      return { id: id, n: mine.length, prev: pm.length, open: mine.filter(function (c) { return !c.r; }).length, ck: checks[id],
        rate: checks[id] ? (mine.length / checks[id]) * 1000 : null, app: avg(ap), gm: GM[id],
        tps: top(count(mine, function (c) { return c.tp && c.tp.length ? c.tp : null; }), 2) };
    }).sort(function (a, b) { return b.n - a.n || (b.rate || 0) - (a.rate || 0) || lname(a.id).localeCompare(lname(b.id), "uk"); });

    // complaints whose text repeats another one at the same point word for word
    var dupMap = {}; cs.forEach(function (c) { var t = clean(c.t).toLowerCase(); if (t.length > 15) (dupMap[c.l + "|" + t.slice(0, 80)] = dupMap[c.l + "|" + t.slice(0, 80)] || []).push(c); });
    var dups = Object.keys(dupMap).map(function (k) { return dupMap[k]; }).filter(function (x) { return x.length > 1; });
    var dupExtra = dups.reduce(function (s, x) { return s + x.length - 1; }, 0);

    var SRC = [
      { name: "Оцінки в додатку", rows: app, total: app.length },
      { name: "Google", rows: g, total: g.length },
      { name: "Glovo", rows: gl, total: glovoTotal, noStars: true },
      { name: "Bolt", rows: bolt, total: bolt.length },
    ].map(function (s) {
      var list = cs.filter(function (c) { return c.ch === s.name; }), dist = [0, 0, 0, 0, 0, 0];
      s.rows.forEach(function (r) { if (r.st) dist[r.st]++; });
      s.text = s.rows.filter(hasText).length; s.comp = list.length; s.ok = list.filter(function (c) { return c.r; }).length;
      s.avg = s.noStars ? null : avg(s.rows); s.dist = dist; s.low = dist[1] + dist[2] + dist[3];
      return s;
    });
    others.forEach(function (ch) { var list = cs.filter(function (c) { return c.ch === ch; }); SRC.push({ name: ch, total: list.length, text: list.length, comp: list.length, ok: list.filter(function (c) { return c.r; }).length, manual: true }); });
    var totalReviews = SRC.reduce(function (s, x) { return s + x.total; }, 0), totalText = SRC.reduce(function (s, x) { return s + x.text; }, 0);

    // ---------- conclusions ----------
    var concl = [], bySrc = top(chOf, 2);
    if (bySrc.length) {
      var glovoOpen = cs.filter(function (c) { return c.ch === "Glovo" && !c.r; }).length;
      concl.push([{ text: "Звідки скарги. ", bold: true }, "Найбільше з джерела «" + bySrc[0][0] + "» (" + bySrc[0][1] + ")" + (bySrc[1] ? " і «" + bySrc[1][0] + "» (" + bySrc[1][1] + ")" : "") + "." +
        (chOf.Glovo ? (glovoOpen === chOf.Glovo ? " Жодна з " + chOf.Glovo + " скарг з Glovo ще не має рішення." : " З Glovo без рішення " + glovoOpen + " з " + chOf.Glovo + ".") : "")]);
    }
    if (topics.length) {
      var t3 = topics.slice(0, 3), t3n = cs.filter(function (c) { return (c.tp || []).some(function (t) { return t3.some(function (x) { return x[0] === t; }); }); }).length;
      concl.push([{ text: "На що скаржаться. ", bold: true }, t3.map(function (x) { return "«" + x[0] + "» (" + x[1] + ")"; }).join(", ") + ". Хоча б одна з цих тем є в " + pct(t3n, cs.length) + " скарг."]);
    }
    var worst = L.filter(function (x) { return x.n; }).slice(0, 3);
    if (worst.length) {
      var hi = L.filter(function (x) { return x.rate != null && x.ck >= 500; }).sort(function (a, b) { return b.rate - a.rate; })[0];
      concl.push([{ text: "Де найбільше. ", bold: true }, worst.map(function (x) { return short(x.id) + " (" + x.n + ")"; }).join(", ") + "." +
        (hi ? " Якщо рахувати на 1000 чеків, найгірше " + short(hi.id) + ": " + dec(hi.rate, 1) + " при середньому " + dec(rateNow, 1) + "." : "")]);
    }
    concl.push([{ text: "Рішення. ", bold: true }, "Вирішено " + solvedN + " з " + cs.length + " (" + pct(solvedN, cs.length) + "). Чекають " + open.length + ": " + takenN + " узяли в роботу, " + (open.length - takenN) + " ще ніхто не взяв."]);
    var gDown = L.filter(function (x) { return x.gm && x.gm.a != null && x.gm.b != null && x.gm.b < x.gm.a; }), gUp = L.filter(function (x) { return x.gm && x.gm.a != null && x.gm.b != null && x.gm.b > x.gm.a; });
    if (gDown.length || gUp.length) concl.push([{ text: "Рейтинг Google. ", bold: true }, (gDown.length ? "Знизився на " + gDown.length + " " + plural(gDown.length, "точці", "точках", "точках") + ": " + gDown.map(function (x) { return short(x.id) + " " + dec(x.gm.a, 1) + " → " + dec(x.gm.b, 1); }).join(", ") + ". " : "") +
      (gUp.length ? "Виріс на " + gUp.length + ": " + gUp.map(function (x) { return short(x.id) + " " + dec(x.gm.a, 1) + " → " + dec(x.gm.b, 1); }).join(", ") + "." : "")]);
    if (dupExtra) concl.push([{ text: "Схожі на дублі. ", bold: true }, dupExtra + " " + plural(dupExtra, "скарга дослівно повторює", "скарги дослівно повторюють", "скарг дослівно повторюють") + " іншу на тій самій точці (" + dups.map(function (x) { return short(x[0].l) + ", " + x.length + " однакових"; }).join("; ") + "). Варто перевірити, чи це не одне замовлення."]);

    var content = [];
    var madeTxt = new Intl.DateTimeFormat("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(D.made || Date.now())).replace(",", " о");

    // ================= 1. Головне =================
    content.push({ columns: [{ text: "КЕБАБЦЯ · ВІДГУКИ", style: "brand" }, { text: "Сформовано " + madeTxt, style: "meta", alignment: "right" }], margin: [0, 0, 0, 26] });
    content.push(pageTitle("ЗВІТ ЗА МІСЯЦЬ", "Відгуки за " + monthName,
      D.locs.length + " " + plural(D.locs.length, "точка", "точки", "точок") + " · " + num(totalReviews) + " відгуків і оцінок з усіх джерел, з них " + num(totalText) + " з текстом · " + sk(cs.length)));
    var dC = delta(cs.length, prev.c.length ? prev.c.length : null, true), dR = delta(rateNow, ratePrev, true, true), dA = delta(appAvg, appPrevAvg, false, true);
    var vs = function (d, was) { return d ? [d, { text: "  у " + MON_LOC[(mi + 11) % 12] + " " + was, color: C.hint }] : ""; };
    content.push(tiles([
      ["СКАРГ", num(cs.length), vs(dC, prev.c.length)],
      ["НА 1000 ЧЕКІВ", dec(rateNow, 1), vs(dR, dec(ratePrev, 1)) || "скарг на 1000 чеків"],
      ["ВИРІШЕНО", pct(solvedN, cs.length), solvedN + " з " + cs.length + " скарг"],
      ["ОЦІНКА В ДОДАТКУ", dec(appAvg), vs(dA, dec(appPrevAvg)) || num(app.length) + " оцінок"],
    ]));
    content.push(section("Головні висновки"));
    content.push(bullets(concl));

    // what to do next, straight from the numbers
    var todo = [], untaken = L.map(function (x) { return [x.id, cs.filter(function (c) { return c.l === x.id && !c.r && !c.tk; }).length]; }).filter(function (x) { return x[1]; }).sort(function (a, b) { return b[1] - a[1]; });
    if (untaken.length) todo.push("Взяти в роботу " + sk(open.length - takenN) + ", які ще ніхто не взяв. Найбільше: " + untaken.slice(0, 3).map(function (x) { return short(x[0]) + " (" + x[1] + ")"; }).join(", ") + ".");
    var deliv = cs.filter(function (c) { return c.ch === "Glovo" || c.ch === "Bolt"; }), delivOk = deliv.filter(function (c) { return c.r; }).length;
    if (deliv.length && delivOk / deliv.length < 0.2) todo.push("Домовитися, хто закриває скарги з доставки (Glovo і Bolt): з " + deliv.length + " вирішено " + delivOk + ".");
    if (topics.length) {
      var t1 = topics[0], wh1 = top(count(cs.filter(function (c) { return (c.tp || []).indexOf(t1[0]) >= 0; }), function (c) { return c.l; }), 2);
      todo.push("Розібратися з темою «" + t1[0] + "»: " + t1[1] + " " + plural(t1[1], "скарга", "скарги", "скарг") + (topicPrev[t1[0]] != null ? " (у " + MON_LOC[(mi + 11) % 12] + " " + topicPrev[t1[0]] + ")" : "") + ", найбільше " + wh1.map(function (w) { return short(+w[0]) + " (" + w[1] + ")"; }).join(" і ") + ".");
    }
    if (todo.length) { content.push(section("Що варто зробити")); content.push(bullets(todo)); }
    // ================= 2. Джерела =================
    content.push({ text: "", pageBreak: "before" });
    content.push(pageTitle("ДЖЕРЕЛА", "Звідки приходять відгуки", "Скарга — це негативний відгук, який пішов адмінам точки на рішення."));
    content.push(sectionFirst("Скарги по джерелах", "Скільки скарг прийшло з кожного джерела, порівняно з " + MON_INS[(mi + 11) % 12] + ", і скільки вже вирішено"));
    var srcRows = top(chOf), maxSrc = srcRows.length ? srcRows[0][1] : 0;
    content.push({ table: { widths: [116, "*", 30, 64, 64], body: [[th("Джерело"), th(""), th("Скарг", 1), th("У " + MON_LOC[(mi + 11) % 12], 1), th("Вирішено", 1)]].concat(srcRows.map(function (x) {
      var ok = cs.filter(function (c) { return c.ch === x[0] && c.r; }).length;
      return [{ text: x[0], style: "body" }, hbar(x[1], maxSrc, 200, C.acc), { text: String(x[1]), style: "bodyB", alignment: "right" },
        { text: chPrev[x[0]] != null ? String(chPrev[x[0]]) : "—", style: "body", color: C.hint, alignment: "right" },
        { text: ok + " (" + pct(ok, x[1]) + ")", style: "body", color: ok ? C.good : C.bad, alignment: "right" }];
    })) }, layout: tableLayout(4.5) });
    if (chPrev["Bolt"] == null && chOf["Bolt"]) content.push({ text: "Bolt підключили в листопаді, тому порівняння з жовтнем для нього немає.", style: "tiny", margin: [0, 6, 0, 0] });

    content.push(section("Усі відгуки, зокрема хороші", "Скільки відгуків дало кожне джерело, яка середня оцінка і скільки з них стали скаргами"));
    var sb = [[th("Джерело"), th("Відгуків", 1), th("З текстом", 1), th("Середня", 1), th("1–3 зірки", 1), th("Розподіл оцінок"), th("Скарг", 1), th("Вирішено", 1)]];
    SRC.forEach(function (s) {
      var flat = s.noStars || s.manual;
      sb.push([{ stack: [{ text: s.name, style: "bodyB" }, s.manual ? { text: "лише скарги, вручну", style: "tiny" } : s.noStars ? { text: "без зірок", style: "tiny" } : ""] },
        td(num(s.total), 1), td(num(s.text), 1), td(flat ? "—" : dec(s.avg), 1, { bold: !flat, color: flat ? C.hint : C.fg }), td(flat ? "—" : pct(s.low, s.total), 1, { color: flat ? C.hint : C.fg2 }),
        flat ? { text: "—", color: C.hint } : stack5(s.dist, 96), td(String(s.comp), 1, { bold: true }), td(s.comp ? pct(s.ok, s.comp) : "—", 1, { color: s.ok ? C.good : C.bad })]);
    });
    sb.push([td("Разом", 0, { bold: true }), td(num(totalReviews), 1, { bold: true }), td(num(totalText), 1, { bold: true }), td(""), td(""), td(""), td(String(cs.length), 1, { bold: true }), td(pct(solvedN, cs.length), 1, { bold: true })]);
    content.push({ table: { headerRows: 1, widths: ["*", 44, 48, 44, 42, 90, 32, 46], body: sb }, layout: tableLayout(5), style: "tbl" });
    content.push({ table: { widths: [70].concat([5, 4, 3, 2, 1].map(function () { return 10; })).concat(["*"]), body: [[{ text: "Розподіл оцінок:", style: "tiny" }].concat([5, 4, 3, 2, 1].map(function (s) { return { canvas: [{ type: "rect", x: 0, y: 2, w: 7, h: 7, r: 1.5, color: C["s" + s] }] }; })).concat([{ text: "5, 4, 3, 2 і 1 зірка, зліва направо. Glovo не передає зірок, тому для нього лише кількість.", style: "tiny" }])] },
      layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 2; }, paddingTop: function () { return 0; }, paddingBottom: function () { return 0; } }, margin: [0, 8, 0, 0] });

    var pos = app.concat(g).concat(bolt).filter(function (r) { return r.st >= 4 && hasText(r); });
    var PRAISE = [["Смачно", /смач|смак|топ|імба|бомба|файно|кайф|супер/i], ["Швидко", /швидк|оперативн/i], ["Персонал і сервіс", /персонал|касир|дівчат|хлопц|обслуг|сервіс|привітн|ввічлив/i],
      ["Великі порції, ситно", /порці|ситн|великий|багато/i], ["Свіже, якісно", /свіж|якіс/i], ["Атмосфера, чисто", /атмосфер|затишн|чисто/i]];
    var praise = PRAISE.map(function (p) { return [p[0], pos.filter(function (r) { return p[1].test(r.t); }).length]; }).sort(function (a, b) { return b[1] - a[1]; });
    content.push({ text: "", pageBreak: "before" });
    content.push(pageTitle("ПОХВАЛИ", "Що хвалять гості", null));
    content.push(sectionFirst("Про що пишуть у хороших відгуках", num(pos.length) + " відгуків на 4–5 зірок з текстом (додаток, Google, Bolt). Скільки з них згадують кожне:"));
    var maxP = praise[0] ? praise[0][1] : 0;
    content.push({ table: { widths: [116, "*", 40, 34], body: praise.map(function (p) { return [{ text: p[0], style: "body" }, hbar(p[1], maxP, 250, C.good), { text: num(p[1]), style: "bodyB", alignment: "right" }, { text: pct(p[1], pos.length), style: "small", alignment: "right" }]; }) }, layout: plain });
    var seen = {}, qs = [];
    pos.filter(function (r) { var n = clean(r.t).length; return n > 80 && n < 240 && r.st === 5; }).sort(function (a, b) { return clean(b.t).length - clean(a.t).length; })
      .forEach(function (r) { if (qs.length < 3 && !seen[r.l]) { seen[r.l] = 1; qs.push(r); } });
    if (qs.length) {
      content.push(section("Як пишуть самі гості"));
      qs.forEach(function (r) {
        content.push({ table: { widths: ["*"], body: [[{ stack: [{ text: rich(clean(r.t)), style: "quote" }, { text: short(r.l) + " · " + day(r.d), style: "tiny", margin: [0, 4, 0, 0] }], margin: [12, 8, 12, 8] }]] },
          layout: { hLineWidth: function () { return 0; }, vLineWidth: function (i) { return i === 0 ? 2.5 : 0; }, vLineColor: function () { return C.good; }, fillColor: function () { return C.soft; } }, margin: [0, 0, 0, 6], unbreakable: true });
      });
    }

    // ================= 3. Теми =================
    content.push({ text: "", pageBreak: "before" });
    content.push(pageTitle("ТЕМИ СКАРГ", "На що скаржаться гості", "Одна скарга може мати кілька тем." + (noTopic ? " Ще " + sk(noTopic) + " без чіткої теми: загальне невдоволення, без конкретної причини." : "")));
    var pTop = top(topicPrev), maxT = Math.max(topics.length ? topics[0][1] : 0, pTop.length ? pTop[0][1] : 0);
    var tb = [[th("Тема"), th(cap(MON[mi])), th("", 1), th(cap(prevMon), 1), th("Де найбільше")]];
    topics.forEach(function (x) {
      var wh = top(count(cs.filter(function (c) { return (c.tp || []).indexOf(x[0]) >= 0; }), function (c) { return c.l; }), 2);
      var was = topicPrev[x[0]] || 0, d = delta(x[1], was, true);
      tb.push([{ text: x[0], style: "bodyB" }, hbar(x[1], maxT, 140, C.acc), td(String(x[1]), 1, { bold: true }),
        td([{ text: String(was), color: C.hint }, { text: "  " }, d], 1),
        { text: wh.map(function (w) { return short(+w[0]) + " (" + w[1] + ")"; }).join(", "), style: "small" }]);
    });
    content.push({ table: { headerRows: 1, widths: [110, 142, 24, 56, "*"], body: tb }, layout: tableLayout(6), style: "tbl" });

    // ================= 4. Точки =================
    content.push({ text: "", pageBreak: "before" });
    content.push(pageTitle("ТОЧКИ", "Рейтинг точок за скаргами", "Зверху точки з найбільшою кількістю скарг. «Зміна» — різниця з " + MON_INS[(mi + 11) % 12] + ". «На 1000 ч.» — скарг на 1000 чеків, щоб чесно порівняти великі й малі точки; червоним — удвічі більше за середнє (" + dec(rateNow, 1) + "). «Google» — рейтинг на початку і в кінці місяця."));
    var pb = [[th("Точка"), th("Скарг", 1), th("Зміна", 1), th("На 1000 ч.", 1), th("Чекають", 1), th("Додаток", 1), th("Google", 1), th("Головна тема")]];
    L.filter(function (x) { return x.n; }).forEach(function (x) {
      var d = delta(x.n, x.prev, true), gmTxt = x.gm && x.gm.a != null ? (x.gm.a === x.gm.b ? dec(x.gm.b, 1) : dec(x.gm.a, 1) + " → " + dec(x.gm.b, 1)) : "—";
      var gmCol = x.gm && x.gm.b < x.gm.a ? C.bad : x.gm && x.gm.b > x.gm.a ? C.good : C.fg2;
      pb.push([{ text: tiny(x.id), style: "body" }, td(String(x.n), 1, { bold: true, color: x.n ? C.fg : C.hint }), td(d ? [d] : "—", 1),
        td(x.rate != null ? dec(x.rate, 1) : "—", 1, { color: x.rate != null && rateNow && x.rate >= 2 * rateNow ? C.bad : C.fg2, bold: x.rate != null && rateNow && x.rate >= 2 * rateNow }),
        td(String(x.open), 1, { color: x.open ? C.bad : C.hint, bold: !!x.open }),
        td(dec(x.app), 1, { color: C.fg2 }), td(gmTxt, 1, { color: gmCol }), { text: x.tps.length ? x.tps[0][0] : "—", style: "small" }]);
    });
    content.push({ table: { headerRows: 1, widths: ["*", 28, 38, 38, 36, 34, 48, 82], body: pb }, layout: tableLayout(2.2), style: "tblS" });
    var clean0 = L.filter(function (x) { return !x.n; });
    if (clean0.length) content.push({ text: [{ text: "Без жодної скарги: ", bold: true }, clean0.map(function (x) { return tiny(x.id); }).join(", ") + "."], style: "body", margin: [0, 10, 0, 0] });

    // ================= 5. Скарги =================
    content.push({ text: "", pageBreak: "before" });
    content.push(pageTitle("СКАРГИ", "Усі скарги місяця", "По точках, у тому ж порядку, що й рейтинг. Тут суть скарги; повний текст, фото і рішення є в апці."));
    L.filter(function (x) { return x.n; }).forEach(function (x) {
      var mine = cs.filter(function (c) { return c.l === x.id; }).sort(function (a, b) { return String(a.d).localeCompare(String(b.d)) || a.id - b.id; });
      var seenT = {}, rows = [];
      mine.forEach(function (c) { var k = clean(c.t).toLowerCase() + "|" + c.ch; if (clean(c.t).length > 15 && seenT[k]) { seenT[k].times++; return; } c.times = 1; if (clean(c.t).length > 15) seenT[k] = c; rows.push(c); });
      var body = rows.map(function (c) {
        var s = statusChip(c), txt = rich(cut(c.t, 170));
        if (c.times > 1) txt = [{ text: "×" + c.times + " однакових  ", bold: true, color: C.warn }].concat(txt);
        if (c.r) txt = txt.concat([{ text: "  Результат: " + cut(c.r, 80), color: C.good }]);
        return [{ text: day(c.d), style: "small" }, { text: c.ch.replace("Оцінки в додатку", "Додаток") + (c.st ? ", " + c.st + " з 5" : ""), style: "small" },
          { text: txt, style: "smallFg" }, { text: s.text, style: "small", bold: true, color: s.color, alignment: "right" }];
      });
      content.push({ stack: [{ text: [lname(x.id), { text: "   " + sk(x.n) + (x.open ? ", " + x.open + " без рішення" : ", усі вирішено"), style: "meta" }], style: "h3", margin: [0, 14, 0, 4] },
        { table: { widths: [30, 70, "*", 44], body: body, dontBreakRows: true }, layout: { hLineWidth: function (i, n) { return i === n.table.body.length ? 0 : 0.5; }, vLineWidth: function () { return 0; }, hLineColor: function () { return C.line; },
          paddingLeft: function (i) { return i ? 6 : 0; }, paddingRight: function (i) { return i === 3 ? 0 : 6; }, paddingTop: function () { return 4; }, paddingBottom: function () { return 4; } } }], unbreakable: mine.length <= 4 });
    });

    return {
      pageSize: "A4", pageMargins: [40, 44, 40, 48],
      info: { title: "Відгуки за " + monthName, author: "Кебабця · Відгуки" },
      defaultStyle: { font: "Manrope", fontSize: 9.5, color: C.fg, lineHeight: 1.3 },
      content: content,
      footer: function (cur, total) {
        return { columns: [{ text: "Кебабця · Відгуки за " + monthName, style: "foot" }, { text: cur + " з " + total, style: "foot", alignment: "right" }], margin: [40, 18, 40, 0] };
      },
      styles: {
        brand: { fontSize: 8, bold: true, color: C.acc, characterSpacing: 1.4 },
        meta: { fontSize: 8, color: C.hint, bold: false },
        kicker: { fontSize: 8, bold: true, color: C.acc, characterSpacing: 1.4 },
        h1: { fontSize: 24, bold: true, color: C.fg, lineHeight: 1.1 },
        h2: { fontSize: 13.5, bold: true, color: C.fg },
        h3: { fontSize: 10.5, bold: true, color: C.fg },
        lead: { fontSize: 9.5, color: C.fg2, lineHeight: 1.35 },
        th: { fontSize: 7.5, color: C.hint, bold: true },
        tbl: { fontSize: 9 },
        tblS: { fontSize: 8.5 },
        kpiLabel: { fontSize: 7, color: C.hint, bold: true, characterSpacing: 0.8 },
        kpi: { fontSize: 22, bold: true, color: C.fg, margin: [0, 4, 0, 2], lineHeight: 1.1 },
        kpiNote: { fontSize: 8, color: C.fg2 },
        body: { fontSize: 9.5, color: C.fg, lineHeight: 1.35 },
        bodyB: { fontSize: 9.5, bold: true, color: C.fg },
        small: { fontSize: 8.3, color: C.fg2, lineHeight: 1.3 },
        smallFg: { fontSize: 8.5, color: C.fg, lineHeight: 1.3 },
        quote: { fontSize: 9.5, color: C.fg, lineHeight: 1.4 },
        tiny: { fontSize: 7.5, color: C.hint, lineHeight: 1.3 },
        foot: { fontSize: 7.5, color: C.hint },
      },
    };
  }

  root.buildReport = buildReport;
  if (typeof module !== "undefined") module.exports = { buildReport: buildReport };
})(typeof window !== "undefined" ? window : globalThis);
