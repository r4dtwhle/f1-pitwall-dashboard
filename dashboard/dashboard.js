/* Pit-Wall Replay — dashboard engine (Kelompok 12)
 *
 * Reads the precomputed replay (etl/build_frames.py or etl/build_frames_spark.py) and plays it back:
 *   replay.json                 frames every TICK seconds + per-lap table + stints + pit stops + race control
 *   analytics/degradation.json  optional: only the method settings are used (analytics/tyre_degradation.py)
 *   analytics/pit_analysis.json optional: penalties and SC flags per stop (analytics/pit_stops.py)
 *   analytics/lap_predictions.json optional: next-lap prediction per car (ml/lap_time_model.py)
 *   analytics/pit_predictions.json optional: chance each car pits within 3 laps (ml/pit_window_model.py)
 * Everything shown is derived from data up to the current replay time: sector colours, best laps,
 * battles, tyre degradation, pit loss and the pit window never look ahead: anything the analytics
 * files computed over a whole stint or race is recomputed here from the laps completed so far.
 * The pit window is a scenario from the measured pit loss, not a forecast. The replay is historical data played as a simulated stream, not live.
 *
 * Races: data/processed/races.json (run_season.py) lists the season; ?race=<slug> picks one.
 * URL options:  ?race=2024_monaco_r   ?file=<path to replay json>   #drv=NOR&t=1200  (followed driver, tick)
 */
(() => {
  "use strict";

  const params = new URLSearchParams(location.search);
  const DATA_DIR = "../data/processed/";
  const DEFAULT_RACE = "2024_mexico_city_r";
  const TRACE_MAX_GAP = 60;           // seconds; larger gaps (lapped cars) are drawn at the bottom edge
  const BATTLE_GAP = 2.5;             // seconds; interval under which a pair is listed as a battle
  const PIT_LOSS_ASSUMED = 22;        // seconds; used until this race has a measured normal stop
  const PIT_LOSS_SPREAD = 2.5;        // seconds either side while fewer than 3 stops are measured
  const PACE_SPAN = 5;                // seconds shown right of the fastest lap in the distribution
  // per-lap row layout in replay.json "laps"
  const L = { LAP: 0, END: 1, POS: 2, GAP: 3, TIME: 4, CMP: 5, PIN: 6, POUT: 7, S1: 8, S2: 9, S3: 10, SPD: 11, GREEN: 12 };
  const TYRE_NAME = { S: "Soft", M: "Medium", H: "Hard", I: "Inter", W: "Wet", "?": "?" };
  const TYRE_VAR = { S: "--tyre-s", M: "--tyre-m", H: "--tyre-h", I: "--tyre-i", W: "--tyre-w", "?": "--tyre-unknown" };
  const STATUS_TEXT = { GREEN: "Green flag", SC: "Safety car", VSC: "Virtual SC", RED: "Red flag", CHEQUERED: "Chequered" };

  const $ = (id) => document.getElementById(id);
  const SVGNS = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  };
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const fmtGap = (v, d = 1) => (v == null ? "" : (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(d));
  const fmtLap = (s) => {
    if (s == null) return "—";
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(3).padStart(6, "0")}`;
  };
  const fmtClock = (s) => {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
    return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  };
  const fmtNum = (v, d = 1) => (v == null ? "—" : v.toFixed(d).replace(".", ","));
  const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const tyreDot = (c) => `<span class="tyre-dot" style="--tyre: var(${TYRE_VAR[c] || TYRE_VAR["?"]})">${c || "?"}</span>`;
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  // ---------------------------------------------------------------- state
  const S = {
    R: null, frames: [], cur: 0, tick: -1, lapKey: -1, playing: false, speed: 10, last: null,
    sel: null, deg: null, pit: null, colors: {}, bounds: null, tab: "strategy",
    lapIdx: {}, endTicks: {}, gridOrder: [], scRanges: [], lapStartTick: [], rcShown: -1, pitsKey: "",
    sectorEvents: [], lapEvents: [], timing: null, pitStops: [], fitTick: new Map(), legendKey: "",
  };

  // ---------------------------------------------------------------- loading
  const getJson = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`); return r.json(); });

  getJson(DATA_DIR + "races.json").catch(() => null)
    .then((index) => {
      const slug = params.get("race") || (index && index.default) || DEFAULT_RACE;
      S.slug = slug;
      const dir = `${DATA_DIR}${slug}/`, src = params.get("file") || dir + "replay.json";
      fillRaceSelect(index, slug);
      $("loading-src").textContent = src.split("/").slice(-2).join("/");
      const entry = index && index.races.find((r) => r.slug === slug);
      if (entry && !entry.ready && !params.get("file")) {
        throw new Error(`${entry.name} belum diproses (data/processed/${slug}/replay.json belum ada).`);
      }
      return Promise.all([getJson(src), getJson(dir + "analytics/degradation.json").catch(() => null),
        getJson(dir + "analytics/pit_analysis.json").catch(() => null),
        getJson(dir + "analytics/lap_predictions.json").catch(() => null),
        getJson(dir + "analytics/pit_predictions.json").catch(() => null)]);
    })
    .then(([R, deg, pit, pred, pitPred]) => {
      if (!R.frames || !R.frames.length) throw new Error("File replay tidak berisi frame (kosong).");
      S.R = R; S.frames = R.frames; S.deg = deg; S.pit = pit; S.pred = pred; S.pitPred = pitPred;
      if (pitPred) {   // lap -> probability per car, read every frame
        S.pitProb = {};
        for (const [drv, rows] of Object.entries(pitPred.cars)) S.pitProb[drv] = new Map(rows.map((r) => [r[0], r[1]]));
      }
      prepare();
      buildStatic();
      readHash();
      $("state-loading").hidden = true;
      render(S.cur, true);
    })
    .catch((err) => {
      $("state-loading").hidden = true;
      $("state-error").hidden = false;
      $("error-text").textContent = location.protocol === "file:"
        ? "Halaman dibuka langsung sebagai file, jadi browser memblokir pembacaan JSON."
        : `Gagal membaca data: ${err.message}`;
    });

  /** race dropdown from races.json: every round of the season, unprocessed ones disabled */
  function fillRaceSelect(index, slug) {
    const sel = $("race-select");
    if (!index || !index.races || !index.races.length) return;
    sel.innerHTML = index.races.map((r) =>
      `<option value="${r.slug}"${r.slug === slug ? " selected" : ""}${r.ready ? "" : " disabled"}>R${String(r.round).padStart(2, "0")} ${escapeHtml(r.name)}${r.ready ? "" : " (belum diproses)"}</option>`).join("");
    sel.hidden = false;
    sel.addEventListener("change", () => {
      const keep = new URLSearchParams(location.hash.slice(1)).get("drv");
      location.href = `?race=${encodeURIComponent(sel.value)}${keep ? `#drv=${keep}` : ""}`;
    });
  }

  // ---------------------------------------------------------------- derived data
  function prepare() {
    const { R } = S, T = R.meta.tick_seconds;
    for (const [drv, rows] of Object.entries(R.laps || {})) {
      S.lapIdx[drv] = new Map(rows.map((r) => [r[L.LAP], r]));
      S.endTicks[drv] = rows.filter((r) => r[L.END] != null).map((r) => r[L.END]);
      // when each sector and each lap was completed, in ticks, so timing colours never look ahead
      let start = 0;
      for (const r of rows) {
        const end = r[L.END];
        if (start != null) {
          const s1t = r[L.S1] != null ? start + r[L.S1] / T : null;
          const s2t = r[L.S2] == null ? null
            : end != null && r[L.S3] != null ? end - r[L.S3] / T : s1t != null ? s1t + r[L.S2] / T : null;
          if (s1t != null) S.sectorEvents.push({ t: s1t, drv, k: 0, v: r[L.S1], lap: r[L.LAP] });
          if (s2t != null) S.sectorEvents.push({ t: s2t, drv, k: 1, v: r[L.S2], lap: r[L.LAP] });
          if (end != null && r[L.S3] != null) S.sectorEvents.push({ t: end, drv, k: 2, v: r[L.S3], lap: r[L.LAP] });
        }
        if (end != null) S.lapEvents.push({ t: end, drv, v: r[L.TIME], spd: r[L.SPD], lap: r[L.LAP] });
        start = end;
      }
    }
    S.sectorEvents.sort((a, b) => a.t - b.t);
    S.lapEvents.sort((a, b) => a.t - b.t);

    // pit stops: from replay.json, or from the per-lap pit flags of older replay files
    S.pitStops = (R.pit_stops && R.pit_stops.length) ? R.pit_stops
      : Object.entries(R.laps).flatMap(([drv, rows]) => rows.filter((r) => r[L.PIN] && r[L.END] != null)
        .map((r) => ({ drv, lap: r[L.LAP], tick: r[L.END], lane_s: null, stop_s: null })));
    S.pitStops = [...S.pitStops].sort((a, b) => a.tick - b.tick);
    fitTyres();

    const grid = R.meta.grid || {};
    S.gridOrder = [...R.meta.drivers].sort((a, b) => (grid[a] ?? 99) - (grid[b] ?? 99));
    S.sel = S.gridOrder[0];

    // safety car / VSC / red periods as tick ranges, and the first tick of every leader lap
    let open = null;
    S.frames.forEach((f, i) => {
      const neutral = f.track_status === "SC" || f.track_status === "VSC" || f.track_status === "RED";
      if (neutral && !open) open = { a: i, kind: f.track_status };
      if (!neutral && open) { S.scRanges.push({ ...open, b: i - 1 }); open = null; }
      if (S.lapStartTick[f.lap] == null) S.lapStartTick[f.lap] = i;
    });
    if (open) S.scRanges.push({ ...open, b: S.frames.length - 1 });

    const xs = R.track_outline.map((p) => p.x), ys = R.track_outline.map((p) => p.y);
    S.bounds = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
    readColors();
  }

  /** When each stint's tyres are known. A stop is timed as the car leaves the pit lane, but where the
   *  timing line crosses the pit lane the new lap (and stint) starts before the tyres are changed:
   *  until the car is out, keep the old set on it. */
  function fitTyres() {
    const byDrv = {};
    for (const s of S.R.stints) (byDrv[s.drv] ||= []).push(s);
    for (const [drv, list] of Object.entries(byDrv)) {
      list.sort((a, b) => a.stint - b.stint);
      list.forEach((s, k) => {
        if (!k) { S.fitTick.set(s, 0); return; }
        const old = list[k - 1], before = S.lapIdx[drv] && S.lapIdx[drv].get(s.lap_start - 1);
        const from = before && before[L.END] != null ? before[L.END] : 0;
        const stop = S.pitStops.find((p) => p.drv === drv && Math.abs(p.lap - (s.lap_start - 1)) <= 1);
        const fit = Math.max(from, stop ? stop.tick : 0);
        S.fitTick.set(s, fit);
        for (let i = from; i < Math.min(fit, S.frames.length); i++) {
          const c = S.frames[i].cars.find((x) => x.drv === drv);
          if (!c || c.lap < s.lap_start) continue;
          c.compound = old.compound;
          c.tyre_age = old.tyre_age_start == null ? null : old.tyre_age_start + c.lap - old.lap_start;
        }
      });
    }
  }
  const stintsAt = (i) => S.R.stints.filter((s) => S.fitTick.get(s) <= i);

  function readColors() {
    S.colors = {
      track: css("--color-track"), trackEdge: css("--color-track-edge"), paper: css("--color-paper"),
      ink: css("--color-ink"), muted: css("--color-muted"), accent: css("--color-accent"),
      accentInk: css("--color-accent-ink"), font: css("--font-display"), body: css("--font-body"),
    };
  }

  const teamColor = (drv) => (S.R.meta.teams[drv] && S.R.meta.teams[drv].color) || S.colors.muted;

  /** laps completed by `drv` at tick i, plus the fraction of the lap in progress */
  function progress(drv, i) {
    const ends = S.endTicks[drv] || [];
    let lo = 0, hi = ends.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ends[m] <= i) lo = m + 1; else hi = m; }
    const k = lo;
    if (k >= ends.length) return k;
    const prev = k > 0 ? ends[k - 1] : 0;
    return k + Math.max(0, Math.min(1, (i - prev) / Math.max(1, ends[k] - prev)));
  }
  const completed = (drv, i) => Math.floor(progress(drv, i));

  /** sector and lap timing as known at tick i: latest values, personal bests and overall bests */
  function timingAt(i) {
    const sec = {}, pbSec = {}, bestSec = [Infinity, Infinity, Infinity], last = {}, pbLap = {};
    let bestLap = Infinity;
    for (const e of S.sectorEvents) {
      if (e.t > i) break;
      (sec[e.drv] ||= [null, null, null])[e.k] = e;
      const pb = (pbSec[e.drv] ||= [Infinity, Infinity, Infinity]);
      if (e.v < pb[e.k]) pb[e.k] = e.v;
      if (e.v < bestSec[e.k]) bestSec[e.k] = e.v;
    }
    for (const e of S.lapEvents) {
      if (e.t > i) break;
      last[e.drv] = e;
      if (e.v != null) {
        if (e.v < (pbLap[e.drv] ?? Infinity)) pbLap[e.drv] = e.v;
        if (e.v < bestLap) bestLap = e.v;
      }
    }
    return { sec, pbSec, bestSec, last, pbLap, bestLap };
  }
  const timingClass = (v, pb, best) => (v == null ? "" : v === best ? "t-best" : v === pb ? "t-pb" : "");

  /** interval to the car directly ahead at the end of `lap`, from the per-lap table */
  function intervalAt(drv, lap) {
    const me = S.lapIdx[drv] && S.lapIdx[drv].get(lap);
    if (!me || me[L.POS] == null || me[L.GAP] == null || me[L.POS] <= 1) return null;
    for (const [other, idx] of Object.entries(S.lapIdx)) {
      const r = idx.get(lap);
      if (r && r[L.POS] === me[L.POS] - 1 && r[L.GAP] != null) return { ahead: other, v: me[L.GAP] - r[L.GAP] };
    }
    return null;
  }
  /** how fast the interval to the car ahead shrank per lap over the last 3 completed laps (+ = closing) */
  function closingRate(drv, done) {
    if (done < 4) return null;
    const now = intervalAt(drv, done), before = intervalAt(drv, done - 3);
    if (!now || !before || now.ahead !== before.ahead) return null;
    return { rate: (before.v - now.v) / 3, ahead: now.ahead };
  }
  const pitsDone = (drv, i) => S.pitStops.filter((p) => p.drv === drv && p.tick <= i).length;
  const pitInfo = (p) => S.pit && S.pit.stops.find((s) => s.driver === p.drv && s.in_lap === p.lap);

  /** race time lost to a stop, same formula as analytics/pit_stops.py (in-lap + out-lap - 2 x reference
   *  lap), known once the out-lap is done; the reference uses only laps completed by tick i */
  function stopLoss(p, i) {
    const idx = S.lapIdx[p.drv], a = pitInfo(p);
    if (!idx || !a) return null;
    const inn = idx.get(p.lap), out = idx.get(p.lap + 1);
    if (!inn || !out || inn[L.TIME] == null || out[L.TIME] == null || out[L.END] == null || out[L.END] > i) return null;
    const win = S.pit.method.ref_window_laps, near = [];
    for (let lap = p.lap - win; lap <= p.lap + win; lap++) {
      const r = idx.get(lap);
      if (r && r[L.END] != null && r[L.END] <= i && r[L.GREEN] && !r[L.PIN] && !r[L.POUT] && r[L.TIME] != null) near.push(r[L.TIME]);
    }
    return near.length ? inn[L.TIME] + out[L.TIME] - 2 * median(near) : null;
  }

  /** a stop without a penalty that stood clearly longer than the median of the stops so far */
  function isSlow(p, i) {
    const a = pitInfo(p);
    if (p.stop_s == null || (a && a.penalty_served_s)) return false;
    if (p.stop_s > 5) return true;
    const still = S.pitStops.filter((q) => q.tick <= i && q.stop_s != null && !(pitInfo(q) || {}).penalty_served_s).map((q) => q.stop_s);
    return p.stop_s > median(still) + 2;
  }

  /** cost of a normal stop as measured up to tick i; an assumption until the first one is complete */
  function pitLoss(i) {
    let vals;
    if (S.pit) {
      vals = S.pitStops.filter((p) => { const a = pitInfo(p); return p.tick <= i && a && !a.penalty_served_s && !a.under_neutral && !isSlow(p, i); })
        .map((p) => stopLoss(p, i)).filter((v) => v != null);
      const mid = median(vals), mad = vals.length ? median(vals.map((v) => Math.abs(v - mid))) * 1.4826 : 0;
      if (vals.length >= 5 && mad > 0) vals = vals.filter((v) => Math.abs(v - mid) <= 3 * mad);
    } else vals = S.pitStops.filter((p) => p.tick <= i && p.lane_s != null && p.lane_s < 40).map((p) => p.lane_s);
    const n = vals.length;
    if (!n) return { v: PIT_LOSS_ASSUMED, n, range: [PIT_LOSS_ASSUMED - PIT_LOSS_SPREAD, PIT_LOSS_ASSUMED + PIT_LOSS_SPREAD], src: "asumsi awal, belum ada pit stop normal yang terukur" };
    const v = median(vals);
    return { v, n, range: n < 3 ? [v - PIT_LOSS_SPREAD, v + PIT_LOSS_SPREAD] : [Math.min(...vals), Math.max(...vals)],
      src: S.pit ? `median ${n} pit stop normal sejauh ini` : `perkiraan dari waktu pit lane ${n} stop sejauh ini` };
  }

  /** tyre degradation of a stint from the clean laps completed by tick i, same method as
   *  analytics/tyre_degradation.py: drop laps far off the rolling median, correct for fuel, fit a line */
  function degradationAt(stint, i) {
    const M = (S.deg && S.deg.method) || { fuel_s_per_lap: 0.055, outlier_s: 1.5, min_stint_laps: 8 };
    const laps = (S.R.laps[stint.drv] || []).filter((r) => r[L.LAP] > 1 && r[L.LAP] >= stint.lap_start && r[L.LAP] <= stint.lap_end
      && r[L.END] != null && r[L.END] <= i && r[L.GREEN] && !r[L.PIN] && !r[L.POUT] && r[L.TIME] != null);
    const pts = laps.filter((r, k) => r[L.TIME] <= median(laps.slice(Math.max(0, k - 2), k + 3).map((q) => q[L.TIME])) + M.outlier_s)
      .map((r) => [r[L.LAP], r[L.TIME] + M.fuel_s_per_lap * (r[L.LAP] - 1)]);
    const n = pts.length;
    if (n < M.min_stint_laps) return { n, need: M.min_stint_laps, slope: null };
    const mx = pts.reduce((t, q) => t + q[0], 0) / n, my = pts.reduce((t, q) => t + q[1], 0) / n;
    return { n, need: M.min_stint_laps, slope: pts.reduce((t, q) => t + (q[0] - mx) * (q[1] - my), 0) / pts.reduce((t, q) => t + (q[0] - mx) ** 2, 0) };
  }

  // ---------------------------------------------------------------- static parts
  function buildStatic() {
    const { R } = S;
    $("race-name").textContent = R.meta.race;
    document.title = `${R.meta.race}, Pit-Wall Replay`;
    if ($("race-select").hidden) { $("race-name").classList.remove("visually-hidden"); }
    if (R.meta.label) $("replay-label").textContent = R.meta.label;
    $("lap-total").textContent = `/ ${R.meta.total_laps}`;
    $("seek").max = S.frames.length - 1;

    // tower rows, one per driver, moved with transform when the order changes
    const tower = $("tower");
    tower.style.height = `calc(var(--row-h) * ${R.meta.drivers.length})`;
    for (const drv of R.meta.drivers) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "tower-row"; b.dataset.drv = drv; b.setAttribute("role", "listitem");
      b.setAttribute("aria-pressed", "false");
      b.style.setProperty("--team", teamColor(drv));
      b.innerHTML = `<span class="pos"></span><span class="delta"></span><span class="swatch"></span>
        <span class="code">${drv}</span><span class="tyre"></span><span class="pits r"></span>
        <span class="s1 r"></span><span class="s2 r"></span><span class="s3 r"></span>
        <span class="lastlap r"></span><span class="bestlap r"></span><span class="gap r"></span><span class="int r"></span>
        <span class="trend r"></span><span class="spd r"></span><span class="flag"></span>`;
      b.addEventListener("click", () => select(drv));
      tower.appendChild(b);
    }

    // controls
    $("play").addEventListener("click", toggle);
    $("speeds").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-speed]"); if (!b) return;
      S.speed = Number(b.dataset.speed);
      for (const x of $("speeds").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
    });
    $("seek").addEventListener("input", (e) => { render(Number(e.target.value)); writeHash(); });
    $("tab-strategy").addEventListener("click", () => setTab("strategy"));
    $("tab-pace").addEventListener("click", () => setTab("pace"));
    for (const id of ["battle", "pits"]) {
      $(id).addEventListener("click", (e) => { const tr = e.target.closest("tr[data-drv]"); if (tr) select(tr.dataset.drv); });
    }
    document.addEventListener("keydown", onKey);
    setupMapPointer();
    setupTraceHover();
    setTab("strategy");
    const ro = new ResizeObserver(() => { sizeCanvas(); S.lapKey = -1; render(S.cur, true); });
    for (const id of ["map", "strategy", "trace", "window"]) ro.observe($(id).parentElement);
    sizeCanvas();
  }

  // ---------------------------------------------------------------- playback
  function toggle() {
    S.playing = !S.playing; S.last = null;
    $("play").textContent = S.playing ? "Pause" : "Play";
    if (S.playing) {
      if (S.cur >= S.frames.length - 1) render(0, true);
      requestAnimationFrame(loop);
    } else writeHash();
  }
  function loop(ts) {
    if (!S.playing) return;
    if (S.last != null) {
      const f = S.cur + ((ts - S.last) / 1000) * S.speed / S.R.meta.tick_seconds;
      if (f >= S.frames.length - 1) { render(S.frames.length - 1); toggle(); return; }
      render(f);
    }
    S.last = ts;
    requestAnimationFrame(loop);
  }
  function onKey(e) {
    if (!S.R || e.target.closest("input, textarea, select")) return;
    if (e.code === "Space" && !e.target.closest("button")) { e.preventDefault(); toggle(); }
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      const lap = S.frames[Math.floor(S.cur)].lap + (e.key === "ArrowRight" ? 1 : -1);
      const t = S.lapStartTick[Math.max(1, Math.min(S.R.meta.total_laps, lap))];
      if (t != null) { e.preventDefault(); render(t, true); writeHash(); }
    }
  }
  function setTab(tab) {
    S.tab = tab;
    $("tab-strategy").setAttribute("aria-selected", String(tab === "strategy"));
    $("tab-pace").setAttribute("aria-selected", String(tab === "pace"));
    $("strategy").toggleAttribute("hidden", tab !== "strategy");   // SVG elements have no .hidden property
    $("pace").toggleAttribute("hidden", tab !== "pace");
    S.legendKey = "";
    if (tab !== "strategy") {
      $("strat-legend").innerHTML = `<span>Titik = satu lap hijau tanpa pit, garis = median, urut posisi saat ini</span>`;
    }
    if (S.tick >= 0) drawStratPanel();
  }
  function select(drv) {
    if (!S.R.meta.teams[drv]) return;
    S.sel = drv; S.tick = -1; S.lapKey = -1; S.pitsKey = "";
    render(S.cur, true); writeHash();
  }
  function readHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("drv") && S.R.meta.teams[h.get("drv")]) S.sel = h.get("drv");
    const t = Number(h.get("t"));
    if (Number.isFinite(t) && t > 0) S.cur = Math.min(t, S.frames.length - 1);
  }
  function writeHash() {
    history.replaceState(null, "", `#drv=${S.sel}&t=${Math.floor(S.cur)}`);
  }

  // ---------------------------------------------------------------- render
  function render(f, force = false) {
    S.cur = Math.max(0, Math.min(f, S.frames.length - 1));
    const i = Math.floor(S.cur);
    drawMap();
    if (i !== S.tick || force) {
      S.tick = i;
      const F = S.frames[i];
      S.timing = timingAt(i);
      updateTop(F);
      updateTower(F, i);
      updateFocus(F, i);
      updateBattle(F, i);
      updatePits(i);
      updateRaceControl(i);
      drawWindow(F);
      $("seek").value = i;
      const key = F.cars.reduce((n, c) => n + completed(c.drv, i), 0) + (S.sel || "");
      if (key !== S.lapKey || force) { S.lapKey = key; drawSeekStrip(); if (S.tab === "pace") drawPace(); }
      if (S.tab === "strategy") drawStrategy();
      drawTrace();
    }
  }
  function drawStratPanel() { if (S.tab === "strategy") drawStrategy(); else drawPace(); }

  function updateTop(F) {
    const st = $("track-status");
    st.dataset.state = F.track_status || "GREEN";
    st.textContent = STATUS_TEXT[F.track_status] || F.track_status || "—";
    $("lap-now").textContent = F.lap;
    $("race-clock").textContent = fmtClock(F.clock_s);
    const w = F.weather || {};
    const item = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
    $("weather").innerHTML = [
      item("Lintasan", w.track_temp != null ? `${w.track_temp.toFixed(1)}°C` : "—"),
      item("Udara", w.air_temp != null ? `${w.air_temp.toFixed(1)}°C` : "—"),
      item("Lembap", w.humidity != null ? `${Math.round(w.humidity)}%` : "—"),
      item("Angin", w.wind_speed != null ? `${w.wind_speed.toFixed(1)} m/s` : "—"),
      item("Hujan", w.rain ? "Ya" : "Tidak"),
    ].join("");
  }

  // ---------------------------------------------------------------- track map
  const map = $("map"), mctx = map.getContext("2d");
  let mapScreen = [];   // last drawn car positions for hit testing
  function sizeCanvas() {
    const r = map.getBoundingClientRect();
    map.width = Math.max(1, r.width * devicePixelRatio);
    map.height = Math.max(1, r.height * devicePixelRatio);
    if (!S.bounds) return;
    // turn the circuit a quarter when that lets it fill a tall (or wide) panel better
    const b = S.bounds, bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    const fit = (w, h) => Math.min(map.width / w, map.height / h);
    S.rot = fit(bh, bw) > fit(bw, bh) * 1.15;
    S.pb = S.rot ? { x0: b.y0, x1: b.y1, y0: -b.x1, y1: -b.x0 } : b;
  }
  function project(x, y) {
    if (S.rot) [x, y] = [y, -x];
    const d = devicePixelRatio, pad = 28 * d, W = map.width - 2 * pad, H = map.height - 2 * pad, b = S.pb || S.bounds;
    const s = Math.min(W / (b.x1 - b.x0), H / (b.y1 - b.y0));
    const ox = pad + (W - s * (b.x1 - b.x0)) / 2, oy = pad + (H - s * (b.y1 - b.y0)) / 2;
    return [ox + (x - b.x0) * s, map.height - (oy + (y - b.y0) * s)];
  }
  function drawMap() {
    if (!S.R) return;
    const d = devicePixelRatio, c = S.colors, ctx = mctx;
    ctx.clearRect(0, 0, map.width, map.height);
    const pts = S.R.track_outline.map((p) => project(p.x, p.y));
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    for (const [w, col] of [[14, c.trackEdge], [10, c.track]]) {
      ctx.lineWidth = w * d; ctx.strokeStyle = col; ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
    }
    // start / finish line
    const [sx, sy] = pts[0], [nx, ny] = pts[2] || pts[1];
    const ang = Math.atan2(ny - sy, nx - sx) + Math.PI / 2;
    ctx.strokeStyle = c.ink; ctx.lineWidth = 3 * d; ctx.beginPath();
    ctx.moveTo(sx - Math.cos(ang) * 8 * d, sy - Math.sin(ang) * 8 * d);
    ctx.lineTo(sx + Math.cos(ang) * 8 * d, sy + Math.sin(ang) * 8 * d); ctx.stroke();

    const i = Math.floor(S.cur), a = S.cur - i;
    const F = S.frames[i], N = S.frames[Math.min(i + 1, S.frames.length - 1)];
    const next = new Map(N.cars.map((car) => [car.drv, car]));
    mapScreen = [];
    const order = [...F.cars].reverse();                 // leader drawn last (on top)
    const selCar = order.find((car) => car.drv === S.sel);
    if (selCar) { order.splice(order.indexOf(selCar), 1); order.push(selCar); }
    for (const car of order) {
      if (car.x == null) continue;
      const n = next.get(car.drv);
      const x = n && n.x != null ? car.x + (n.x - car.x) * a : car.x;
      const y = n && n.y != null ? car.y + (n.y - car.y) * a : car.y;
      const [px, py] = project(x, y);
      const isSel = car.drv === S.sel;
      ctx.globalAlpha = car.in_pit ? 0.55 : 1;
      ctx.beginPath(); ctx.arc(px, py, (isSel ? 7 : 5) * d, 0, Math.PI * 2);
      ctx.fillStyle = teamColor(car.drv); ctx.fill();
      ctx.lineWidth = 2 * d; ctx.strokeStyle = isSel ? c.accent : c.paper; ctx.stroke();
      ctx.font = `${isSel ? 800 : 500} ${(isSel ? 12 : 9) * d}px ${isSel ? c.font : c.body}`;
      const label = car.in_pit ? `${car.drv} pit` : car.drv;
      const tw = ctx.measureText(label).width, lx = px + 9 * d, ly = py - 7 * d;
      if (isSel) {
        ctx.fillStyle = c.accent; ctx.fillRect(lx - 3 * d, ly - 11 * d, tw + 6 * d, 15 * d);
        ctx.fillStyle = c.accentInk;
      } else ctx.fillStyle = c.muted;
      ctx.fillText(label, lx, ly);
      ctx.globalAlpha = 1;
      mapScreen.push({ drv: car.drv, x: px / d, y: py / d, car });
    }
  }
  function setupMapPointer() {
    const tip = $("map-tip");
    const hit = (e) => {
      const r = map.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      let best = null, bd = 16;
      for (const p of mapScreen) { const dd = Math.hypot(p.x - mx, p.y - my); if (dd < bd) { bd = dd; best = p; } }
      return { best, mx, my };
    };
    map.addEventListener("mousemove", (e) => {
      const { best, mx, my } = hit(e);
      map.style.cursor = best ? "pointer" : "default";
      if (!best) { tip.classList.remove("on"); return; }
      const c = best.car, team = S.R.meta.teams[c.drv];
      tip.textContent = `P${c.pos ?? "–"} ${c.drv} (${team ? team.team : ""}), ${TYRE_NAME[c.compound]} ${c.tyre_age ?? ""} lap${c.in_pit ? ", di pit" : ""}`;
      tip.style.left = `${Math.min(mx + 14, r0(map).width - 220)}px`; tip.style.top = `${my + 10}px`; tip.classList.add("on");
    });
    map.addEventListener("mouseleave", () => tip.classList.remove("on"));
    map.addEventListener("click", (e) => { const { best } = hit(e); if (best) select(best.drv); });
  }
  const r0 = (el) => el.getBoundingClientRect();

  // ---------------------------------------------------------------- timing tower
  function updateTower(F, i) {
    const grid = S.R.meta.grid || {}, T = S.timing;
    $("tower").classList.toggle("is-live", S.playing);
    const rows = new Map([...$("tower").children].map((r) => [r.dataset.drv, r]));
    F.cars.forEach((c, idx) => {
      const row = rows.get(c.drv); if (!row) return;
      const q = (cls) => row.querySelector(cls);
      row.style.transform = `translateY(calc(var(--row-h) * ${idx}))`;
      row.setAttribute("aria-pressed", String(c.drv === S.sel));
      row.classList.toggle("is-out", c.status === "out");
      const ahead = F.cars[idx - 1], out = c.status === "out", done = completed(c.drv, i);

      let gap = "", int = "";
      if (out) gap = "Out";
      else if (c.laps_down) { gap = `+${c.laps_down} lap`; int = ""; }
      else if (idx === 0) { gap = "Leader"; int = ""; }
      else {
        gap = c.gap_leader != null ? fmtGap(c.gap_leader, 3) : "";
        int = ahead && c.gap_leader != null && ahead.gap_leader != null && !ahead.laps_down ? fmtGap(c.gap_leader - ahead.gap_leader, 3) : "";
      }
      const g = grid[c.drv], delta = g != null && c.pos != null ? g - c.pos : null;
      const d = q(".delta");
      d.textContent = delta == null ? "" : delta === 0 ? "=" : (delta > 0 ? "+" : "−") + Math.abs(delta);
      d.dataset.dir = delta > 0 ? "up" : delta < 0 ? "down" : "";

      // sectors: the latest completed value of each sector, dimmed when it belongs to the previous lap
      const sec = T.sec[c.drv] || [null, null, null], pb = T.pbSec[c.drv] || [];
      const newest = Math.max(0, ...sec.filter(Boolean).map((e) => e.lap));
      ["s1", "s2", "s3"].forEach((cls, k) => {
        const e = sec[k], el = q("." + cls);
        if (!e || out) { el.textContent = ""; el.className = cls + " r"; return; }
        el.textContent = e.v.toFixed(3);
        el.className = `${cls} r ${timingClass(e.v, pb[k], T.bestSec[k])}${e.lap < newest ? " t-old" : ""}`;
      });
      const last = T.last[c.drv];
      const ll = q(".lastlap");
      ll.textContent = last && last.v != null ? fmtLap(last.v) : "";
      ll.className = `lastlap r ${last ? timingClass(last.v, T.pbLap[c.drv], T.bestLap) : ""}`;
      const bl = q(".bestlap");
      bl.textContent = T.pbLap[c.drv] != null ? fmtLap(T.pbLap[c.drv]) : "";
      bl.className = `bestlap r ${T.pbLap[c.drv] === T.bestLap ? "t-best" : ""}`;
      q(".gap").textContent = gap;
      q(".int").textContent = int;

      const tr = out || idx === 0 ? null : closingRate(c.drv, done), te = q(".trend");
      if (!tr || Math.abs(tr.rate) < 0.05) { te.textContent = tr ? "0.00" : ""; te.className = "trend r"; }
      else { te.textContent = `${tr.rate > 0 ? "▲" : "▼"}${Math.abs(tr.rate).toFixed(2)}`; te.className = `trend r ${tr.rate > 0 ? "t-up" : "t-down"}`; }
      q(".spd").textContent = last && last.spd != null && !out ? Math.round(last.spd) : "";
      q(".pits").textContent = pitsDone(c.drv, i);
      q(".pos").textContent = c.pos ?? "–";
      q(".tyre").innerHTML = out ? "" : `${c.tyre_age ?? ""}${tyreDot(c.compound)}`;
      const flag = out ? "OUT" : c.in_pit ? "PIT" : c.status === "finished" ? "FIN" : "";
      const fl = q(".flag"); fl.textContent = { OUT: "Out", PIT: "Pit", FIN: "Fin" }[flag] || ""; fl.dataset.flag = flag;
      row.setAttribute("aria-label", `P${c.pos ?? "-"} ${c.drv}, gap ${gap || "-"}, interval ${int || "-"}, ${TYRE_NAME[c.compound]} ${c.tyre_age ?? ""} lap, lap terakhir ${ll.textContent || "-"}${flag ? ", " + flag : ""}`);
    });
  }

  // ---------------------------------------------------------------- focus panel
  function updateFocus(F, i) {
    const drv = S.sel, c = F.cars.find((x) => x.drv === drv);
    if (!c) { $("focus").innerHTML = `<p class="hint">Pilih pembalap di timing tower atau di peta.</p>`; return; }
    const team = S.R.meta.teams[drv] || {}, grid = (S.R.meta.grid || {})[drv];
    const done = completed(drv, i), T = S.timing;
    const idx = F.cars.indexOf(c), ahead = F.cars[idx - 1];

    let trend = "Belum cukup data";
    if (c.pos === 1) trend = "Memimpin, tidak ada mobil di depan";
    else {
      const tr = closingRate(drv, done);
      if (tr) trend = Math.abs(tr.rate) < 0.05 ? `Stabil ke ${tr.ahead}` : `${tr.rate > 0 ? "Mendekat" : "Menjauh"} ${Math.abs(tr.rate).toFixed(2)} s/lap ke ${tr.ahead}`;
      else if (done >= 4 && intervalAt(drv, done)) trend = `Mobil di depan berganti (${intervalAt(drv, done).ahead})`;
    }
    const stint = stintsAt(i).filter((s) => s.drv === drv && s.lap_start <= Math.max(1, c.lap)).pop();
    let degText = "—", degSub = "Belum ada data stint";
    if (stint) {
      const d = degradationAt(stint, i);
      if (d.slope != null) { degText = fmtGap(d.slope, 3) + " s/lap"; degSub = `Dari ${d.n} lap bersih stint ini sejauh ini, dikoreksi bahan bakar`; }
      else degSub = `Baru ${d.n} dari ${d.need} lap bersih yang dibutuhkan`;
    }
    const stops = S.pitStops.filter((p) => p.drv === drv && p.tick <= i).map((p) => {
      const a = pitInfo(p), loss = stopLoss(p, i);
      return `Lap ${p.lap}${loss != null ? `: rugi ${fmtNum(loss)} s` : ""}${a && a.penalty_served_s ? ` (penalti ${a.penalty_served_s} s)` : ""}`;
    });
    let gapText = "Leader";
    if (c.status === "out") gapText = "Out";
    else if (c.laps_down) gapText = `+${c.laps_down} lap`;
    else if (idx > 0 && c.gap_leader != null) gapText = `${fmtGap(c.gap_leader)} s`;
    const intText = ahead && c.gap_leader != null && ahead.gap_leader != null && !ahead.laps_down && !c.laps_down && c.status !== "out"
      ? `${fmtGap(c.gap_leader - ahead.gap_leader)} s` : "—";
    const last = T.last[drv];

    $("focus").style.setProperty("--team", teamColor(drv));
    $("focus").innerHTML = `
      <div class="focus-id"><span class="code">${drv}</span>
        <span class="who">${escapeHtml(team.name || "")}<br>${escapeHtml(team.team || "")} · #${team.number ?? ""}</span></div>
      <dl class="facts">
        <div><dt>Posisi</dt><dd>P${c.pos ?? "–"}<small>Start P${grid ?? "–"}</small></dd></div>
        <div><dt>Gap leader</dt><dd>${gapText}</dd></div>
        <div><dt>Ke depan</dt><dd>${intText}<small>${ahead ? ahead.drv : "&nbsp;"}</small></dd></div>
        <div><dt>Ban</dt><dd>${TYRE_NAME[c.compound]} ${c.tyre_age ?? ""}<small>stint ${stint ? stint.stint : "–"}</small></dd></div>
        <div><dt>Lap akhir</dt><dd>${fmtLap(last && last.v)}</dd></div>
        <div><dt>Terbaik</dt><dd>${fmtLap(T.pbLap[drv])}</dd></div>
        ${predictionRow(drv, done)}
        <div class="wide"><dt>Tren 3 lap</dt><dd>${trend}<small>Deskriptif dari data, bukan prediksi</small></dd></div>
        <div class="wide"><dt>Degradasi ban</dt><dd>${degText}<small>${degSub}</small></dd></div>
        <div class="wide"><dt>Pit stop</dt><dd>${stops.length ? stops.map(escapeHtml).join(" · ") : "Belum pit"}</dd></div>
      </dl>`;
  }

  // button to the model page; opens a new tab so the replay keeps its place
  const modelLink = (href, what) =>
    `<a class="model-link" href="${href}" target="_blank" rel="noopener" title="Buka halaman evaluasi model ${what} di tab baru: akurasi, pembanding baseline dan cara kerjanya">` +
    `<svg aria-hidden="true" viewBox="0 0 12 12" width="11" height="11"><path d="M4.5 2.5h5v5M9.5 2.5 3 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
    `Lihat model</a>`;

  // ---------------------------------------------------------------- prediction (Stage 1 model)
  // a prediction for lap L+1 is made from data up to the end of lap L, so it is shown once lap L is done
  function predictionRow(drv, done) {
    if (!S.pred || !S.pred.cars[drv]) return "";
    const F = S.pred.fields, rows = S.pred.cars[drv];
    const at = (lap) => rows.find((r) => r[F.indexOf("lap")] === lap);
    const now = at(done), prev = at(done - 1);
    const label = `<dt class="dt-action"><span>Prediksi model</span>${modelLink(`./model.html?stage=1&race=${encodeURIComponent(S.slug)}&drv=${drv}`, "lap time")}</dt>`;
    let main, sub;
    if (now && !now[F.indexOf("neutral")]) {
      const p1 = now[F.indexOf("p1")], p5 = now[F.indexOf("p" + S.pred.horizon)];
      main = `Lap ${done + 1}: ${fmtLap(p1)}`;
      sub = `${S.pred.horizon} lap ke depan ${fmtGap(p5 - p1, 2)} s jika tetap di ban ini`;
    } else if (now) {
      main = "Ditahan selama SC/VSC"; sub = "Lap di belakang safety car tidak diprediksi";
    } else {
      main = "—"; sub = "Butuh 2 lap bersih di stint ini";
    }
    if (prev && prev[F.indexOf("actual_next")] != null) {
      const p = prev[F.indexOf("p1")], a = prev[F.indexOf("actual_next")];
      sub += ` · lap ${done}: prediksi ${fmtLap(p)}, aktual ${fmtLap(a)} (${fmtGap(p - a, 2)} s)`;
    }
    return `<div class="wide predict">${label}<dd>${main}<small>${sub}</small></dd></div>`;
  }

  // ---------------------------------------------------------------- battle
  function updateBattle(F, i) {
    const neutral = ["SC", "VSC", "RED"].includes(F.track_status);
    const rows = [];
    F.cars.forEach((c, idx) => {
      const a = F.cars[idx - 1];
      if (!a || c.status !== "running" || a.status !== "running" || c.laps_down || a.laps_down) return;
      if (c.gap_leader == null || a.gap_leader == null) return;
      const int = c.gap_leader - a.gap_leader;
      if (int < 0 || int >= BATTLE_GAP) return;
      const tr = closingRate(c.drv, completed(c.drv, i));
      const rate = tr && tr.ahead === a.drv ? tr.rate : null;
      let k = "hold", t = "Stabil";
      if (int < 1) { k = "attack"; t = "< 1 s"; }
      else if (rate != null && rate > 0.05) { k = "close"; t = "Mendekat"; }
      else if (rate != null && rate < -0.05) { k = "drop"; t = "Menjauh"; }
      const ls = S.timing.last[c.drv], la = S.timing.last[a.drv];
      const dv = ls && la && ls.spd != null && la.spd != null ? Math.round(ls.spd - la.spd) : null;
      const ageDiff = c.tyre_age != null && a.tyre_age != null ? c.tyre_age - a.tyre_age : null;
      rows.push(`<tr data-drv="${c.drv}" class="${c.drv === S.sel || a.drv === S.sel ? "is-sel" : ""}">
        <td><span class="drv" style="--team:${teamColor(c.drv)}">${c.drv}</span> <span class="vs">›</span> <span class="drv" style="--team:${teamColor(a.drv)}">${a.drv}</span></td>
        <td class="r">${int.toFixed(3)}</td>
        <td><span class="tag" data-k="${k}">${t}</span></td>
        <td class="r ${rate == null || Math.abs(rate) < 0.05 ? "" : rate > 0 ? "t-up" : "t-down"}">${rate == null ? "—" : (rate > 0 ? "▲" : rate < 0 ? "▼" : "") + Math.abs(rate).toFixed(2)}</td>
        <td title="${c.drv}: ${TYRE_NAME[c.compound]} ${c.tyre_age ?? "?"} lap, ${a.drv}: ${TYRE_NAME[a.compound]} ${a.tyre_age ?? "?"} lap${ageDiff ? `, ban ${c.drv} ${Math.abs(ageDiff)} lap ${ageDiff < 0 ? "lebih baru" : "lebih tua"}` : ""}"><span class="tyres">${tyreDot(c.compound)}${c.tyre_age ?? ""} ${tyreDot(a.compound)}${a.tyre_age ?? ""}</span></td>
        <td class="r">${dv == null ? "—" : (dv > 0 ? "+" : dv < 0 ? "−" : "") + Math.abs(dv)}</td></tr>`);
    });
    $("battle-note").textContent = neutral ? "Safety car: gap dinetralkan, battle dijeda" : `Interval di bawah ${fmtNum(BATTLE_GAP)} s · ${rows.length} pasangan`;
    $("battle").tBodies[0].innerHTML = rows.length ? rows.join("")
      : `<tr class="empty"><td colspan="6">Tidak ada mobil dalam ${fmtNum(BATTLE_GAP)} s dari mobil di depannya.</td></tr>`;
  }

  // ---------------------------------------------------------------- pit stops
  function updatePits(i) {
    const stops = S.pitStops.filter((p) => p.tick <= i);
    const normal = pitLoss(i), info = new Map(stops.map((p) => [p, { loss: stopLoss(p, i), slow: isSlow(p, i) }]));
    // losses and slow flags still move for a few laps after a stop, as more laps are completed
    const key = `${S.sel}|${normal.v}|${stops.map((p) => `${info.get(p).loss}${info.get(p).slow}`).join()}`;
    if (key === S.pitsKey) return;
    S.pitsKey = key;
    const stintAt = (drv, lap) => S.R.stints.find((s) => s.drv === drv && s.lap_start <= lap && s.lap_end >= lap);
    const nextStint = (drv, lap) => S.R.stints.find((s) => s.drv === drv && s.lap_start > lap);
    $("pits-note").textContent = stops.length
      ? `${stops.length} stop${S.pit && normal.n ? ` · median rugi ${fmtNum(normal.v)} s sejauh ini` : ""}` : "";
    $("pits").tBodies[0].innerHTML = stops.length ? [...stops].reverse().map((p) => {
      const a = pitInfo(p), { loss, slow } = info.get(p);
      const before = a ? a.compound_before[0] : (stintAt(p.drv, p.lap) || {}).compound;
      const after = a ? a.compound_after[0] : (nextStint(p.drv, p.lap) || {}).compound;
      const notes = [];
      if (a && a.penalty_served_s) notes.push(`Penalti ${a.penalty_served_s} s`);
      else if (slow) notes.push("Stop lambat");
      if (a && a.under_neutral && loss != null) notes.push("Saat SC/VSC, rugi tidak sebanding");
      return `<tr data-drv="${p.drv}" class="${p.drv === S.sel ? "is-sel" : ""}">
        <td class="r">${p.lap ?? "–"}</td>
        <td><span class="drv" style="--team:${teamColor(p.drv)}">${p.drv}</span></td>
        <td><span class="tyres">${before ? tyreDot(before) : ""}→${after ? tyreDot(after) : "?"}</span></td>
        <td class="r">${p.stop_s != null ? fmtNum(p.stop_s) + " s" : "—"}</td>
        <td class="r">${p.lane_s != null ? fmtNum(p.lane_s) + " s" : "—"}</td>
        <td class="r">${loss != null ? fmtNum(loss) + " s" : "—"}</td>
        <td>${notes.length ? `<span class="warn">${notes.join(", ")}</span>` : ""}</td></tr>`;
    }).join("") : `<tr class="empty"><td colspan="7">Belum ada pit stop sampai titik ini.</td></tr>`;
  }

  // ---------------------------------------------------------------- pit window (scenario)
  function drawWindow(F) {
    const svg = $("window"), box = svg.parentElement.getBoundingClientRect(), out = $("window-verdict");
    if (!box.width || !box.height) return;
    svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`); svg.innerHTML = "";
    const me = F.cars.find((c) => c.drv === S.sel);
    const loss = pitLoss(S.tick);
    if (!me) { out.textContent = ""; return; }
    if (me.status === "out") { out.textContent = `${me.drv} sudah keluar dari balapan.`; return; }
    if (me.status === "finished") { out.textContent = `${me.drv} sudah finis.`; return; }
    if (me.laps_down) { out.textContent = `${me.drv} tertinggal ${me.laps_down} lap; skenario tidak dihitung.`; return; }
    const myGap = me.pos === 1 ? 0 : me.gap_leader;
    if (myGap == null) { out.textContent = "Gap belum tersedia."; return; }
    const field = F.cars.filter((c) => c.drv !== me.drv && c.status === "running" && !c.laps_down && (c.pos === 1 || c.gap_leader != null))
      .map((c) => ({ c, g: c.pos === 1 ? 0 : c.gap_leader }));
    const rejoin = myGap + loss.v;
    const aheadOf = field.filter((o) => o.g < rejoin).sort((a, b) => b.g - a.g);
    const behind = field.filter((o) => o.g >= rejoin).sort((a, b) => a.g - b.g);
    const newPos = aheadOf.length + 1;
    const neutral = ["SC", "VSC"].includes(F.track_status);
    let txt = `Kalau <strong>${me.drv}</strong> masuk pit sekarang (rugi ±${fmtNum(loss.v)} s, ${loss.src}): keluar sekitar <strong>P${newPos}</strong>`;
    const parts = [];
    if (aheadOf[0]) parts.push(`${fmtNum(rejoin - aheadOf[0].g)} s di belakang ${aheadOf[0].c.drv}`);
    if (behind[0]) parts.push(`${fmtNum(behind[0].g - rejoin)} s di depan ${behind[0].c.drv}`);
    txt += parts.length ? `, ${parts.join(" dan ")}.` : ".";
    if (me.in_pit) txt = `<strong>${me.drv}</strong> sedang di pit lane.`;
    if (neutral) txt += " Saat SC/VSC biaya pit sebenarnya lebih kecil; skenario ini memakai biaya pit kondisi hijau.";
    const probs = pitChances(F);
    if (probs) {
      const mine = probs.get(me.drv);
      const rivals = [...probs].filter(([d, p]) => d !== me.drv && p >= 0.25).sort((a, b) => b[1] - a[1]).slice(0, 3);
      txt += `<span class="model-line">Model: peluang <strong>${me.drv}</strong> pit dalam ${S.pitPred.horizon} lap ` +
        `<strong>${mine == null ? "—" : pct(mine)}</strong>${mine == null ? "" : ` (${chanceWord(mine)})`}. ` +
        (rivals.length ? `Paling mungkin pit berikutnya: ${rivals.map(([d, p]) => `${d} ${pct(p)}`).join(" · ")}.` : "Tidak ada mobil lain yang kemungkinan pit.") +
        ` ${modelLink(`./model.html?stage=2&race=${encodeURIComponent(S.slug)}&drv=${me.drv}`, "pit window")}</span>`;
    }
    out.innerHTML = txt;

    // relative gap axis: cars ahead on the left, behind on the right
    const W = box.width, H = box.height, m = { l: 12, r: 12, t: 6, b: 16 };
    const lo = -25, hi = 40, x = (v) => m.l + ((v - lo) / (hi - lo)) * (W - m.l - m.r);
    const axisY = H - m.b;
    const g = svgEl("g", { class: "grid" }, svg);
    for (let v = -20; v <= hi; v += 10) {
      svgEl("line", { x1: x(v), x2: x(v), y1: m.t, y2: axisY }, g);
      svgEl("text", { x: x(v), y: H - 3, "text-anchor": "middle" }, svg).textContent = v === 0 ? "0" : `${v > 0 ? "+" : "−"}${Math.abs(v)}`;
    }
    svgEl("text", { x: m.l, y: m.t + 9 }, svg).textContent = "← di depan";
    svgEl("text", { x: W - m.r, y: m.t + 9, "text-anchor": "end" }, svg).textContent = "di belakang →";
    const [zl, zh] = loss.range;
    svgEl("rect", { class: "zone", x: x(zl), y: m.t, width: Math.max(2, x(zh) - x(zl)), height: axisY - m.t }, svg);
    svgEl("line", { class: "zone-line", x1: x(loss.v), x2: x(loss.v), y1: m.t, y2: axisY }, svg);
    svgEl("text", { class: "zone-label", x: x(loss.v) + 4, y: axisY - 4 }, svg).textContent = "keluar pit";

    // cars on lanes so their codes do not overlap
    const lanes = [], laneH = Math.max(14, Math.min(22, (axisY - m.t - 14) / 4));
    let outside = 0;
    for (const o of field.map((o) => ({ ...o, rel: o.g - myGap })).sort((a, b) => a.rel - b.rel)) {
      if (o.rel < lo || o.rel > hi) { outside++; continue; }
      const px = x(o.rel);
      let lane = lanes.findIndex((lx) => px - lx > 30);
      if (lane < 0) { lane = lanes.length < 4 ? lanes.length : lanes.indexOf(Math.min(...lanes)); }
      lanes[lane] = px;
      const py = m.t + 18 + lane * laneH;
      const likely = probs && (probs.get(o.c.drv) || 0) >= 0.5;
      if (likely) svgEl("circle", { class: "likely-ring", cx: px, cy: py, r: 8 }, svg);
      svgEl("circle", { class: "car-dot", cx: px, cy: py, r: 4.5, style: `fill:${teamColor(o.c.drv)}` }, svg);
      svgEl("text", { class: "car-code", x: px + 6, y: py + 3.5 }, svg).textContent = o.c.drv;
    }
    svgEl("circle", { class: "me", cx: x(0), cy: axisY - 6, r: 6 }, svg);
    svgEl("text", { class: "me-code", x: x(0) + 9, y: axisY - 2 }, svg).textContent = me.drv;
    $("window-note").textContent = `${probs ? "Skenario + peluang pit dari model · cincin = ≥ 50%" : "Skenario, bukan prediksi"}${outside ? ` · ${outside} mobil di luar rentang` : ""}`;
  }

  // chance each running car pits within the horizon, from the lap it has just completed (no lookahead)
  function pitChances(F) {
    if (!S.pitProb) return null;
    const i = S.tick, out = new Map();
    for (const c of F.cars) {
      if (c.status !== "running" || c.in_pit) continue;
      const m = S.pitProb[c.drv], p = m && m.get(completed(c.drv, i));
      if (p != null) out.set(c.drv, p);
    }
    return out;
  }
  const pct = (p) => `${Math.round(p * 100)}%`;
  const chanceWord = (p) => (p >= 0.5 ? "tinggi" : p >= 0.25 ? "sedang" : "rendah");

  // ---------------------------------------------------------------- race control
  function updateRaceControl(i) {
    const msgs = (S.R.messages || []).filter((m) => m.t <= i && m.category !== "Drs" && !/BLUE FLAG/.test(m.message));
    if (msgs.length === S.rcShown) return;
    S.rcShown = msgs.length;
    $("rc-count").textContent = msgs.length ? `${msgs.length} pesan` : "";
    $("rc").innerHTML = msgs.length ? msgs.slice(-40).reverse().map((m) => {
      const pen = /PENALTY|STEWARDS|INVESTIGATION/.test(m.message) ? " data-penalty" : "";
      const flag = /YELLOW/.test(m.message) ? ' data-flag="YELLOW"' : "";
      return `<li data-cat="${escapeHtml(m.category)}"${pen}${flag}><span class="lap">Lap ${m.lap ?? "–"}</span><span class="msg">${escapeHtml(m.message)}</span></li>`;
    }).join("") : `<li class="empty-msg">Belum ada pesan race control sampai titik ini.</li>`;
  }

  // ---------------------------------------------------------------- seek strip
  function drawSeekStrip() {
    const svg = $("seek-strip"), w = svg.getBoundingClientRect().width || 1, n = S.frames.length - 1;
    svg.innerHTML = ""; svg.setAttribute("viewBox", `0 0 ${w} 14`);
    const x = (t) => (t / n) * w;
    for (const r of S.scRanges) svgEl("rect", { x: x(r.a), y: 0, width: Math.max(2, x(r.b) - x(r.a)), height: 14, style: "fill: var(--color-flag-yellow); opacity: .35" }, svg);
    for (let lap = 10; lap <= S.R.meta.total_laps; lap += 10) {
      const t = S.lapStartTick[lap]; if (t == null) continue;
      svgEl("line", { x1: x(t), x2: x(t), y1: 8, y2: 14, style: "stroke: var(--color-rule-2)" }, svg);
      const tx = svgEl("text", { x: x(t) + 3, y: 9, style: "fill: var(--color-muted); font: 400 9px var(--font-body)" }, svg);
      tx.textContent = `L${lap}`;
    }
    for (const p of S.pitStops.filter((p) => p.drv === S.sel)) {
      svgEl("circle", { cx: x(p.tick), cy: 7, r: 4, style: `fill: var(--color-accent); stroke: var(--color-paper); stroke-width: 1.5` }, svg);
    }
  }

  // ---------------------------------------------------------------- strategy chart
  function drawStrategy() {
    const svg = $("strategy"), box = svg.parentElement.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const i = Math.floor(S.cur), total = S.R.meta.total_laps, known = stintsAt(i);
    const used = [...new Set(known.map((s) => s.compound))].sort((a, b) => "SMHIW".indexOf(a) - "SMHIW".indexOf(b));
    if (used.join() !== S.legendKey) {   // compounds used so far
      S.legendKey = used.join();
      $("strat-legend").innerHTML = used.map((c) => `<span>${tyreDot(c)}${TYRE_NAME[c]}</span>`).join("");
    }
    const m = { l: 38, r: 8, t: 2, b: 16 }, W = box.width, H = box.height;
    const n = S.gridOrder.length, rh = (H - m.t - m.b) / n;
    const x = (lap) => m.l + (lap / total) * (W - m.l - m.r);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.innerHTML = "";
    svg.setAttribute("aria-label", "Stint ban tiap pembalap sampai lap saat ini, urut posisi start");
    const g = svgEl("g", { class: "grid" }, svg);
    for (let lap = 0; lap <= total; lap += 10) {
      svgEl("line", { x1: x(lap), x2: x(lap), y1: m.t, y2: H - m.b }, g);
      svgEl("text", { x: x(lap), y: H - 3, "text-anchor": "middle" }, svg).textContent = lap;
    }
    S.gridOrder.forEach((drv, k) => {
      const y = m.t + k * rh, prog = progress(drv, i);
      const hitRect = svgEl("rect", { class: "row-hit", x: 0, y, width: W, height: rh }, svg);
      hitRect.addEventListener("click", () => select(drv));
      const t = svgEl("text", { class: "row-label" + (drv === S.sel ? " is-sel" : ""), x: m.l - 5, y: y + rh * 0.7, "text-anchor": "end" }, svg);
      t.textContent = drv;
      t.addEventListener("click", () => select(drv));
      for (const s of known.filter((s) => s.drv === drv)) {
        const a = s.lap_start - 1, b = Math.min(s.lap_end, prog);
        if (b <= a) continue;
        const bw = x(b) - x(a);
        const rect = svgEl("rect", { class: "stint", x: x(a), y: y + rh * 0.16, width: Math.max(1, bw), height: rh * 0.68, rx: 2,
          style: `fill: var(${TYRE_VAR[s.compound] || TYRE_VAR["?"]})` }, svg);
        svgEl("title", {}, rect).textContent = `${drv} stint ${s.stint}: ${TYRE_NAME[s.compound]}, lap ${s.lap_start}–${Math.min(s.lap_end, Math.max(s.lap_start, Math.ceil(prog)))}`;
        if (bw > 16 && rh > 10) svgEl("text", { class: "stint-label", x: x(a) + 3, y: y + rh * 0.68 }, svg).textContent = s.compound;
      }
    });
    const lead = S.frames[i].cars[0];
    const px = x(progress(lead.drv, i));
    svgEl("line", { class: "playhead", x1: px, x2: px, y1: m.t, y2: H - m.b }, svg);
  }

  // ---------------------------------------------------------------- lap time distribution
  function drawPace() {
    const svg = $("pace"), box = svg.parentElement.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const i = Math.floor(S.cur), F = S.frames[i];
    const m = { l: 38, r: 52, t: 2, b: 16 }, W = box.width, H = box.height;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.innerHTML = "";
    svg.setAttribute("aria-label", "Sebaran waktu lap hijau tiap pembalap sampai lap saat ini");
    const per = F.cars.map((c) => {
      const done = completed(c.drv, i);
      const t = (S.R.laps[c.drv] || []).filter((r) => r[L.LAP] <= done && r[L.LAP] > 1 && r[L.GREEN] && !r[L.PIN] && !r[L.POUT] && r[L.TIME] != null).map((r) => r[L.TIME]);
      return { drv: c.drv, t, med: median(t) };
    });
    const all = per.flatMap((p) => p.t);
    if (!all.length) {
      svgEl("text", { x: W / 2, y: H / 2, "text-anchor": "middle" }, svg).textContent = "Belum ada lap hijau tanpa pit.";
      return;
    }
    const lo = Math.floor(Math.min(...all) * 2) / 2, hi = lo + PACE_SPAN;
    const x = (v) => m.l + ((Math.min(v, hi) - lo) / (hi - lo)) * (W - m.l - m.r);
    const rh = (H - m.t - m.b) / per.length;
    const g = svgEl("g", { class: "grid" }, svg);
    for (let v = Math.ceil(lo); v <= hi; v += 1) {
      svgEl("line", { x1: x(v), x2: x(v), y1: m.t, y2: H - m.b }, g);
      svgEl("text", { x: x(v), y: H - 3, "text-anchor": "middle" }, svg).textContent = fmtLap(v).replace(/\.000$/, "");
    }
    per.forEach((p, k) => {
      const y = m.t + k * rh + rh / 2, isSel = p.drv === S.sel;
      const hit = svgEl("rect", { class: "row-hit", x: 0, y: y - rh / 2, width: W, height: rh }, svg);
      hit.addEventListener("click", () => select(p.drv));
      svgEl("title", {}, hit).textContent = p.t.length
        ? `${p.drv}: ${p.t.length} lap hijau, median ${fmtLap(p.med)}, terbaik ${fmtLap(Math.min(...p.t))}` : `${p.drv}: belum ada lap hijau tanpa pit`;
      const lab = svgEl("text", { class: "row-label" + (isSel ? " is-sel" : ""), x: m.l - 5, y: y + 4, "text-anchor": "end" }, svg);
      lab.textContent = p.drv;
      for (const v of p.t) {
        const dot = svgEl("circle", { class: "lap-dot" + (isSel ? " is-sel" : ""), cx: x(v), cy: y, r: isSel ? 2.6 : 2 }, svg);
        if (isSel) dot.style.setProperty("--team", teamColor(p.drv));
      }
      if (p.med != null) {
        svgEl("line", { class: "median" + (isSel ? " is-sel" : ""), x1: x(p.med), x2: x(p.med), y1: y - rh * 0.35, y2: y + rh * 0.35 }, svg);
        svgEl("text", { x: W - 4, y: y + 4, "text-anchor": "end", style: isSel ? "fill: var(--color-accent)" : "" }, svg).textContent = fmtLap(p.med);
      }
    });
  }

  // ---------------------------------------------------------------- race trace
  let traceGeom = null;
  function drawTrace() {
    const svg = $("trace"), box = svg.parentElement.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const i = Math.floor(S.cur), total = S.R.meta.total_laps;
    const m = { l: 32, r: 10, t: 6, b: 16 }, W = box.width, H = box.height;
    const x = (lap) => m.l + ((lap - 1) / (total - 1)) * (W - m.l - m.r);
    const y = (gap) => m.t + (Math.min(gap, TRACE_MAX_GAP) / TRACE_MAX_GAP) * (H - m.t - m.b);
    traceGeom = { x, m, W, H, total };
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.innerHTML = "";

    for (const r of S.scRanges) {
      const a = S.frames[r.a].lap, b = S.frames[Math.min(r.b, i)].lap;
      if (r.a > i) continue;
      svgEl("rect", { class: "sc-band", x: x(Math.max(1, a)), y: m.t, width: Math.max(2, x(b) - x(Math.max(1, a))), height: H - m.t - m.b }, svg);
    }
    const g = svgEl("g", { class: "grid" }, svg);
    for (let v = 0; v <= TRACE_MAX_GAP; v += 20) {
      svgEl("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }, g);
      svgEl("text", { x: m.l - 5, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = v === 0 ? "0" : `+${v}`;
    }
    for (let lap = 10; lap <= total; lap += 10) {
      svgEl("text", { x: x(lap), y: H - 3, "text-anchor": "middle" }, svg).textContent = `L${lap}`;
    }
    const pathFor = (drv) => {
      const done = completed(drv, i);
      const pts = (S.R.laps[drv] || []).filter((r) => r[L.LAP] <= done && r[L.GAP] != null).map((r) => `${x(r[L.LAP]).toFixed(1)},${y(r[L.GAP]).toFixed(1)}`);
      return pts.length > 1 ? "M" + pts.join("L") : null;
    };
    for (const drv of S.R.meta.drivers) {
      if (drv === S.sel) continue;
      const d = pathFor(drv); if (!d) continue;
      svgEl("path", { class: "trace-line", d }, svg);
      const hit = svgEl("path", { class: "trace-hit", d }, svg);
      svgEl("title", {}, hit).textContent = drv;
      hit.addEventListener("click", () => select(drv));
    }
    const sd = pathFor(S.sel);
    if (sd) {
      const sel = svgEl("path", { class: "trace-line is-sel", d: sd }, svg);
      sel.style.setProperty("--team", teamColor(S.sel));
      const done = completed(S.sel, i);
      for (const r of (S.R.laps[S.sel] || []).filter((r) => r[L.PIN] && r[L.LAP] <= done && r[L.GAP] != null)) {
        const c = svgEl("circle", { class: "pit-mark", cx: x(r[L.LAP]), cy: y(r[L.GAP]), r: 4 }, svg);
        c.style.setProperty("--team", teamColor(S.sel));
      }
      const lastRow = (S.R.laps[S.sel] || []).filter((r) => r[L.LAP] <= done && r[L.GAP] != null).pop();
      if (lastRow) {
        svgEl("text", { x: Math.min(x(lastRow[L.LAP]) + 6, W - m.r - 24), y: Math.max(m.t + 12, y(lastRow[L.GAP]) - 6), style: "fill: var(--color-ink); font: 800 12px var(--font-display)" }, svg).textContent = S.sel;
      }
    }
    $("trace-note").textContent = `${S.sel} disorot, maks +${TRACE_MAX_GAP} s`;
  }
  function setupTraceHover() {
    const svg = $("trace"), tip = $("trace-tip");
    let cross = null;
    svg.addEventListener("mousemove", (e) => {
      if (!traceGeom) return;
      const r = svg.getBoundingClientRect(), mx = e.clientX - r.left;
      const { x, m, W, H, total } = traceGeom;
      const lap = Math.round(1 + ((mx - m.l) / (W - m.l - m.r)) * (total - 1));
      const row = S.lapIdx[S.sel] && S.lapIdx[S.sel].get(lap);
      const visible = row && row[L.LAP] <= completed(S.sel, Math.floor(S.cur));
      if (lap < 1 || lap > total || !visible) { tip.classList.remove("on"); if (cross) cross.remove(); cross = null; return; }
      if (cross) cross.remove();
      cross = svgEl("line", { class: "crosshair", x1: x(lap), x2: x(lap), y1: m.t, y2: H - m.b }, svg);
      tip.textContent = `Lap ${lap}: ${S.sel} P${row[L.POS] ?? "–"}, gap ${row[L.GAP] != null ? fmtGap(row[L.GAP]) + " s" : "—"}, ${TYRE_NAME[row[L.CMP]]}${row[L.PIN] ? ", masuk pit" : ""}`;
      tip.style.left = `${Math.max(4, Math.min(x(lap) + 10, W - 230))}px`; tip.style.top = `${m.t + 4}px`; tip.classList.add("on");
    });
    svg.addEventListener("mouseleave", () => { tip.classList.remove("on"); if (cross) cross.remove(); cross = null; });
  }
})();
