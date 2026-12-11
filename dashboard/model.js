/* Model page: evaluation of the Stage 1 lap-time model (ml/lap_time_model.py). Vanilla JS, SVG by hand. */
(() => {
  "use strict";
  const DATA = "../data/processed/";
  const NS = "http://www.w3.org/2000/svg";
  const $ = (id) => document.getElementById(id);
  const fmt = (v, d = 2) => (v == null || Number.isNaN(v) ? "—" : v.toFixed(d).replace(".", ","));
  const fmtLap = (s) => {
    if (s == null) return "—";
    const m = Math.floor(s / 60), r = s - m * 60;
    return `${m}:${r.toFixed(3).padStart(6, "0")}`.replace(".", ",");
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const getJSON = (u) => fetch(u).then((r) => { if (!r.ok) throw new Error(`${u} (${r.status})`); return r.json(); });

  const S = { rep: null, races: [], race: null, preds: null, drv: null };

  // ---------------------------------------------------------------- svg helpers
  function el(tag, attrs, parent) {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function text(parent, x, y, s, cls, anchor = "start", extra = {}) {
    const t = el("text", { x, y, class: cls, "text-anchor": anchor, ...extra }, parent);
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

  // ---------------------------------------------------------------- KPIs
  function drawKpis() {
    const o = S.rep.overall, best = Math.min(o.last_lap, o.pace);
    const gain = (1 - o.model / best) * 100;
    $("kpis").innerHTML = `
      <div class="kpi hero"><dt>Error rata-rata</dt><dd>${fmt(o.model)} s<small>prediksi lap berikutnya</small></dd></div>
      <div class="kpi"><dt>Baseline terbaik</dt><dd>${fmt(best)} s<small>${o.pace <= o.last_lap ? "sama dengan pace saat ini" : "sama dengan lap terakhir"}</small></dd></div>
      <div class="kpi"><dt>${gain >= 0 ? "Lebih baik dari baseline" : "Lebih buruk dari baseline"}</dt><dd>${fmt(Math.abs(gain), 1)}%<small>${fmt(S.rep.within_0_5s * 100, 0)}% prediksi meleset ≤ 0,5 s</small></dd></div>`;
    $("kpi-note").textContent = `${S.rep.races} race, ${S.rep.rows.toLocaleString("id-ID")} lap`;
    $("method").textContent = `${S.rep.model}. Target: ${S.rep.target}. Validasi: ${S.rep.validation}. Hanya lap hijau yang bersih (tanpa SC, pit, lap 1) yang dinilai.`;
  }

  // ---------------------------------------------------------------- per race dot plot
  function drawPerRace() {
    const svg = $("per-race"), { w, h } = size(svg);
    const rows = S.rep.per_race, L = 132, R = 40, T = 18, B = 6;
    const rowH = (h - T - B) / rows.length;
    const xmax = Math.max(...rows.map((r) => Math.max(r.model, r.last_lap))) * 1.08;
    const x = (v) => L + (v / xmax) * (w - L - R);
    const g = el("g", { class: "grid" }, svg), ax = el("g", { class: "ax" }, svg);
    for (const t of niceTicks(0, xmax, 4)) {
      el("line", { x1: x(t), x2: x(t), y1: T - 4, y2: h - B }, g);
      text(ax, x(t), T - 7, `${fmt(t, t % 1 ? 1 : 0)} s`, "", "middle");
    }
    rows.forEach((r, k) => {
      const cy = T + rowH * (k + 0.5), sel = S.race && r.slug === S.race.slug;
      if (sel) el("rect", { x: 0, y: cy - rowH / 2, width: w, height: rowH, class: "row-hl" }, svg);
      text(svg, L - 8, cy + 4, `R${String(r.round).padStart(2, "0")} ${r.name.replace(" Grand Prix", "")}`, "name", "end");
      el("line", { x1: x(r.model), x2: x(r.last_lap), y1: cy, y2: cy, stroke: "var(--color-rule-2)", "stroke-width": 2 }, svg);
      const r0 = Math.min(5, rowH / 2 - 1);
      el("circle", { cx: x(r.last_lap), cy, r: r0, fill: "var(--series-base)", stroke: "var(--color-paper)", "stroke-width": 2 }, svg);
      el("circle", { cx: x(r.model), cy, r: r0, fill: "var(--series-model)", stroke: "var(--color-paper)", "stroke-width": 2 }, svg);
      if (sel) text(svg, x(Math.max(r.model, r.last_lap)) + 8, cy + 4, `${fmt(r.model)} s`, "val");
      const hit = el("rect", { x: 0, y: cy - rowH / 2, width: w, height: rowH, class: "hit" }, svg);
      hover(hit, `<b>${esc(r.name)}</b><br>Model ${fmt(r.model)} s · lap terakhir ${fmt(r.last_lap)} s · pace ${fmt(r.pace)} s<br>${r.n} lap dinilai · klik untuk melihat race ini`);
      hit.style.cursor = "pointer";
      hit.addEventListener("click", () => selectRace(r.slug));
    });
  }

  // ---------------------------------------------------------------- importance bars
  function drawImportance() {
    const svg = $("importance"), { w, h } = size(svg);
    const rows = S.rep.importance, L = 136, R = 44, T = 6;
    const rowH = Math.min(26, (h - T) / rows.length), bar = Math.max(6, rowH - 10);
    const xmax = rows[0].value;
    rows.forEach((r, k) => {
      const y = T + k * rowH, bw = Math.max(2, (r.value / xmax) * (w - L - R));
      text(svg, L - 8, y + rowH / 2 + 4, r.label, "name", "end");
      el("path", { d: `M${L},${y + (rowH - bar) / 2} h${bw - 4} a4,4 0 0 1 4,4 v${bar - 8} a4,4 0 0 1 -4,4 h${-(bw - 4)} z`,
        fill: k < 3 ? "var(--series-model)" : "var(--series-base)" }, svg);
      text(svg, L + bw + 6, y + rowH / 2 + 4, `${fmt(r.value * 100, 0)}%`, "val");
      hover(el("rect", { x: 0, y, width: w, height: rowH, class: "hit" }, svg), `<b>${esc(r.label)}</b><br>${fmt(r.value * 100, 1)}% dari total kepentingan fitur`);
    });
  }

  // ---------------------------------------------------------------- error histogram
  function drawHist() {
    const svg = $("hist"), { w, h } = size(svg);
    const { edges, counts } = S.rep.error_hist, L = 34, R = 8, T = 10, B = 22;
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

  // ---------------------------------------------------------------- per compound table
  function drawComp() {
    const name = { SOFT: "Soft", MEDIUM: "Medium", HARD: "Hard", INTERMEDIATE: "Intermediate", WET: "Wet" };
    $("per-comp").querySelector("tbody").innerHTML = S.rep.per_compound.map((r) =>
      `<tr><td>${name[r.compound] || esc(r.compound)}</td><td class="r">${r.n.toLocaleString("id-ID")}</td>
        <td class="r">${fmt(r.model)}</td><td class="r">${fmt(r.last_lap)}</td><td class="r">${fmt(r.pace)}</td></tr>`).join("");
  }

  // ---------------------------------------------------------------- prediction vs actual for one car
  function drawTrace() {
    const svg = $("trace"), { w, h } = size(svg);
    const rows = (S.preds && S.preds.cars[S.drv]) || [];
    const F = S.preds ? S.preds.fields : [];
    const iLap = F.indexOf("lap"), iP1 = F.indexOf("p1"), iAct = F.indexOf("actual_next"), iNeu = F.indexOf("neutral");
    const pts = rows.map((r) => ({ lap: r[iLap] + 1, pred: r[iP1], act: r[iAct], neutral: r[iNeu] }));
    if (!pts.length) { text(svg, w / 2, h / 2, "Tidak ada lap yang bisa diprediksi untuk pembalap ini", "lab", "middle"); $("trace-note").textContent = ""; return; }
    const scored = pts.filter((p) => p.act != null);
    const vals = pts.map((p) => p.pred).concat(scored.map((p) => p.act)).sort((a, b) => a - b);
    // robust y range: keep the 2nd-98th percentile so one slow lap does not flatten the chart
    const q = (f) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(f * (vals.length - 1))))];
    let lo = q(0.02), hi = q(0.98); const pad = Math.max(0.3, (hi - lo) * 0.12); lo -= pad; hi += pad;
    const L = 64, R = 14, T = 10, B = 24;
    const lapMax = S.preds.total || Math.max(...pts.map((p) => p.lap));
    const x = (l) => L + ((l - 1) / (lapMax - 1)) * (w - L - R);
    const y = (v) => T + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (h - T - B);
    const g = el("g", { class: "grid" }, svg), ax = el("g", { class: "ax" }, svg);
    for (const t of niceTicks(lo, hi, 5)) { el("line", { x1: L, x2: w - R, y1: y(t), y2: y(t) }, g); text(ax, L - 6, y(t) + 4, fmtLap(t).slice(0, -2), "", "end"); }
    for (const t of niceTicks(1, lapMax, 8)) text(ax, x(t), h - 6, `L${t}`, "", "middle");
    // neutralised laps (SC/VSC/red flag) as a band
    pts.filter((p) => p.neutral).forEach((p) => el("rect", { x: x(p.lap - 1.5), y: T, width: Math.max(2, x(p.lap) - x(p.lap - 1)), height: h - T - B, class: "neutral-band" }, svg));
    const line = (arr, key) => {
      let d = "", prev = null;
      for (const p of arr) { d += `${prev && p.lap === prev.lap + 1 ? "L" : "M"}${x(p.lap).toFixed(1)},${y(p[key]).toFixed(1)}`; prev = p; }
      return d;
    };
    el("path", { d: line(scored, "act"), fill: "none", stroke: "var(--series-actual)", "stroke-width": 2, "stroke-linejoin": "round" }, svg);
    el("path", { d: line(pts, "pred"), fill: "none", stroke: "var(--series-model)", "stroke-width": 2, "stroke-dasharray": "5 3", "stroke-linejoin": "round" }, svg);
    for (const p of scored) el("circle", { cx: x(p.lap), cy: y(p.act), r: 2.5, fill: "var(--series-actual)" }, svg);

    // crosshair + tooltip
    const cross = el("line", { y1: T, y2: h - B, stroke: "var(--color-rule-2)", "stroke-width": 1, visibility: "hidden" }, svg);
    const dotA = el("circle", { r: 5, fill: "var(--series-actual)", stroke: "var(--color-paper)", "stroke-width": 2, visibility: "hidden" }, svg);
    const dotP = el("circle", { r: 5, fill: "var(--series-model)", stroke: "var(--color-paper)", "stroke-width": 2, visibility: "hidden" }, svg);
    const hit = el("rect", { x: L, y: T, width: w - L - R, height: h - T - B, class: "hit" }, svg);
    hit.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect(), lap = Math.round(1 + ((e.clientX - r.left - L) / (w - L - R)) * (lapMax - 1));
      const p = pts.reduce((a, b) => (Math.abs(b.lap - lap) < Math.abs(a.lap - lap) ? b : a));
      cross.setAttribute("x1", x(p.lap)); cross.setAttribute("x2", x(p.lap)); cross.setAttribute("visibility", "visible");
      dotP.setAttribute("cx", x(p.lap)); dotP.setAttribute("cy", y(p.pred)); dotP.setAttribute("visibility", "visible");
      if (p.act != null) { dotA.setAttribute("cx", x(p.lap)); dotA.setAttribute("cy", y(p.act)); dotA.setAttribute("visibility", "visible"); }
      else dotA.setAttribute("visibility", "hidden");
      showTip(e, `<b>${esc(S.drv)} lap ${p.lap}</b><br>Prediksi ${fmtLap(p.pred)}<br>Aktual ${p.act != null ? `${fmtLap(p.act)} (selisih ${p.pred - p.act >= 0 ? "+" : ""}${fmt(p.pred - p.act)} s)` : "tidak dinilai (pit, SC, atau lap pertama stint)"}`);
    });
    hit.addEventListener("pointerleave", () => { hideTip(); [cross, dotA, dotP].forEach((n) => n.setAttribute("visibility", "hidden")); });

    const err = scored.map((p) => Math.abs(p.pred - p.act));
    const m = err.length ? err.reduce((a, b) => a + b, 0) / err.length : null;
    $("trace-note").textContent = `${S.drv}: ${scored.length} lap dinilai, error rata-rata ${fmt(m)} s. Race ini: ${fmt(S.preds.race_mae)} s. Pita kuning = SC/VSC/red flag. Prediksi dibuat dari model yang tidak pernah melihat race ini.`;
  }

  // ---------------------------------------------------------------- selection
  async function selectRace(slug) {
    S.race = S.races.find((r) => r.slug === slug) || S.races[0];
    $("race-pick").value = S.race.slug;
    const url = new URL(location.href); url.searchParams.set("race", S.race.slug); history.replaceState(null, "", url);
    $("to-replay").href = `./?race=${encodeURIComponent(S.race.slug)}`;
    try {
      const [preds, replay] = await Promise.all([
        getJSON(`${DATA}${S.race.slug}/analytics/lap_predictions.json`),
        getJSON(`${DATA}${S.race.slug}/replay.json`).catch(() => null)]);
      S.preds = preds;
      if (replay) S.preds.total = replay.meta.total_laps;
      const order = replay && replay.frames.length ? replay.frames[replay.frames.length - 1].cars.map((c) => c.drv) : [];
      const drivers = Object.keys(preds.cars).sort((a, b) => ((order.indexOf(a) + 1) || 99) - ((order.indexOf(b) + 1) || 99) || a.localeCompare(b));
      $("drv-pick").innerHTML = drivers.map((d) => `<option value="${d}">${d}</option>`).join("");
      if (!drivers.includes(S.drv)) S.drv = drivers[0];
      $("drv-pick").value = S.drv;
    } catch (e) { S.preds = null; }
    drawPerRace(); drawTrace();
  }

  async function init() {
    try {
      S.rep = await getJSON(`${DATA}models/lap_time_model.json`);
    } catch (e) { $("state-error").hidden = false; return; }
    const idx = await getJSON(`${DATA}races.json`).catch(() => null);
    const evaluated = new Set(S.rep.per_race.map((r) => r.slug));
    S.races = (idx ? idx.races : S.rep.per_race).filter((r) => evaluated.has(r.slug));
    $("race-pick").innerHTML = S.races.map((r) => `<option value="${r.slug}">R${String(r.round).padStart(2, "0")} ${esc(r.name)}</option>`).join("");
    $("race-pick").addEventListener("change", (e) => selectRace(e.target.value));
    $("drv-pick").addEventListener("change", (e) => { S.drv = e.target.value; drawTrace(); });
    const params = new URLSearchParams(location.search);
    S.drv = params.get("drv") || null;
    drawKpis(); drawImportance(); drawHist(); drawComp();
    await selectRace(params.get("race") || S.rep.hero.slug);
    let t; addEventListener("resize", () => { clearTimeout(t); t = setTimeout(() => { drawPerRace(); drawImportance(); drawHist(); drawTrace(); }, 120); });
  }
  init();
})();
