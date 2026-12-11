/* Pit-Wall Replay — dashboard engine (Kelompok 12)
 *
 * Reads the precomputed replay (etl/build_frames.py) and plays it back in the browser:
 *   replay.json                 frames every TICK seconds + per-lap table + stints + race control
 *   analytics/degradation.json  optional: tyre degradation per stint (analytics/tyre_degradation.py)
 *   analytics/pit_analysis.json optional: pit loss per stop (analytics/pit_stops.py)
 * No computation of the race happens here beyond interpolation for smooth motion: everything heavy
 * is done in the pipeline. The replay is historical data played as a simulated stream, not live.
 *
 * URL options:  ?file=<path to replay json>   #drv=NOR&t=1200  (followed driver, tick)
 */
(() => {
  "use strict";

  const params = new URLSearchParams(location.search);
  const RACE_DIR = "../data/processed/2024_mexico_city_r/";
  const SRC = params.get("file") || RACE_DIR + "replay.json";
  const DEG_SRC = RACE_DIR + "analytics/degradation.json";
  const PIT_SRC = RACE_DIR + "analytics/pit_analysis.json";
  const TRACE_MAX_GAP = 60;           // seconds; larger gaps (lapped cars) are drawn at the bottom edge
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
  const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---------------------------------------------------------------- state
  const S = {
    R: null, frames: [], cur: 0, tick: -1, lapKey: -1, playing: false, speed: 10, last: null,
    sel: null, mode: "gap", deg: null, pit: null, colors: {}, bounds: null,
    lapIdx: {}, endTicks: {}, gridOrder: [], scRanges: [], lapStartTick: [], rcShown: -1,
  };

  // ---------------------------------------------------------------- loading
  $("loading-src").textContent = SRC.split("/").pop();
  const getJson = (url) => fetch(url).then((r) => { if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`); return r.json(); });

  Promise.all([getJson(SRC), getJson(DEG_SRC).catch(() => null), getJson(PIT_SRC).catch(() => null)])
    .then(([R, deg, pit]) => {
      if (!R.frames || !R.frames.length) throw new Error("File replay tidak berisi frame (kosong).");
      S.R = R; S.frames = R.frames; S.deg = deg; S.pit = pit;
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

  // ---------------------------------------------------------------- derived data
  function prepare() {
    const { R } = S;
    for (const [drv, rows] of Object.entries(R.laps || {})) {
      S.lapIdx[drv] = new Map(rows.map((r) => [r[0], r]));
      S.endTicks[drv] = rows.filter((r) => r[1] != null).map((r) => r[1]);
    }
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

  // ---------------------------------------------------------------- static parts
  function buildStatic() {
    const { R } = S;
    $("race-name").textContent = R.meta.race;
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
      b.innerHTML = `<span class="pos num"></span><span class="delta"></span><span class="swatch"></span>
        <span class="code">${drv}</span><span class="gap r"></span><span class="tyre"></span><span class="flag"></span>`;
      b.addEventListener("click", () => select(drv));
      tower.appendChild(b);
    }

    // tyre legend from the compounds actually used
    const used = [...new Set(R.stints.map((s) => s.compound))].sort((a, b) => "SMHIW".indexOf(a) - "SMHIW".indexOf(b));
    $("tyre-legend").innerHTML = used.map((c) =>
      `<span><span class="tyre-dot" style="--tyre: var(${TYRE_VAR[c]})">${c}</span>${TYRE_NAME[c]}</span>`).join("");

    // controls
    $("play").addEventListener("click", toggle);
    $("speeds").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-speed]"); if (!b) return;
      S.speed = Number(b.dataset.speed);
      for (const x of $("speeds").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b));
    });
    $("seek").addEventListener("input", (e) => { render(Number(e.target.value)); writeHash(); });
    $("mode-gap").addEventListener("click", () => setMode("gap"));
    $("mode-int").addEventListener("click", () => setMode("int"));
    document.addEventListener("keydown", onKey);
    setupMapPointer();
    setupTraceHover();
    const ro = new ResizeObserver(() => { sizeCanvas(); S.lapKey = -1; render(S.cur, true); });
    for (const id of ["map", "strategy", "trace"]) ro.observe($(id).parentElement);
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
  function setMode(m) {
    S.mode = m;
    $("mode-gap").setAttribute("aria-pressed", String(m === "gap"));
    $("mode-int").setAttribute("aria-pressed", String(m === "int"));
    $("gap-head").textContent = m === "gap" ? "Gap" : "Interval";
    S.tick = -1; render(S.cur);
  }
  function select(drv) {
    if (!S.R.meta.teams[drv]) return;
    S.sel = drv; S.tick = -1; S.lapKey = -1;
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
      updateTop(F);
      updateTower(F);
      updateFocus(F, i);
      updateWeather(F);
      updateRaceControl(i);
      $("seek").value = i;
      const key = F.cars.reduce((n, c) => n + completed(c.drv, i), 0) + (S.sel || "");
      if (key !== S.lapKey || force) { S.lapKey = key; drawSeekStrip(); }
      drawStrategy(); drawTrace();   // SVG charts only change when the tick changes
    }
  }

  function updateTop(F) {
    const st = $("track-status");
    st.dataset.state = F.track_status || "GREEN";
    st.textContent = STATUS_TEXT[F.track_status] || F.track_status || "—";
    $("lap-now").textContent = F.lap;
    $("race-clock").textContent = fmtClock(F.clock_s);
  }

  // ---------------------------------------------------------------- track map
  const map = $("map"), mctx = map.getContext("2d");
  let mapScreen = [];   // last drawn car positions for hit testing
  function sizeCanvas() {
    const r = map.getBoundingClientRect();
    map.width = Math.max(1, r.width * devicePixelRatio);
    map.height = Math.max(1, r.height * devicePixelRatio);
  }
  function project(x, y) {
    const d = devicePixelRatio, pad = 36 * d, W = map.width - 2 * pad, H = map.height - 2 * pad, b = S.bounds;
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
    for (const [w, col] of [[16, c.trackEdge], [12, c.track]]) {
      ctx.lineWidth = w * d; ctx.strokeStyle = col; ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
    }
    // start / finish line
    const [sx, sy] = pts[0], [nx, ny] = pts[2] || pts[1];
    const ang = Math.atan2(ny - sy, nx - sx) + Math.PI / 2;
    ctx.strokeStyle = c.ink; ctx.lineWidth = 3 * d; ctx.beginPath();
    ctx.moveTo(sx - Math.cos(ang) * 9 * d, sy - Math.sin(ang) * 9 * d);
    ctx.lineTo(sx + Math.cos(ang) * 9 * d, sy + Math.sin(ang) * 9 * d); ctx.stroke();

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
      ctx.beginPath(); ctx.arc(px, py, (isSel ? 8 : 6) * d, 0, Math.PI * 2);
      ctx.fillStyle = teamColor(car.drv); ctx.fill();
      ctx.lineWidth = 2 * d; ctx.strokeStyle = isSel ? c.accent : c.paper; ctx.stroke();
      // label
      ctx.font = `${isSel ? 800 : 500} ${(isSel ? 13 : 10) * d}px ${isSel ? c.font : c.body}`;
      const label = car.in_pit ? `${car.drv} pit` : car.drv;
      const tw = ctx.measureText(label).width, lx = px + 10 * d, ly = py - 8 * d;
      if (isSel) {
        ctx.fillStyle = c.accent; ctx.fillRect(lx - 3 * d, ly - 12 * d, tw + 6 * d, 16 * d);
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
      tip.style.left = `${mx + 14}px`; tip.style.top = `${my + 10}px`; tip.classList.add("on");
    });
    map.addEventListener("mouseleave", () => tip.classList.remove("on"));
    map.addEventListener("click", (e) => { const { best } = hit(e); if (best) select(best.drv); });
  }

  // ---------------------------------------------------------------- tower
  function updateTower(F) {
    const grid = S.R.meta.grid || {};
    $("tower").classList.toggle("is-live", S.playing);
    const rows = new Map([...$("tower").children].map((r) => [r.dataset.drv, r]));
    F.cars.forEach((c, idx) => {
      const row = rows.get(c.drv); if (!row) return;
      row.style.transform = `translateY(calc(var(--row-h) * ${idx}))`;
      row.setAttribute("aria-pressed", String(c.drv === S.sel));
      row.classList.toggle("is-out", c.status === "out");
      const ahead = F.cars[idx - 1];
      let gap;
      if (c.status === "out") gap = "Out";
      else if (c.laps_down) gap = `+${c.laps_down} lap`;
      else if (idx === 0) gap = S.mode === "gap" ? "Leader" : "Interval";
      else if (S.mode === "gap") gap = c.gap_leader != null ? fmtGap(c.gap_leader) : "";
      else gap = ahead && c.gap_leader != null && ahead.gap_leader != null && !ahead.laps_down
        ? fmtGap(c.gap_leader - ahead.gap_leader) : "";
      const g = grid[c.drv], delta = g != null && c.pos != null ? g - c.pos : null;
      const flag = c.status === "out" ? "OUT" : c.in_pit ? "PIT" : c.status === "finished" ? "FIN" : "";
      const label = `P${c.pos ?? "-"} ${c.drv}, ${gap}, ${TYRE_NAME[c.compound]} ${c.tyre_age ?? ""} lap${flag ? ", " + flag : ""}`;
      row.setAttribute("aria-label", label);
      row.querySelector(".pos").textContent = c.pos ?? "–";
      row.querySelector(".delta").textContent = delta == null ? "" : delta === 0 ? "=" : (delta > 0 ? "+" : "−") + Math.abs(delta);
      row.querySelector(".gap").textContent = gap;
      row.querySelector(".tyre").innerHTML = c.status === "out" ? "" :
        `${c.tyre_age ?? ""}<span class="tyre-dot" style="--tyre: var(${TYRE_VAR[c.compound] || TYRE_VAR["?"]})">${c.compound}</span>`;
      const fl = row.querySelector(".flag"); fl.textContent = { OUT: "Out", PIT: "Pit", FIN: "Fin" }[flag] || ""; fl.dataset.flag = flag;
    });
  }

  // ---------------------------------------------------------------- focus panel
  function intervalAt(drv, lap) {
    // interval to the car directly ahead at the end of `lap`, from the per-lap table
    const me = S.lapIdx[drv] && S.lapIdx[drv].get(lap);
    if (!me || me[2] == null || me[3] == null || me[2] <= 1) return null;
    for (const [other, idx] of Object.entries(S.lapIdx)) {
      const r = idx.get(lap);
      if (r && r[2] === me[2] - 1 && r[3] != null) return { ahead: other, v: me[3] - r[3] };
    }
    return null;
  }
  function updateFocus(F, i) {
    const drv = S.sel, c = F.cars.find((x) => x.drv === drv);
    if (!c) { $("focus").innerHTML = `<p class="hint">Pilih pembalap di klasemen atau di peta.</p>`; return; }
    const team = S.R.meta.teams[drv] || {}, grid = (S.R.meta.grid || {})[drv];
    const done = completed(drv, i);
    const rows = (S.R.laps[drv] || []).filter((r) => r[0] <= done);
    const last = rows.length ? rows[rows.length - 1] : null;
    const best = rows.filter((r) => r[4] != null && !r[6] && !r[7]).reduce((m, r) => (m == null || r[4] < m ? r[4] : m), null);
    const idx = F.cars.indexOf(c), ahead = F.cars[idx - 1];

    // descriptive trend: change of the interval to the car ahead over the last 3 completed laps
    let trend = "Belum cukup data";
    if (c.pos === 1) trend = "Memimpin, tidak ada mobil di depan";
    else if (done >= 4) {
      const now = intervalAt(drv, done), before = intervalAt(drv, done - 3);
      if (now && before && now.ahead === before.ahead) {
        const rate = (before.v - now.v) / 3;
        trend = Math.abs(rate) < 0.05 ? `Stabil ke ${now.ahead}` :
          `${rate > 0 ? "Mendekat" : "Menjauh"} ${Math.abs(rate).toFixed(2)} s/lap ke ${now.ahead}`;
      } else if (now) trend = `Mobil di depan berganti (${now.ahead})`;
    }
    const stint = S.R.stints.filter((s) => s.drv === drv && s.lap_start <= Math.max(1, c.lap)).pop();
    let degText = "", degSub = "Butuh analytics/tyre_degradation.py";
    if (S.deg && stint) {
      const ds = S.deg.stints.find((s) => s.stint_id === `${drv}-${stint.stint}`);
      if (ds && ds.deg_s_per_lap != null) { degText = fmtGap(ds.deg_s_per_lap, 3) + " s/lap"; degSub = "Seluruh stint ini, dikoreksi bahan bakar"; }
      else { degText = "—"; degSub = "Stint terlalu pendek untuk dihitung"; }
    }
    let stops;
    if (S.pit) {
      stops = S.pit.stops.filter((p) => p.driver === drv && p.in_lap <= done)
        .map((p) => `Lap ${p.in_lap}: rugi ${p.pit_loss_s.toFixed(1)} s${p.penalty_served_s ? ` (termasuk penalti ${p.penalty_served_s} s)` : ""}`);
    } else {
      stops = (S.R.laps[drv] || []).filter((r) => r[6] && r[0] <= done).map((r) => `Lap ${r[0]}`);
    }
    let gapText = "Leader";
    if (c.status === "out") gapText = "Out";
    else if (c.laps_down) gapText = `+${c.laps_down} lap`;
    else if (idx > 0 && c.gap_leader != null) gapText = `${fmtGap(c.gap_leader)} s`;
    const intText = ahead && c.gap_leader != null && ahead.gap_leader != null && !ahead.laps_down && !c.laps_down && c.status !== "out"
      ? `${fmtGap(c.gap_leader - ahead.gap_leader)} s` : "—";

    $("focus").style.setProperty("--team", teamColor(drv));
    $("focus").innerHTML = `
      <div class="focus-id"><span class="code">${drv}</span>
        <span class="who">${escapeHtml(team.name || "")}<br>${escapeHtml(team.team || "")} · #${team.number ?? ""}</span></div>
      <dl class="facts">
        <div><dt>Posisi</dt><dd>P${c.pos ?? "–"}<small>Start P${grid ?? "–"}</small></dd></div>
        <div><dt>Gap ke leader</dt><dd>${gapText}</dd></div>
        <div><dt>Ke mobil depan</dt><dd>${intText}<small>${ahead ? ahead.drv : ""}</small></dd></div>
        <div><dt>Ban</dt><dd>${TYRE_NAME[c.compound]} ${c.tyre_age ?? ""}<small>lap umur ban, stint ${stint ? stint.stint : "–"}</small></dd></div>
        <div class="wide"><dt>Tren 3 lap terakhir</dt><dd>${trend}<small>Deskriptif dari data, bukan prediksi</small></dd></div>
        <div><dt>Lap terakhir</dt><dd>${fmtLap(last && last[4])}</dd></div>
        <div><dt>Lap terbaik</dt><dd>${fmtLap(best)}</dd></div>
        <div class="wide"><dt>Degradasi ban</dt><dd>${degText || "—"}<small>${degSub}</small></dd></div>
        <div class="wide"><dt>Pit stop</dt><dd>${stops.length ? stops.map(escapeHtml).join("<br>") : "Belum pit"}</dd></div>
      </dl>
      <p class="hint">Klik baris klasemen atau mobil di peta untuk ganti pembalap. Spasi untuk play/pause, panah kiri/kanan untuk pindah lap.</p>`;
  }

  // ---------------------------------------------------------------- weather + race control
  function updateWeather(F) {
    const w = F.weather || {};
    const item = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
    $("weather").innerHTML = [
      item("Lintasan", w.track_temp != null ? `${w.track_temp.toFixed(1)}°C` : "—"),
      item("Udara", w.air_temp != null ? `${w.air_temp.toFixed(1)}°C` : "—"),
      item("Kelembapan", w.humidity != null ? `${Math.round(w.humidity)}%` : "—"),
      item("Angin", w.wind_speed != null ? `${w.wind_speed.toFixed(1)} m/s` : "—"),
      item("Hujan", w.rain ? "Ya" : "Tidak"),
    ].join("");
  }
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
    for (const r of (S.R.laps[S.sel] || []).filter((r) => r[6] && r[1] != null)) {
      svgEl("circle", { cx: x(r[1]), cy: 7, r: 4, style: `fill: var(--color-accent); stroke: var(--color-paper); stroke-width: 1.5` }, svg);
    }
  }

  // ---------------------------------------------------------------- strategy chart
  function drawStrategy() {
    const svg = $("strategy"), box = svg.parentElement.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const i = Math.floor(S.cur), total = S.R.meta.total_laps;
    const m = { l: 42, r: 10, t: 4, b: 18 }, W = box.width, H = box.height;
    const n = S.gridOrder.length, rh = (H - m.t - m.b) / n;
    const x = (lap) => m.l + (lap / total) * (W - m.l - m.r);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.innerHTML = "";
    const g = svgEl("g", { class: "grid" }, svg);
    for (let lap = 0; lap <= total; lap += 10) {
      svgEl("line", { x1: x(lap), x2: x(lap), y1: m.t, y2: H - m.b }, g);
      svgEl("text", { x: x(lap), y: H - 4, "text-anchor": "middle" }, svg).textContent = lap;
    }
    S.gridOrder.forEach((drv, k) => {
      const y = m.t + k * rh, prog = progress(drv, i);
      const hitRect = svgEl("rect", { class: "row-hit", x: 0, y, width: W, height: rh }, svg);
      hitRect.addEventListener("click", () => select(drv));
      const t = svgEl("text", { class: "row-label" + (drv === S.sel ? " is-sel" : ""), x: m.l - 6, y: y + rh * 0.68, "text-anchor": "end" }, svg);
      t.textContent = drv;
      t.addEventListener("click", () => select(drv));
      for (const s of S.R.stints.filter((s) => s.drv === drv)) {
        const a = s.lap_start - 1, b = Math.min(s.lap_end, prog);
        if (b <= a) continue;
        const bw = x(b) - x(a);
        const rect = svgEl("rect", { class: "stint", x: x(a), y: y + rh * 0.18, width: Math.max(1, bw), height: rh * 0.64, rx: 2,
          style: `fill: var(${TYRE_VAR[s.compound] || TYRE_VAR["?"]})` }, svg);
        svgEl("title", {}, rect).textContent = `${drv} stint ${s.stint}: ${TYRE_NAME[s.compound]}, lap ${s.lap_start}–${s.lap_end}`;
        if (bw > 18 && rh > 11) {
          svgEl("text", { class: "stint-label", x: x(a) + 4, y: y + rh * 0.66 }, svg).textContent = s.compound;
        }
      }
    });
    const lead = S.frames[i].cars[0];
    const px = x(progress(lead.drv, i));
    svgEl("line", { class: "playhead", x1: px, x2: px, y1: m.t, y2: H - m.b }, svg);
  }

  // ---------------------------------------------------------------- race trace
  let traceGeom = null;
  function drawTrace() {
    const svg = $("trace"), box = svg.parentElement.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const i = Math.floor(S.cur), total = S.R.meta.total_laps;
    const m = { l: 38, r: 12, t: 8, b: 20 }, W = box.width, H = box.height;
    const x = (lap) => m.l + ((lap - 1) / (total - 1)) * (W - m.l - m.r);
    const y = (gap) => m.t + (Math.min(gap, TRACE_MAX_GAP) / TRACE_MAX_GAP) * (H - m.t - m.b);
    traceGeom = { x, m, W, H, total };
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.innerHTML = "";

    // safety-car periods as bands (in leader laps)
    for (const r of S.scRanges) {
      const a = S.frames[r.a].lap, b = S.frames[Math.min(r.b, i)].lap;
      if (r.a > i) continue;
      svgEl("rect", { class: "sc-band", x: x(Math.max(1, a)), y: m.t, width: Math.max(2, x(b) - x(Math.max(1, a))), height: H - m.t - m.b }, svg);
    }
    const g = svgEl("g", { class: "grid" }, svg);
    for (let v = 0; v <= TRACE_MAX_GAP; v += 15) {
      svgEl("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }, g);
      svgEl("text", { x: m.l - 6, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = v === 0 ? "0" : `+${v}`;
    }
    for (let lap = 10; lap <= total; lap += 10) {
      svgEl("text", { x: x(lap), y: H - 4, "text-anchor": "middle" }, svg).textContent = `L${lap}`;
    }
    const pathFor = (drv) => {
      const done = completed(drv, i);
      const pts = (S.R.laps[drv] || []).filter((r) => r[0] <= done && r[3] != null).map((r) => `${x(r[0]).toFixed(1)},${y(r[3]).toFixed(1)}`);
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
      for (const r of (S.R.laps[S.sel] || []).filter((r) => r[6] && r[0] <= done && r[3] != null)) {
        const c = svgEl("circle", { class: "pit-mark", cx: x(r[0]), cy: y(r[3]), r: 4.5 }, svg);
        c.style.setProperty("--team", teamColor(S.sel));
      }
      const lastRow = (S.R.laps[S.sel] || []).filter((r) => r[0] <= done && r[3] != null).pop();
      if (lastRow) {
        svgEl("text", { x: Math.min(x(lastRow[0]) + 6, W - m.r - 24), y: Math.max(m.t + 12, y(lastRow[3]) - 6), style: "fill: var(--color-ink); font: 800 12px var(--font-display)" }, svg).textContent = S.sel;
      }
    }
    $("trace-note").textContent = `Gap ke leader per lap, ${S.sel} disorot, maks +${TRACE_MAX_GAP} s`;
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
      const visible = row && row[0] <= completed(S.sel, Math.floor(S.cur));
      if (lap < 1 || lap > total || !visible) { tip.classList.remove("on"); if (cross) cross.remove(); cross = null; return; }
      if (cross) cross.remove();
      cross = svgEl("line", { class: "crosshair", x1: x(lap), x2: x(lap), y1: m.t, y2: H - m.b }, svg);
      tip.textContent = `Lap ${lap}: ${S.sel} P${row[2] ?? "–"}, gap ${row[3] != null ? fmtGap(row[3]) + " s" : "—"}, ${TYRE_NAME[row[5]]}${row[6] ? ", masuk pit" : ""}`;
      tip.style.left = `${Math.min(x(lap) + 10, W - 220)}px`; tip.style.top = `${m.t + 4}px`; tip.classList.add("on");
    });
    svg.addEventListener("mouseleave", () => { tip.classList.remove("on"); if (cross) cross.remove(); cross = null; });
  }
})();
