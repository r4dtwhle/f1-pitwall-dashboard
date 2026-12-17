/* Model page: evaluation of the Stage 1 lap-time model (ml/lap_time_model.py) and the Stage 2 pit-window
 * model (ml/pit_window_model.py). Vanilla JS, SVG by hand. URL: ?stage=1|2&race=<slug>&drv=<code> */
(() => {
  "use strict";
  const DATA = "../data/processed/";
  const NS = "http://www.w3.org/2000/svg";
  const $ = (id) => document.getElementById(id);
  const fmt = (v, d = 2) => (v == null || Number.isNaN(v) ? "—" : v.toFixed(d).replace(".", ","));
  const pct = (v, d = 0) => (v == null ? "—" : `${fmt(v * 100, d)}%`);
  const fmtLap = (s) => {
    if (s == null) return "—";
    const m = Math.floor(s / 60), r = s - m * 60;
    return `${m}:${r.toFixed(3).padStart(6, "0")}`.replace(".", ",");
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const getJSON = (u) => fetch(u).then((r) => { if (!r.ok) throw new Error(`${u} (${r.status})`); return r.json(); });
  const raceLabel = (r) => `R${String(r.round).padStart(2, "0")} ${r.name.replace(" Grand Prix", "")}`;

  const S = { stage: 1, rep1: null, rep2: null, races: [], race: null, drv: null, lap: null, pit: null, total: null, drivers: [] };

  // ---------------------------------------------------------------- svg helpers
  function el(tag, attrs, parent) {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function text(parent, x, y, s, cls, anchor = "start") {
    const t = el("text", { x, y, class: cls, "text-anchor": anchor }, parent);
    t.textContent = s;
    return t;
  }
  function size(svg) {
    const r = svg.getBoundingClientRect();
    svg.setAttribute("viewBox", `0 0 ${r.width} ${r.height}`);
    svg.replaceChildren();
    return { w: r.width, h: r.height };
  }
  function niceTicks(lo, hi, n = 5) {
    const step0 = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(step0));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
    return out;
  }
  const roundedBar = (x0, y0, w, h, r = 4) => {   // bar anchored on the left, rounded data end on the right
    r = Math.min(r, w / 2, h / 2);
    return `M${x0},${y0} h${w - r} a${r},${r} 0 0 1 ${r},${r} v${h - 2 * r} a${r},${r} 0 0 1 ${-r},${r} h${-(w - r)} z`;
  };

  // tooltip shared by every chart
  const tip = $("tip");
  function showTip(evt, html) {
    tip.innerHTML = html; tip.hidden = false;
    const pad = 14, w = tip.offsetWidth, h = tip.offsetHeight;
    let x = evt.clientX + pad, y = evt.clientY + pad;
    if (x + w > innerWidth - 8) x = evt.clientX - w - pad;
    if (y + h > innerHeight - 8) y = evt.clientY - h - pad;
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  }
  const hideTip = () => { tip.hidden = true; };
  function hover(node, html) {
    node.addEventListener("pointermove", (e) => showTip(e, typeof html === "function" ? html() : html));
    node.addEventListener("pointerleave", hideTip);
  }

  // ---------------------------------------------------------------- shared charts
  // model vs baseline per race, two dots joined by a line; click selects the race
  function dotPlot(svg, rows, { model, base, lo = 0, hi, unit, tipText }) {
    const { w, h } = size(svg);
    const L = 132, R = 44, T = 18, B = 6, rowH = (h - T - B) / rows.length;
    hi = hi ?? Math.max(...rows.map((r) => Math.max(r[model] ?? 0, r[base] ?? 0))) * 1.08;
    const x = (v) => L + ((v - lo) / (hi - lo)) * (w - L - R);
    const g = el("g", { class: "grid" }, svg), ax = el("g", { class: "ax" }, svg);
    for (const t of niceTicks(lo, hi, 4)) {
      el("line", { x1: x(t), x2: x(t), y1: T - 4, y2: h - B }, g);
      text(ax, x(t), T - 7, unit(t), "", "middle");
    }
    rows.forEach((r, k) => {
      const cy = T + rowH * (k + 0.5), sel = S.race && r.slug === S.race.slug;
      if (sel) el("rect", { x: 0, y: cy - rowH / 2, width: w, height: rowH, class: "row-hl" }, svg);
      text(svg, L - 8, cy + 4, raceLabel(r), "name", "end");
      if (r[model] == null) return;
      const r0 = Math.min(5, rowH / 2 - 1);
      if (r[base] != null) {
        el("line", { x1: x(r[model]), x2: x(r[base]), y1: cy, y2: cy, stroke: "var(--color-rule-2)", "stroke-width": 2 }, svg);
        el("circle", { cx: x(r[base]), cy, r: r0, fill: "var(--series-base)", stroke: "var(--color-paper)", "stroke-width": 2 }, svg);
      }
      el("circle", { cx: x(r[model]), cy, r: r0, fill: "var(--series-model)", stroke: "var(--color-paper)", "stroke-width": 2 }, svg);
      if (sel) text(svg, x(Math.max(r[model], r[base] ?? -Infinity)) + 8, cy + 4, unit(r[model], true), "val");
      const hit = el("rect", { x: 0, y: cy - rowH / 2, width: w, height: rowH, class: "hit" }, svg);
      hover(hit, tipText(r));
      hit.style.cursor = "pointer";
      hit.addEventListener("click", () => selectRace(r.slug));
    });
  }

  function importanceBars(svg, rows) {
    const { w, h } = size(svg);
    const L = 150, R = 44, T = 6, rowH = Math.min(24, (h - T) / rows.length), bar = Math.max(6, rowH - 10);
    const xmax = rows[0].value;
    rows.forEach((r, k) => {
      const y = T + k * rowH, bw = Math.max(2, (r.value / xmax) * (w - L - R));
      text(svg, L - 8, y + rowH / 2 + 4, r.label, "name", "end");
      el("path", { d: roundedBar(L, y + (rowH - bar) / 2, bw, bar), fill: k < 3 ? "var(--series-model)" : "var(--series-base)" }, svg);
      text(svg, L + bw + 6, y + rowH / 2 + 4, `${fmt(r.value * 100, 0)}%`, "val");
      hover(el("rect", { x: 0, y, width: w, height: rowH, class: "hit" }, svg), `<b>${esc(r.label)}</b><br>${fmt(r.value * 100, 1)}% dari total kepentingan fitur`);
    });
  }

  // ---------------------------------------------------------------- stage 1: lap time
  function drawStage1() {
    const rep = S.rep1, o = rep.overall, best = Math.min(o.last_lap, o.pace), gain = (1 - o.model / best) * 100;
    $("kpis1").innerHTML = `
      <div class="kpi hero"><dt>Error rata-rata</dt><dd>${fmt(o.model)} s<small>prediksi lap berikutnya</small></dd></div>
      <div class="kpi"><dt>Baseline terbaik</dt><dd>${fmt(best)} s<small>${o.pace <= o.last_lap ? "sama dengan pace saat ini" : "sama dengan lap terakhir"}</small></dd></div>
      <div class="kpi"><dt>${gain >= 0 ? "Lebih baik dari baseline" : "Lebih buruk dari baseline"}</dt><dd>${fmt(Math.abs(gain), 1)}%<small>${fmt(rep.within_0_5s * 100, 0)}% prediksi meleset ≤ 0,5 s</small></dd></div>`;
    $("kpi1-note").textContent = `${rep.races} race, ${rep.rows.toLocaleString("id-ID")} lap`;
    $("method1").textContent = `${rep.model}. Target: ${rep.target}. Validasi: ${rep.validation}. Hanya lap hijau yang bersih (tanpa SC, pit, lap 1) yang dinilai.`;
    dotPlot($("per-race1"), rep.per_race, {
      model: "model", base: "last_lap", unit: (t, val) => `${fmt(t, val ? 2 : t % 1 ? 1 : 0)} s`,
      tipText: (r) => `<b>${esc(r.name)}</b><br>Model ${fmt(r.model)} s · lap terakhir ${fmt(r.last_lap)} s · pace ${fmt(r.pace)} s<br>${r.n} lap dinilai · klik untuk melihat race ini`,
    });
    importanceBars($("importance1"), rep.importance);
    drawHist();
    const name = { SOFT: "Soft", MEDIUM: "Medium", HARD: "Hard", INTERMEDIATE: "Intermediate", WET: "Wet" };
    $("per-comp").querySelector("tbody").innerHTML = rep.per_compound.map((r) =>
      `<tr><td>${name[r.compound] || esc(r.compound)}</td><td class="r">${r.n.toLocaleString("id-ID")}</td>
        <td class="r">${fmt(r.model)}</td><td class="r">${fmt(r.last_lap)}</td><td class="r">${fmt(r.pace)}</td></tr>`).join("");
    drawTrace1();
  }

  function drawHist() {
    const svg = $("hist1"), { w, h } = size(svg);
    const { edges, counts } = S.rep1.error_hist, L = 34, R = 8, T = 10, B = 22;
    const total = counts.reduce((a, b) => a + b, 0), ymax = Math.max(...counts);
    const x = (v) => L + ((v - edges[0]) / (edges[edges.length - 1] - edges[0])) * (w - L - R);
    const y = (v) => h - B - (v / ymax) * (h - T - B);
    const ax = el("g", { class: "ax" }, svg);
    for (const t of [-3, -2, -1, 0, 1, 2, 3]) text(ax, x(t), h - 6, `${t > 0 ? "+" : ""}${t}`, "", "middle");
    counts.forEach((c, k) => {
      const x0 = x(edges[k]) + 1, x1 = x(edges[k + 1]) - 1, top = y(c), bw = x1 - x0;
      const rad = Math.min(4, bw / 2, h - B - top);
      el("path", { d: `M${x0},${h - B} V${top + rad} a${rad},${rad} 0 0 1 ${rad},${-rad} H${x1 - rad} a${rad},${rad} 0 0 1 ${rad},${rad} V${h - B} z`,
        fill: Math.abs(edges[k] + 0.125) <= 0.5 ? "var(--series-model)" : "var(--series-base)" }, svg);
      const lo = edges[k], hi = edges[k + 1];
      hover(el("rect", { x: x0 - 1, y: T, width: bw + 2, height: h - T - B, class: "hit" }, svg),
        `${lo <= -3 ? "≤ " : ""}${fmt(lo)} s sampai ${hi >= 3 ? "≥ " : ""}${fmt(hi)} s<br><b>${c.toLocaleString("id-ID")}</b> lap (${fmt((c / total) * 100, 1)}%)`);
    });
    el("line", { x1: x(0), x2: x(0), y1: T, y2: h - B, class: "zero" }, svg);
    text(svg, x(0.55), T + 10, "±0,5 s", "lab");
  }

  function drawTrace1() {
    const svg = $("trace1"), { w, h } = size(svg);
    $("trace1-title").textContent = `${S.drv || ""} · ${S.race ? raceLabel(S.race) : ""}`;
    const P = S.lap, rows = (P && P.cars[S.drv]) || [];
    const F = P ? P.fields : [];
    const iLap = F.indexOf("lap"), iP1 = F.indexOf("p1"), iAct = F.indexOf("actual_next"), iNeu = F.indexOf("neutral");
    const pts = rows.map((r) => ({ lap: r[iLap] + 1, pred: r[iP1], act: r[iAct], neutral: r[iNeu] }));
    if (!pts.length) { text(svg, w / 2, h / 2, "Tidak ada lap yang bisa diprediksi untuk pembalap ini", "lab", "middle"); $("trace1-note").textContent = ""; return; }
    const scored = pts.filter((p) => p.act != null);
    const vals = pts.map((p) => p.pred).concat(scored.map((p) => p.act)).sort((a, b) => a - b);
    // robust y range: 2nd-98th percentile so one slow lap does not flatten the chart
    const q = (f) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(f * (vals.length - 1))))];
    let lo = q(0.02), hi = q(0.98); const pad = Math.max(0.3, (hi - lo) * 0.12); lo -= pad; hi += pad;
    const L = 58, R = 14, T = 10, B = 24, lapMax = S.total || Math.max(...pts.map((p) => p.lap));
    const x = (l) => L + ((l - 1) / (lapMax - 1)) * (w - L - R);
    const y = (v) => T + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (h - T - B);
    const g = el("g", { class: "grid" }, svg), ax = el("g", { class: "ax" }, svg);
    for (const t of niceTicks(lo, hi, 5)) { el("line", { x1: L, x2: w - R, y1: y(t), y2: y(t) }, g); text(ax, L - 6, y(t) + 4, fmtLap(t).slice(0, -2), "", "end"); }
    for (const t of niceTicks(1, lapMax, 8)) text(ax, x(t), h - 6, `L${t}`, "", "middle");
    pts.filter((p) => p.neutral).forEach((p) => el("rect", { x: x(p.lap - 1.5), y: T, width: Math.max(2, x(p.lap) - x(p.lap - 1)), height: h - T - B, class: "neutral-band" }, svg));
    const line = (arr, key) => {
      let d = "", prev = null;
      for (const p of arr) { d += `${prev && p.lap === prev.lap + 1 ? "L" : "M"}${x(p.lap).toFixed(1)},${y(p[key]).toFixed(1)}`; prev = p; }
      return d;
    };
    el("path", { d: line(scored, "act"), fill: "none", stroke: "var(--series-actual)", "stroke-width": 2, "stroke-linejoin": "round" }, svg);
    el("path", { d: line(pts, "pred"), fill: "none", stroke: "var(--series-model)", "stroke-width": 2, "stroke-dasharray": "5 3", "stroke-linejoin": "round" }, svg);
    for (const p of scored) el("circle", { cx: x(p.lap), cy: y(p.act), r: 2.5, fill: "var(--series-actual)" }, svg);
    crosshair(svg, { L, R, T, B, w, h, lapMax, x, pts, marks: [
      { key: "pred", y, fill: "var(--series-model)" }, { key: "act", y, fill: "var(--series-actual)" }],
      tipFn: (p) => `<b>${esc(S.drv)} lap ${p.lap}</b><br>Prediksi ${fmtLap(p.pred)}<br>Aktual ${p.act != null ? `${fmtLap(p.act)} (selisih ${p.pred - p.act >= 0 ? "+" : ""}${fmt(p.pred - p.act)} s)` : "tidak dinilai (pit, SC, atau lap pertama stint)"}` });
    const err = scored.map((p) => Math.abs(p.pred - p.act));
    const m = err.length ? err.reduce((a, b) => a + b, 0) / err.length : null;
    $("trace1-note").textContent = `${S.drv}: ${scored.length} lap dinilai, error rata-rata ${fmt(m)} s. Race ini: ${fmt(P.race_mae)} s. Pita kuning = SC/VSC/red flag. Prediksi dibuat oleh model yang tidak pernah melihat race ini.`;
  }

  // vertical crosshair that snaps to the nearest lap and shows a tooltip
  function crosshair(svg, { L, R, T, B, w, h, lapMax, x, pts, marks, tipFn }) {
    const cross = el("line", { y1: T, y2: h - B, stroke: "var(--color-rule-2)", "stroke-width": 1, visibility: "hidden" }, svg);
    const dots = marks.map((m) => el("circle", { r: 5, fill: m.fill, stroke: "var(--color-paper)", "stroke-width": 2, visibility: "hidden" }, svg));
    const hit = el("rect", { x: L, y: T, width: w - L - R, height: h - T - B, class: "hit" }, svg);
    hit.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect(), lap = Math.round(1 + ((e.clientX - r.left - L) / (w - L - R)) * (lapMax - 1));
      const p = pts.reduce((a, b) => (Math.abs(b.lap - lap) < Math.abs(a.lap - lap) ? b : a));
      cross.setAttribute("x1", x(p.lap)); cross.setAttribute("x2", x(p.lap)); cross.setAttribute("visibility", "visible");
      marks.forEach((m, k) => {
        const v = p[m.key];
        if (v == null) { dots[k].setAttribute("visibility", "hidden"); return; }
        dots[k].setAttribute("cx", x(p.lap)); dots[k].setAttribute("cy", m.y(v)); dots[k].setAttribute("visibility", "visible");
      });
      showTip(e, tipFn(p));
    });
    hit.addEventListener("pointerleave", () => { hideTip(); cross.setAttribute("visibility", "hidden"); dots.forEach((d) => d.setAttribute("visibility", "hidden")); });
  }

  // ---------------------------------------------------------------- stage 2: pit window
  function drawStage2() {
    const rep = S.rep2, m = rep.overall.model, b = rep.overall.baseline;
    $("kpis2").innerHTML = `
      <div class="kpi hero"><dt>AUC</dt><dd>${fmt(m.auc, 3)}<small>baseline ${fmt(b.auc, 3)}</small></dd></div>
      <div class="kpi"><dt>Pit stop tertangkap</dt><dd>${pct(rep.caught.model)}<small>diberi tanda ≥ 50% sebelumnya · baseline ${pct(rep.caught.baseline)}</small></dd></div>
      <div class="kpi"><dt>Tanda yang tepat</dt><dd>${pct(rep.precision_at_50)}<small>lap bertanda ≥ 50% yang memang diikuti pit</small></dd></div>`;
    $("kpi2-note").textContent = `${rep.races} race, ${rep.caught.stops} pit stop, ${rep.rows.toLocaleString("id-ID")} lap mobil`;
    $("method2").textContent = `${rep.model}. Target: ${rep.target} (${pct(rep.positive_rate, 1)} dari semua lap). Validasi: ${rep.validation}. Baseline: ${rep.baseline}. Average precision ${fmt(m.ap, 3)} vs baseline ${fmt(b.ap, 3)}.`;
    dotPlot($("per-race2"), rep.per_race, {
      model: "model", base: "baseline", hi: 1,
      lo: Math.min(0.5, Math.floor(Math.min(...rep.per_race.map((r) => Math.min(r.model, r.baseline))) * 10 - 0.5) / 10), unit: (t, val) => fmt(t, val ? 3 : 1),
      tipText: (r) => `<b>${esc(r.name)}</b><br>AUC model ${fmt(r.model, 3)} · baseline ${fmt(r.baseline, 3)}<br>${r.stops} pit stop · klik untuk melihat race ini`,
    });
    importanceBars($("importance2"), rep.importance);
    drawCalibration();
    $("thresholds").querySelector("tbody").innerHTML = rep.thresholds.map((t) =>
      `<tr><td>${pct(t.threshold)}</td><td class="r">${t.flagged_laps.toLocaleString("id-ID")}</td><td class="r">${pct(t.precision)}</td><td class="r">${pct(t.stops_caught)}</td></tr>`).join("");
    drawTrace2();
  }

  function drawCalibration() {
    const svg = $("calib"), { w, h } = size(svg);
    const rows = S.rep2.calibration, L = 40, R = 12, T = 10, B = 24, side = Math.min(w - L - R, h - T - B);
    const x = (v) => L + v * side, y = (v) => T + (1 - v) * side;
    const g = el("g", { class: "grid" }, svg), ax = el("g", { class: "ax" }, svg);
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      el("line", { x1: x(0), x2: x(1), y1: y(t), y2: y(t) }, g);
      text(ax, L - 6, y(t) + 4, pct(t), "", "end");
      text(ax, x(t), T + side + 16, pct(t), "", "middle");
    }
    el("line", { x1: x(0), y1: y(0), x2: x(1), y2: y(1), class: "diag" }, svg);
    const nmax = Math.max(...rows.map((r) => r.n));
    let d = "";
    rows.forEach((r, k) => { d += `${k ? "L" : "M"}${x(r.predicted).toFixed(1)},${y(r.observed).toFixed(1)}`; });
    el("path", { d, fill: "none", stroke: "var(--series-model)", "stroke-width": 2 }, svg);
    for (const r of rows) {
      const rad = 4 + 4 * Math.sqrt(r.n / nmax);
      const c = el("circle", { cx: x(r.predicted), cy: y(r.observed), r: rad, fill: "var(--series-model)", stroke: "var(--color-paper)", "stroke-width": 2 }, svg);
      hover(c, `Model bilang ${pct(r.lo)}–${pct(r.hi)} (rata-rata ${pct(r.predicted)})<br>Yang benar-benar pit: <b>${pct(r.observed)}</b><br>${r.n.toLocaleString("id-ID")} lap mobil`);
    }
    const lab = el("g", { class: "ax" }, svg);
    text(lab, x(0.02), y(0.95), "garis putus = kalibrasi sempurna", "lab");
    if (w - L - R > side + 60) {
      text(svg, x(1) + 12, y(0.5) - 6, "sumbu datar: peluang", "lab");
      text(svg, x(1) + 12, y(0.5) + 8, "dari model", "lab");
      text(svg, x(1) + 12, y(0.5) + 26, "sumbu tegak: yang", "lab");
      text(svg, x(1) + 12, y(0.5) + 40, "benar-benar pit", "lab");
    }
  }

  function drawTrace2() {
    const svg = $("trace2"), { w, h } = size(svg);
    $("trace2-title").textContent = `${S.drv || ""} · ${S.race ? raceLabel(S.race) : ""}`;
    const P = S.pit, rows = (P && P.cars[S.drv]) || [];
    if (!rows.length) { text(svg, w / 2, h / 2, "Tidak ada data peluang pit untuk pembalap ini", "lab", "middle"); $("trace2-note").textContent = ""; return; }
    const pts = rows.map((r) => ({ lap: r[0], prob: r[1], base: r[2] }));
    const pits = (P.pits && P.pits[S.drv]) || [];
    const L = 40, R = 14, T = 10, B = 24, lapMax = S.total || Math.max(...pts.map((p) => p.lap)) + 1;
    const x = (l) => L + ((l - 1) / (lapMax - 1)) * (w - L - R);
    const y = (v) => T + (1 - v) * (h - T - B);
    const g = el("g", { class: "grid" }, svg), ax = el("g", { class: "ax" }, svg);
    for (const t of [0, 0.25, 0.5, 0.75, 1]) { el("line", { x1: L, x2: w - R, y1: y(t), y2: y(t) }, g); text(ax, L - 6, y(t) + 4, pct(t), "", "end"); }
    for (const t of niceTicks(1, lapMax, 8)) text(ax, x(t), h - 6, `L${t}`, "", "middle");
    el("line", { x1: L, x2: w - R, y1: y(0.5), y2: y(0.5), class: "threshold" }, svg);
    text(svg, w - R, y(0.5) - 5, "tanda 50%", "lab", "end");
    // the 3 laps before each real stop: where a flag would have been right
    for (const pl of pits) {
      el("rect", { x: x(pl - P.horizon), y: T, width: Math.max(2, x(pl) - x(pl - P.horizon)), height: h - T - B, fill: "var(--color-flag-red)", opacity: 0.1 }, svg);
      el("line", { x1: x(pl), x2: x(pl), y1: T, y2: h - B, class: "pit-mark" }, svg);
      text(svg, x(pl) + 4, T + 10, `Pit L${pl}`, "lab");
    }
    const line = (key) => pts.map((p, k) => `${k && p.lap === pts[k - 1].lap + 1 ? "L" : "M"}${x(p.lap).toFixed(1)},${y(p[key]).toFixed(1)}`).join("");
    el("path", { d: line("base"), fill: "none", stroke: "var(--series-base)", "stroke-width": 2, "stroke-dasharray": "5 3" }, svg);
    el("path", { d: line("prob"), fill: "none", stroke: "var(--series-model)", "stroke-width": 2, "stroke-linejoin": "round" }, svg);
    crosshair(svg, { L, R, T, B, w, h, lapMax, x, pts, marks: [
      { key: "prob", y, fill: "var(--series-model)" }, { key: "base", y, fill: "var(--series-base)" }],
      tipFn: (p) => {
        const next = pits.find((pl) => pl > p.lap);
        return `<b>${esc(S.drv)} akhir lap ${p.lap}</b><br>Model: pit dalam ${P.horizon} lap ${pct(p.prob)}<br>Baseline: ${pct(p.base)}<br>${next ? `Pit sebenarnya di lap ${next} (${next - p.lap} lap lagi)` : "Tidak pit lagi"}`;
      } });
    const caught = pits.filter((pl) => pts.some((p) => p.lap >= pl - P.horizon && p.lap < pl && p.prob >= 0.5)).length;
    $("trace2-note").textContent = `${S.drv}: ${pits.length} pit stop, ${caught} diberi tanda ≥ 50% di ${P.horizon} lap sebelumnya. AUC race ini ${fmt(P.race_auc, 3)}. Pita merah = ${P.horizon} lap sebelum pit, di situ tanda seharusnya muncul.`;
  }

  // ---------------------------------------------------------------- selection and navigation
  function syncUrl() {
    const url = new URL(location.href);
    url.searchParams.set("stage", S.stage);
    if (S.race) url.searchParams.set("race", S.race.slug);
    if (S.drv) url.searchParams.set("drv", S.drv);
    history.replaceState(null, "", url);
    $("to-replay").href = `./?race=${encodeURIComponent(S.race ? S.race.slug : "")}${S.drv ? `#drv=${S.drv}` : ""}`;
  }

  function drawCurrent() {
    if (S.stage === 1 && S.rep1) drawStage1();
    if (S.stage === 2 && S.rep2) drawStage2();
  }

  function setStage(n) {
    if ((n === 1 && !S.rep1) || (n === 2 && !S.rep2)) n = S.rep1 ? 1 : 2;
    S.stage = n;
    for (const k of [1, 2]) {
      $(`stage-${k}`).setAttribute("aria-selected", String(k === n));
      $(`board-${k}`).hidden = k !== n;
    }
    syncUrl(); drawCurrent();
  }

  async function selectRace(slug) {
    S.race = S.races.find((r) => r.slug === slug) || S.races[0];
    $("race-pick").value = S.race.slug;
    const dir = `${DATA}${S.race.slug}/`;
    const [lap, pit, replay] = await Promise.all([
      S.rep1 ? getJSON(`${dir}analytics/lap_predictions.json`).catch(() => null) : null,
      S.rep2 ? getJSON(`${dir}analytics/pit_predictions.json`).catch(() => null) : null,
      getJSON(`${dir}replay.json`).catch(() => null)]);
    S.lap = lap; S.pit = pit; S.total = replay ? replay.meta.total_laps : null;
    const order = replay && replay.frames.length ? replay.frames[replay.frames.length - 1].cars.map((c) => c.drv) : [];
    const all = new Set([...Object.keys((lap && lap.cars) || {}), ...Object.keys((pit && pit.cars) || {})]);
    S.drivers = [...all].sort((a, b) => ((order.indexOf(a) + 1) || 99) - ((order.indexOf(b) + 1) || 99) || a.localeCompare(b));
    $("drv-pick").innerHTML = S.drivers.map((d) => `<option value="${d}">${d}</option>`).join("");
    if (!S.drivers.includes(S.drv)) S.drv = S.drivers[0];
    $("drv-pick").value = S.drv;
    syncUrl(); drawCurrent();
  }

  async function init() {
    [S.rep1, S.rep2] = await Promise.all([
      getJSON(`${DATA}models/lap_time_model.json`).catch(() => null),
      getJSON(`${DATA}models/pit_window_model.json`).catch(() => null)]);
    if (!S.rep1 && !S.rep2) { $("state-error").hidden = false; return; }
    if (!S.rep1) $("stage-1").disabled = true;
    if (!S.rep2) $("stage-2").disabled = true;
    const idx = await getJSON(`${DATA}races.json`).catch(() => null);
    const evaluated = new Set([...(S.rep1 ? S.rep1.per_race : []), ...(S.rep2 ? S.rep2.per_race : [])].map((r) => r.slug));
    S.races = (idx ? idx.races : (S.rep1 || S.rep2).per_race).filter((r) => evaluated.has(r.slug));
    $("race-pick").innerHTML = S.races.map((r) => `<option value="${r.slug}">R${String(r.round).padStart(2, "0")} ${esc(r.name)}</option>`).join("");
    $("race-pick").addEventListener("change", (e) => selectRace(e.target.value));
    $("drv-pick").addEventListener("change", (e) => { S.drv = e.target.value; syncUrl(); if (S.stage === 1) drawTrace1(); else drawTrace2(); });
    $("stage-1").addEventListener("click", () => setStage(1));
    $("stage-2").addEventListener("click", () => setStage(2));
    const params = new URLSearchParams(location.search);
    S.drv = params.get("drv") || null;
    S.stage = params.get("stage") === "2" ? 2 : 1;
    for (const k of [1, 2]) { $(`stage-${k}`).setAttribute("aria-selected", String(k === S.stage)); $(`board-${k}`).hidden = k !== S.stage; }
    if ((S.stage === 1 && !S.rep1) || (S.stage === 2 && !S.rep2)) setStage(S.stage === 1 ? 2 : 1);
    const hero = (S.rep1 && S.rep1.hero && S.rep1.hero.slug) || "2024_mexico_city_r";
    await selectRace(params.get("race") || hero);
    let t; addEventListener("resize", () => { clearTimeout(t); t = setTimeout(drawCurrent, 120); });
  }
  init();
})();
