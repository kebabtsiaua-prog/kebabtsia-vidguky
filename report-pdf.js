/* Місячний звіт «Відгуки» у PDF: усі відгуки за місяць по кожному джерелу, нічого не губимо.
   buildReport(data) повертає опис документа для pdfmake (той самий файл працює в апці і в Node для зразка).
   data = { month:"2026-11", made:"ISO", locs:[{id,name}], c:[скарги], app:[оцінки], g:[Google], glovo:[з текстом], glovo_n:[{l,n}], bolt:[] } */
(function (root) {
  var C = {
    acc: "#6D3BF5", accSoft: "#EFE9FF", fg: "#16141F", fg2: "#4A4757", hint: "#7F7C8C", line: "#ECEBF1",
    page: "#F3F2F7", card2: "#F7F6FA", good: "#1F9D5C", goodSoft: "#E3F5EB", warn: "#D9822B", warnSoft: "#FDF1E3",
    bad: "#E5484D", badSoft: "#FDECEC",
  };
  var MON = ["січень", "лютий", "березень", "квітень", "травень", "червень", "липень", "серпень", "вересень", "жовтень", "листопад", "грудень"];
  var MON_GEN = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];

  function kyiv(iso) { // "2026-11-03T21:30Z" → {d:"03.11", t:"23:30", day:"2026-11-03"}
    if (!iso) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return { d: iso.slice(8, 10) + "." + iso.slice(5, 7), t: "", day: iso };
    var p = new Intl.DateTimeFormat("uk-UA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
      .formatToParts(new Date(iso)).reduce(function (a, x) { a[x.type] = x.value; return a; }, {});
    return { d: p.day + "." + p.month, t: p.hour + ":" + p.minute, day: p.year + "-" + p.month + "-" + p.day };
  }
  function num(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " "); }
  function dec(x) { return x == null || isNaN(x) ? "—" : x.toFixed(2).replace(".", ","); }
  function pct(a, b) { return b ? Math.round((a / b) * 100) + "%" : "—"; }
  function plural(n, a, b, c) { var m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; }
  function clean(t) { return String(t || "").replace(/\r/g, "").replace(/\u02BC/g, "\u2019").replace(/[ \t]+\n/g, "\n").trim(); }
  // Emoji are part of what guests wrote (some comments are only a thumbs-up), so they are kept: drawn with the Noto Emoji font.
  var EMO = /((?:[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u200d\ufe0f\u20e3])+)/u;
  function rich(t) {
    var parts = clean(t).split(EMO), out = [];
    for (var i = 0; i < parts.length; i++) if (parts[i]) if (i % 2) { var e = parts[i].replace(/[\ufe0f\u{1F3FB}-\u{1F3FF}]/gu, ""); if (e) out.push({ text: e, font: "Emoji" }); } else out.push(parts[i]);
    return out.length ? out : [""];
  }
  function avg(list) { var s = 0, n = 0; list.forEach(function (r) { if (r.st) { s += r.st; n++; } }); return n ? s / n : null; }

  function status(c) {
    if (c.r) return { text: "Вирішено", color: C.good, fill: C.goodSoft };
    if (c.tk) return { text: "В роботі · " + c.tk, color: C.warn, fill: C.warnSoft };
    return { text: "Чекає рішення", color: C.bad, fill: C.badSoft };
  }
  function starColor(st) { return st >= 5 ? C.good : st === 4 ? "#5E9E3A" : st === 3 ? C.warn : C.bad; }
  function chip(text, color, fill) { return { text: " " + text + " ", color: color, background: fill, bold: true, fontSize: 8 }; }
  function stars(st) { return st ? chip(st + " з 5", "#FFFFFF", starColor(st)) : chip("без оцінки", C.hint, C.card2); }

  var layoutRows = { hLineWidth: function (i, n) { return i === 0 || i === n.table.body.length ? 0 : 0.6; }, vLineWidth: function () { return 0; },
    hLineColor: function () { return C.line; }, paddingLeft: function (i) { return i ? 6 : 0; }, paddingRight: function () { return 6; },
    paddingTop: function () { return 5; }, paddingBottom: function () { return 5; } };
  var layoutHead = { hLineWidth: function (i, n) { return i === 1 ? 0.8 : i === 0 || i === n.table.body.length ? 0 : 0.5; }, vLineWidth: function () { return 0; },
    hLineColor: function (i) { return i === 1 ? "#D8D6E0" : C.line; }, paddingLeft: function (i) { return i ? 6 : 0; }, paddingRight: function () { return 6; },
    paddingTop: function () { return 4; }, paddingBottom: function () { return 4; } };
  var layoutNone = { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 0; },
    paddingTop: function () { return 0; }, paddingBottom: function () { return 0; } };

  function h1(text, sub) {
    return [{ text: text, style: "h1", margin: [0, 0, 0, 2] }, sub ? { text: sub, style: "sub", margin: [0, 0, 0, 14] } : null].filter(Boolean);
  }
  function h2(text, count, note) {
    return { margin: [0, 16, 0, 6], stack: [
      { text: [text, count != null ? { text: "  " + num(count), color: C.acc } : ""], style: "h2" },
      note ? { text: note, style: "note", margin: [0, 2, 0, 0] } : null].filter(Boolean) };
  }
  function th(t, right) { return { text: t, style: "th", alignment: right ? "right" : "left" }; }
  function td(t, right, extra) { var o = { text: t, alignment: right ? "right" : "left" }; for (var k in extra || {}) o[k] = extra[k]; return o; }

  function kpis(items) { // row of numbers in one soft card
    return { table: { widths: items.map(function () { return "*"; }), body: [items.map(function (k) {
      return { stack: [{ text: k[0], style: "kpiLabel" }, { text: k[1], style: "kpi" }, k[2] ? { text: k[2], style: "kpiNote" } : ""], margin: [10, 8, 6, 8] };
    })] }, layout: { hLineWidth: function () { return 0; }, vLineWidth: function (i, n) { return i === 0 || i === n.length ? 0 : 0; },
      fillColor: function () { return C.card2; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 0; }, paddingTop: function () { return 0; }, paddingBottom: function () { return 0; } },
      margin: [0, 0, 0, 4] };
  }

  function bars(rows) { // [[label, n, total, color]]
    var W = 190;
    return { table: { widths: [52, W, 70], body: rows.map(function (r) {
      var w = r[2] ? Math.max(1.5, (r[1] / r[2]) * W) : 0;
      return [{ text: r[0], style: "small", color: C.fg2 },
        { canvas: [{ type: "rect", x: 0, y: 2, w: W, h: 7, r: 3.5, color: C.page }, w ? { type: "rect", x: 0, y: 2, w: w, h: 7, r: 3.5, color: r[3] } : { type: "line", x1: 0, y1: 0, x2: 0, y2: 0 }] },
        { text: [{ text: num(r[1]), bold: true }, { text: "  " + pct(r[1], r[2]), color: C.hint }], style: "small", alignment: "right" }];
    }) }, layout: { hLineWidth: function () { return 0; }, vLineWidth: function () { return 0; }, paddingLeft: function () { return 0; }, paddingRight: function () { return 6; }, paddingTop: function () { return 2; }, paddingBottom: function () { return 2; } } };
  }

  function buildReport(D) {
    var mi = Number(D.month.slice(5, 7)) - 1, year = D.month.slice(0, 4), monthName = MON[mi] + " " + year;
    var LOC = {}; D.locs.forEach(function (l) { LOC[l.id] = l.name; });
    var lname = function (id) { return id ? LOC[id] || "Точка №" + id : "Точку не визначено"; };
    var byLocOrder = function (a, b) { return lname(a).localeCompare(lname(b), "uk"); };
    var cs = D.c || [], app = D.app || [], g = D.g || [], gl = D.glovo || [], bolt = D.bolt || [];
    var glovoTotal = (D.glovo_n || []).reduce(function (s, x) { return s + x.n; }, 0);

    // Complaint ↔ review links: app and Google by external id, Glovo/Bolt by complaint id.
    var CX = {}, CID = {}; cs.forEach(function (c) { if (c.x) CX[c.x] = c; CID[c.id] = c; });
    var compOf = { app: function (r) { return CX[r.x]; }, g: function (r) { return CX["google:" + r.id] || (r.gn && CX["google:" + r.gn]); },
      glovo: function (r) { return r.cid && CID[r.cid]; }, bolt: function (r) { return r.cid && CID[r.cid]; } };

    var FEEDS = [
      { key: "app", ch: "Оцінки в додатку", title: "Оцінки в додатку", rows: app, what: ["оцінка", "оцінки", "оцінок"] },
      { key: "g", ch: "Google", title: "Google", rows: g, what: ["відгук", "відгуки", "відгуків"] },
      { key: "glovo", ch: "Glovo", title: "Glovo", rows: gl, what: ["відгук", "відгуки", "відгуків"], total: glovoTotal, noStars: true },
      { key: "bolt", ch: "Bolt", title: "Bolt", rows: bolt, what: ["оцінка", "оцінки", "оцінок"] },
    ];
    var feedCh = FEEDS.map(function (f) { return f.ch; });
    var others = []; cs.forEach(function (c) { if (feedCh.indexOf(c.ch) < 0 && others.indexOf(c.ch) < 0) others.push(c.ch); });
    others.sort(function (a, b) { return a.localeCompare(b, "uk"); });

    function compsOf(ch) { return cs.filter(function (c) { return c.ch === ch; }); }
    function solved(list) { return list.filter(function (c) { return c.r; }).length; }
    function taken(list) { return list.filter(function (c) { return !c.r && c.tk; }).length; }
    function hasText(r) { return String(r.t || "").trim().length > 0; }

    // ---------- Summary numbers ----------
    var srcRows = FEEDS.map(function (f) {
      var list = compsOf(f.ch), total = f.total != null ? f.total : f.rows.length;
      return { name: f.title, total: total, text: f.rows.filter(hasText).length, avg: f.noStars ? null : avg(f.rows), comp: list.length, ok: solved(list), work: taken(list), wait: list.length - solved(list) - taken(list) };
    });
    others.forEach(function (ch) {
      var list = compsOf(ch);
      srcRows.push({ name: ch, total: list.length, text: list.length, avg: avg(list), comp: list.length, ok: solved(list), work: taken(list), wait: list.length - solved(list) - taken(list), manual: true });
    });
    var T = srcRows.reduce(function (a, r) { a.total += r.total; a.text += r.text; a.comp += r.comp; a.ok += r.ok; a.work += r.work; a.wait += r.wait; return a; }, { total: 0, text: 0, comp: 0, ok: 0, work: 0, wait: 0 });

    var made = kyiv(D.made || new Date().toISOString());
    var content = [];
    content.push({ columns: [{ text: "КЕБАБЦЯ · ВІДГУКИ", style: "brand" }, { text: "Сформовано " + made.d + "." + made.day.slice(0, 4) + " о " + made.t, style: "note", alignment: "right" }], margin: [0, 0, 0, 18] });
    content.push(h1("Звіт за " + monthName, D.locs.length + " " + plural(D.locs.length, "точка", "точки", "точок") + " · " + num(T.total) + " відгуків і оцінок з усіх джерел · " + num(T.comp) + " " + plural(T.comp, "скарга", "скарги", "скарг")));
    content.push(kpis([
      ["Відгуків і оцінок", num(T.total), "усі джерела"],
      ["З текстом", num(T.text), pct(T.text, T.total) + " від усіх"],
      ["Скарг", num(T.comp), pct(T.comp, T.text) + " від відгуків з текстом"],
      ["Вирішено скарг", num(T.ok) + " з " + num(T.comp), T.work + " в роботі · " + T.wait + " чекають"],
    ]));

    content.push(h2("По джерелах", null, "Скарга = негативний відгук, який пішов адмінам точки на рішення. Решта відгуків теж є у звіті, у розділі кожного джерела."));
    var sb = [[th("Джерело"), th("Відгуків", 1), th("З текстом", 1), th("Сер. оцінка", 1), th("Скарг", 1), th("Вирішено", 1), th("В роботі", 1), th("Чекають", 1)]];
    srcRows.forEach(function (r) {
      sb.push([td([{ text: r.name, bold: true }, r.manual ? { text: "\nлише скарги, внесені вручну", style: "tiny" } : r.name === "Glovo" ? { text: "\nGlovo не передає зірки", style: "tiny" } : ""]),
        td(num(r.total), 1), td(num(r.text), 1), td(dec(r.avg), 1), td(num(r.comp), 1, { bold: true }), td(String(r.ok), 1, { color: r.ok ? C.good : C.hint }),
        td(String(r.work), 1, { color: r.work ? C.warn : C.hint }), td(String(r.wait), 1, { color: r.wait ? C.bad : C.hint, bold: !!r.wait })]);
    });
    sb.push([td("Разом", 0, { bold: true }), td(num(T.total), 1, { bold: true }), td(num(T.text), 1, { bold: true }), td(""), td(num(T.comp), 1, { bold: true }), td(String(T.ok), 1, { bold: true }), td(String(T.work), 1, { bold: true }), td(String(T.wait), 1, { bold: true })]);
    content.push({ table: { headerRows: 1, widths: ["*", 50, 52, 56, 38, 48, 46, 46], body: sb }, layout: layoutHead, style: "tbl" });

    // ---------- By location ----------
    var locIds = D.locs.map(function (l) { return l.id; });
    [app, g, gl, bolt, cs].forEach(function (list) { list.forEach(function (r) { if (locIds.indexOf(r.l) < 0) locIds.push(r.l); }); });
    locIds = locIds.slice().sort(byLocOrder);
    var cnt = function (list, id) { return list.filter(function (r) { return r.l === id; }).length; };
    var glN = {}; (D.glovo_n || []).forEach(function (x) { glN[x.l] = x.n; });
    var lb = [[th("Точка"), th("Додаток", 1), th("Google", 1), th("Google, сер.", 1), th("Glovo", 1), th("Bolt", 1), th("Скарг", 1), th("Без рішення", 1)]];
    locIds.forEach(function (id) {
      var mine = cs.filter(function (c) { return c.l === id; }), open = mine.filter(function (c) { return !c.r; }).length;
      var gm = g.filter(function (r) { return r.l === id; });
      lb.push([td(lname(id)), td(num(cnt(app, id)), 1), td(num(gm.length), 1), td(dec(avg(gm)), 1, { color: C.fg2 }), td(num(glN[id] || 0), 1), td(num(cnt(bolt, id)), 1),
        td(String(mine.length), 1, { bold: !!mine.length, color: mine.length ? C.fg : C.hint }), td(String(open), 1, { bold: !!open, color: open ? C.bad : C.hint })]);
    });
    content.push({ text: "", pageBreak: "before" });
    content.push(h1("По точках", "Скільки відгуків прийшло на кожну точку і скільки скарг ще без рішення"));
    var layoutTight = {}; for (var k in layoutHead) layoutTight[k] = layoutHead[k];
    layoutTight.paddingTop = layoutTight.paddingBottom = function () { return 3.2; };
    content.push({ table: { headerRows: 1, widths: ["*", 44, 40, 50, 36, 32, 34, 52], body: lb }, layout: layoutTight, style: "tbl" });

    // ---------- Sections ----------
    function compBlock(c, extra) {
      var s = status(c), d = kyiv(c.d), rows = [];
      var meta = [{ text: "#" + c.id + "  ·  " + d.d, style: "metaTop" }, { text: lname(c.l), style: "metaLoc" }];
      if (c.st) meta.push({ text: [stars(c.st)], margin: [0, 3, 0, 0] });
      var body = [{ text: clean(c.t) ? rich(c.t) : "(без тексту)", style: "body" }];
      if (extra) body = body.concat(extra);
      var res = [{ text: [chip(s.text, s.color, s.fill)], margin: [0, 5, 0, 0] }];
      if (c.s) res.push({ text: [{ text: "Рішення: ", bold: true, color: C.fg }].concat(rich(c.s)), style: "small", margin: [0, 4, 0, 0] });
      if (c.r) res.push({ text: [{ text: "Результат: ", bold: true, color: C.fg }].concat(rich(c.r)), style: "small", margin: [0, 2, 0, 0] });
      var who = [];
      if (c.w) who.push("вів: " + c.w);
      if (c.by) who.push("додав: " + c.by);
      if (c.ra) { var rd = kyiv(c.ra); who.push("закрито " + rd.d); }
      if (who.length) res.push({ text: who.join("  ·  "), style: "tiny", margin: [0, 2, 0, 0] });
      rows.push([{ stack: meta }, { stack: body.concat(res) }]);
      return rows[0];
    }
    function compTable(list, extraFn) {
      if (!list.length) return { text: "Скарг немає.", style: "note", margin: [0, 0, 0, 4] };
      return { table: { widths: [104, "*"], body: list.map(function (c) { return compBlock(c, extraFn && extraFn(c)); }), dontBreakRows: true }, layout: layoutRows };
    }
    function restTable(list, fmt) { // grouped by location: other reviews with text
      var groups = {}; list.forEach(function (r) { (groups[r.l] = groups[r.l] || []).push(r); });
      var ids = Object.keys(groups).map(Number).sort(byLocOrder), out = [];
      ids.forEach(function (id) {
        var rs = groups[id];
        out.push({ text: [lname(id), { text: "  " + rs.length, color: C.hint, bold: false }], style: "loc", margin: [0, 8, 0, 2] });
        out.push({ table: { widths: [34, 42, "*"], body: rs.map(fmt), dontBreakRows: true }, layout: layoutRows });
      });
      return out;
    }
    function starsTable(list) { // stars only, no text: counts per location
      var groups = {}; list.forEach(function (r) { var k = r.l; groups[k] = groups[k] || [0, 0, 0, 0, 0, 0]; groups[k][r.st || 0]++; });
      var ids = Object.keys(groups).map(Number).sort(byLocOrder);
      var body = [[th("Точка"), th("5", 1), th("4", 1), th("3", 1), th("2", 1), th("1", 1), th("Разом", 1)]], tot = [0, 0, 0, 0, 0, 0];
      ids.forEach(function (id) {
        var x = groups[id]; var sum = x[1] + x[2] + x[3] + x[4] + x[5];
        body.push([td(lname(id))].concat([5, 4, 3, 2, 1].map(function (s) { tot[s] += x[s]; return td(x[s] ? num(x[s]) : "·", 1, { color: x[s] ? (s <= 2 ? C.bad : s === 3 ? C.warn : C.fg) : C.hint, bold: s <= 3 && x[s] > 0 }); })).concat([td(num(sum), 1, { bold: true })]));
      });
      body.push([td("Разом", 0, { bold: true })].concat([5, 4, 3, 2, 1].map(function (s) { return td(num(tot[s]), 1, { bold: true }); })).concat([td(num(tot[1] + tot[2] + tot[3] + tot[4] + tot[5]), 1, { bold: true })]));
      return { table: { headerRows: 1, widths: ["*", 40, 36, 36, 36, 36, 44], body: body }, layout: layoutHead, style: "tbl" };
    }
    function dist(list) {
      var n = [0, 0, 0, 0, 0, 0]; list.forEach(function (r) { n[r.st || 0]++; });
      var tot = list.length;
      return bars([5, 4, 3, 2, 1].map(function (s) { return [s + " з 5", n[s], tot, starColor(s)]; }));
    }
    function rowFmt(withAuthor) {
      return function (r) {
        var d = kyiv(r.d), txt = rich(r.t);
        if (withAuthor && r.a) txt.push({ text: [" — "].concat(rich(r.a)), color: C.hint });
        if (r.tg && r.tg.length) txt.push({ text: "  [" + r.tg.join(", ") + "]", color: C.hint });
        var cells = [{ text: d.d, style: "small", color: C.fg2 }, { text: [r.st ? stars(r.st) : chip("—", C.hint, C.card2)] }, { stack: [{ text: txt, style: "body" }] }];
        if (r.rp) cells[2].stack.push({ text: "Відповіли в Google " + kyiv(r.rpa || r.d).d, style: "tiny", color: C.good, margin: [0, 1, 0, 0] });
        return cells;
      };
    }

    FEEDS.forEach(function (f) {
      var list = compsOf(f.ch), rows = f.rows, wt = rows.filter(hasText), total = f.total != null ? f.total : rows.length;
      var linked = rows.filter(function (r) { return compOf[f.key](r); }), rest = wt.filter(function (r) { return !compOf[f.key](r); });
      var noText = rows.filter(function (r) { return !hasText(r); });
      content.push({ text: "", pageBreak: "before" });
      var sub = num(total) + " " + plural(total, f.what[0], f.what[1], f.what[2]) + " · " + num(wt.length) + " з текстом" + (f.noStars ? "" : " · середня оцінка " + dec(avg(rows))) + " · " + list.length + " " + plural(list.length, "скарга", "скарги", "скарг");
      content.push(h1(f.title, sub));
      var top = [["Усього", num(total), f.key === "glovo" ? "рядків у звіті Glovo" : ""], ["З текстом", num(wt.length), pct(wt.length, total)],
        ["Скарг", num(list.length), solved(list) + " вирішено"], ["Чекають рішення", num(list.length - solved(list)), taken(list) + " з них в роботі"]];
      content.push(kpis(top));
      if (!f.noStars) { content.push(h2("Оцінки", null)); content.push(dist(rows)); }
      content.push(h2("Скарги", list.length, f.key === "g" ? "Повний текст відгуку і відповідь, яку дали в Google." : null));
      content.push(compTable(list, f.key === "g" ? function (c) {
        var gr = g.filter(function (r) { return "google:" + r.id === c.x; })[0];
        var x = [];
        if (gr && gr.a) x.push({ text: ["Автор: "].concat(rich(gr.a)), style: "tiny", margin: [0, 2, 0, 0] });
        if (gr && gr.rp) x.push({ table: { widths: ["*"], body: [[{ text: [{ text: "Відповідь у Google " + kyiv(gr.rpa || gr.d).d + ": ", bold: true }].concat(rich(gr.rp)), style: "small", margin: [6, 4, 6, 4] }]] },
          layout: { hLineWidth: function () { return 0; }, vLineWidth: function (i) { return i === 0 ? 2 : 0; }, vLineColor: function () { return C.acc; }, fillColor: function () { return C.card2; } }, margin: [0, 4, 0, 0] });
        return x;
      } : null));
      // Reviews linked to complaints are above; the rest of the texts go here, all of them.
      content.push(h2(f.key === "g" ? "Інші відгуки з текстом" : "Інші відгуки з текстом", rest.length,
        rest.length ? "Усі відгуки з текстом, які не стали скаргами (переважно позитивні), по точках." : null));
      if (rest.length) content = content.concat(restTable(rest.sort(function (a, b) { return String(a.d).localeCompare(String(b.d)); }), rowFmt(f.key === "g")));
      else content.push({ text: "Немає.", style: "note" });
      if (!f.noStars && noText.length) {
        content.push(h2("Лише оцінка, без тексту", noText.length, "Кількість оцінок без коментаря по точках і зірках."));
        content.push(starsTable(noText));
      } else if (f.noStars && total > wt.length) {
        content.push(h2("Без тексту", total - wt.length, "Glovo передає такі рядки без зірок і без тексту, тому тут лише кількість по точках (див. сторінку «По точках»)."));
      }
          });

    others.forEach(function (ch) {
      var list = compsOf(ch);
      content.push({ text: "", pageBreak: "before" });
      content.push(h1(ch, list.length + " " + plural(list.length, "скарга", "скарги", "скарг") + " · " + solved(list) + " вирішено · вносять вручну в апці"));
      content.push(compTable(list));
    });

    return {
      pageSize: "A4", pageMargins: [36, 40, 36, 44],
      info: { title: "Відгуки за " + monthName, author: "Кебабця · Відгуки" },
      defaultStyle: { font: "Manrope", fontSize: 9, color: C.fg, lineHeight: 1.2 },
      content: content,
      footer: function (cur, total) {
        return { columns: [{ text: "Кебабця · Відгуки за " + monthName, style: "foot" }, { text: cur + " / " + total, style: "foot", alignment: "right" }], margin: [36, 14, 36, 0] };
      },
      styles: {
        brand: { fontSize: 8, bold: true, color: C.acc, characterSpacing: 1.2 },
        h1: { fontSize: 22, bold: true, color: C.fg },
        sub: { fontSize: 9.5, color: C.hint },
        h2: { fontSize: 12.5, bold: true, color: C.fg },
        note: { fontSize: 8.5, color: C.hint },
        th: { fontSize: 7.5, color: C.hint, bold: true },
        tbl: { fontSize: 8.8 },
        kpiLabel: { fontSize: 7.5, color: C.hint, bold: true },
        kpi: { fontSize: 19, bold: true, color: C.fg, margin: [0, 2, 0, 0] },
        kpiNote: { fontSize: 7.5, color: C.fg2, margin: [0, 1, 0, 0] },
        metaTop: { fontSize: 8, color: C.hint, bold: true },
        metaLoc: { fontSize: 8.8, bold: true, margin: [0, 2, 0, 0] },
        body: { fontSize: 9, color: C.fg },
        small: { fontSize: 8.3, color: C.fg2 },
        tiny: { fontSize: 7.5, color: C.hint },
        loc: { fontSize: 9.5, bold: true, color: C.fg },
        foot: { fontSize: 7.5, color: C.hint },
      },
    };
  }

  root.buildReport = buildReport;
  if (typeof module !== "undefined") module.exports = { buildReport: buildReport };
})(typeof window !== "undefined" ? window : globalThis);
