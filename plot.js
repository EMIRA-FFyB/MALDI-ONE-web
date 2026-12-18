/* MALDI-ONE web — gráfico de espectros sobre canvas.
   Como pyqtgraph en la app: por cada columna de píxeles dibuja solo mín/máx de los puntos que caen ahí,
   así el zoom y el desplazamiento siguen fluidos con cientos de espectros de ~20.000 puntos.
   La interacción y los límites de la vista son los de la app (ViewBox de pyqtgraph en modo «pan»):
   ver _bindEvents y _limits. El cursor y su lectura van en un canvas aparte, así mover el mouse no
   redibuja los espectros. */

const PEAKLIST_TYPES = new Set(["txt_peaklist", "csv_peaklist", "mzml_peaklist", "bruker_xml"]);
const M = { l: 64, r: 24, t: 14, b: 44 };          // M.l se ajusta al ancho de las marcas del eje Y
const TICK_FONT = "10.5px 'JetBrains Mono', ui-monospace, monospace";   // _style_plot_widget: mono 10,5
const LABEL_FONT = "700 11.5px Inter, system-ui, sans-serif";

// Pirámide mín/máx por serie (bloques de 2, 4, 8… puntos): con la vista amplia se dibuja desde un nivel
// reducido y no se recorren los ~20.000 puntos de cada espectro en cada cuadro.
const PYR = new WeakMap();
function pyramid(x, y) {
  let p = PYR.get(y);
  if (p && p.x === x) return p.levels;
  const levels = [];
  let lx = x, lmn = y, lmx = y, B = 1;
  while (lx.length > 1024) {
    const m = lx.length >> 1;
    const nx = new Float64Array(m), nmn = new Float64Array(m), nmx = new Float64Array(m);
    for (let i = 0, j = 0; i < m; i++, j += 2) {
      nx[i] = lx[j];
      nmn[i] = lmn[j] < lmn[j + 1] ? lmn[j] : lmn[j + 1];
      nmx[i] = lmx[j] > lmx[j + 1] ? lmx[j] : lmx[j + 1];
    }
    B *= 2; lx = nx; lmn = nmn; lmx = nmx;
    levels.push({ B, x: nx, mn: nmn, mx: nmx });
  }
  PYR.set(y, { x, levels });
  return levels;
}

// Máximo de cada serie, calculado una sola vez (antes se recorrían todos los puntos de todas las
// series en cada evento de rueda o arrastre: con 300 espectros, ~6 millones por evento).
const YMAX = new WeakMap();
function seriesMax(y) {
  let m = YMAX.get(y);
  if (m === undefined) { m = 0; for (let i = 0; i < y.length; i++) if (y[i] > m) m = y[i]; YMAX.set(y, m); }
  return m;
}

// Máximo de la serie entre x0 y x1; con muchos puntos usa un nivel de la pirámide (≤ ~1000 bloques).
function visibleMax(x, y, x0, x1) {
  let lx = x, ly = y, a = lowerBound(x, x0) - 1, b = lowerBound(x, x1);
  if (b - a > 1024) {
    for (const lv of pyramid(x, y)) {
      lx = lv.x; ly = lv.mx; a = lowerBound(lx, x0) - 1; b = lowerBound(lx, x1);
      if (b - a <= 1024) break;
    }
  }
  let m = 0;
  for (let i = Math.max(0, a), e = Math.min(ly.length - 1, b); i <= e; i++) if (ly[i] > m) m = ly[i];
  return m;
}

function lowerBound(a, v) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; } return lo; }

export function pickTickStep(span) {              // igual que MainWindow._pick_tick_step
  if (span >= 17000) return 2000;
  const cands = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
  let best = cands[0], score = Infinity;
  for (const c of cands) { const s = Math.abs(span / c - 7); if (s < score) { score = s; best = c; } }
  if (span / best < 2) {
    for (const c of [1, 2, 5, 10, 20]) { if (span / c <= 12) { best = c; break; } }
  }
  return best;
}

// Marcas del eje Y como AxisItem.tickSpacing de pyqtgraph: niveles de 1, 2 y 10 × potencia de 10.
// Devuelve [paso con texto, paso de marcas menores].
function yTickSteps(span, sizePx) {
  const optimal = span / Math.max(2, Math.log(Math.max(sizePx, 1)));
  const u = Math.pow(10, Math.floor(Math.log10(optimal)));
  const iv = [u, 2 * u, 10 * u, 20 * u, 100 * u];
  let k = 0;
  while (iv[k + 1] <= optimal) k++;
  const minSp = Math.min(sizePx / 20, 30);
  const fine = span / iv[k] <= sizePx / minSp;            // ¿entra el nivel más fino?
  const labelled = fine && sizePx / (span / iv[k]) >= 22 ? iv[k] : iv[k + 1];
  return [labelled, fine ? iv[k] : iv[k + 1] / 2];
}

// "%g" de Python (6 cifras significativas, exponente con al menos dos dígitos)
function pyG(v) {
  if (v === 0) return "0";
  const e = Math.floor(Math.log10(Math.abs(Number(v.toPrecision(6)))));
  if (e < -4 || e >= 6) {
    const [m, ex] = v.toExponential(5).split("e");
    const n = Number(ex);
    return `${m.replace(/\.?0+$/, "")}e${n < 0 ? "-" : "+"}${String(Math.abs(n)).padStart(2, "0")}`;
  }
  return String(Number(v.toPrecision(6)));
}

// Texto de cada marca como AxisItem.tickStrings: %g si |v| ≥ 10000 o < 0,001; si no, los decimales del paso.
function fmtTick(v, step) {
  const a = Math.abs(v);
  if (a !== 0 && (a < 0.001 || a >= 10000)) return pyG(v);
  return v.toFixed(Math.min(8, Math.max(0, Math.ceil(-Math.log10(step)))));
}

function clampAxis(a0, a1, lo, hi, minR, maxR) {    // ViewBox.setLimits: rango mín/máx y bordes
  let span = a1 - a0;
  const maxSpan = Math.min(maxR, hi - lo);
  if (span > maxSpan) { const c = (a0 + a1) / 2; span = maxSpan; a0 = c - span / 2; a1 = c + span / 2; }
  if (span < minR) { const c = (a0 + a1) / 2; span = minR; a0 = c - span / 2; a1 = c + span / 2; }
  if (a0 < lo) { a1 += lo - a0; a0 = lo; }
  if (a1 > hi) { a0 -= a1 - hi; a1 = hi; }
  return [a0, a1];
}

const fmtNum = v => Math.abs(v) >= 100 ? v.toFixed(2) : v.toPrecision(4);

// Igual que MainWindow._visible_peak_labels: con más zoom, más etiquetas; nunca dos encimadas.
// Los picos agregados a mano (always) siempre llevan etiqueta.
function visiblePeakLabels(peaks, v, max = 220, always = []) {
  const xspan = Math.max(Math.abs(v.x1 - v.x0), 1e-6), yspan = Math.max(Math.abs(v.y1 - v.y0), 1e-6);
  const dx = Math.max(30, xspan * 0.028), dy = Math.max(0.02, yspan * 0.06);
  const inView = p => p[0] >= v.x0 && p[0] <= v.x1 && p[1] >= v.y0 && p[1] <= v.y1;
  const cands = peaks.filter(inView).sort((a, b) => b[1] - a[1]);
  const out = always.filter(inView);
  for (const p of cands) {
    if (out.length >= max) break;
    if (!out.some(q => Math.abs(p[0] - q[0]) < dx && Math.abs(p[1] - q[1]) < dy)) out.push(p);
  }
  return out;
}

export class SpectrumPlot {
  constructor(host) {
    this.host = host;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "plot-canvas";
    host.appendChild(this.canvas);
    this.overlay = document.createElement("canvas");     // cursor y rectángulo: sin redibujar espectros
    this.overlay.className = "plot-overlay";
    host.appendChild(this.overlay);
    this.octx = this.overlay.getContext("2d");
    this.readout = document.createElement("div");
    this.readout.className = "plot-readout";
    this.readout.hidden = true;
    host.appendChild(this.readout);
    this.ctx = this.canvas.getContext("2d");
    this.series = [];
    this.activeId = null;
    this.sticks = false;
    this.tiedOpts = { lines: true, spectrum: true, opacity: 40 };   // Tied en RAW (opciones del botón)
    this.view = { x0: 2000, x1: 20000, y0: 0, y1: 1 };
    this.annotations = { peaks: null, markers: [], dots: [], crosses: [], pending: null, lines: [] };
    this.onViewChange = null;   // (view, byUser)
    this.onClick = null;        // ({x, y})
    this.onDeleteMarker = null; // (índice) — clic derecho sobre una etiqueta
    this._markerRects = [];
    this._hover = null;
    this._raf = 0;
    this._oraf = 0;
    this._ml = M.l;             // margen izquierdo real (según el ancho de las marcas del eje Y)
    this._bindEvents();
    new ResizeObserver(() => this._resize()).observe(host);
    this._resize();
  }

  // ---------- datos y vista ----------
  setSeries(list) { this.series = list; this.requestDraw(); }
  setActive(id) { this.activeId = id; this.requestDraw(); }
  setSticks(on) { this.sticks = !!on; this.requestDraw(); }
  setTiedOpts(o) { Object.assign(this.tiedOpts, o); this.requestDraw(); }
  setAnnotations(a) { Object.assign(this.annotations, a); this.requestDraw(); }
  getView() { return Object.assign({}, this.view); }

  setView(v, byUser = false) {
    let { x0, x1, y0, y1 } = v;
    const lim = this._limits();
    if (lim) {
      [x0, x1] = clampAxis(x0, x1, lim.x0, lim.x1, lim.minX, lim.maxX);
      [y0, y1] = clampAxis(y0, y1, 0, lim.y1, lim.minY, lim.maxY);
    } else {
      if (y0 < 0) { y1 -= y0; y0 = 0; }
    }
    if (!(x1 > x0)) x1 = x0 + 1;
    if (!(y1 > y0)) y1 = y0 + 1;
    this.view = { x0, x1, y0, y1 };
    if (this.onViewChange) this.onViewChange(this.getView(), byUser);
    this.requestDraw();
  }

  _extent() {
    let xmin = Infinity, xmax = -Infinity, ymax = 0;
    for (const it of this.series) {
      if (!it.x.length) continue;
      xmin = Math.min(xmin, it.x[0]); xmax = Math.max(xmax, it.x[it.x.length - 1]);
      ymax = Math.max(ymax, seriesMax(it.y));
    }
    const types = new Set(this.series.map(it => it.fileType));
    return { xmin, xmax, ymax, peaklist: types.size === 1 && PEAKLIST_TYPES.has([...types][0]) };
  }

  defaultView() {                                   // igual que _default_xrange_for_plotted + _apply_view_limits
    if (!this.series.length) return { x0: 2000, x1: 20000, y0: 0, y1: 1 };
    const { xmin, xmax, ymax, peaklist } = this._extent();
    let x0 = xmin, x1 = xmax;
    if (peaklist) {
      const inBand = this.series.some(it => { const i = lowerBound(it.x, 2000); return i < it.x.length && it.x[i] <= 20000; });
      if (inBand) { x0 = 2000; x1 = 20000; }
    }
    return { x0, x1, y0: 0, y1: ymax < 1e-6 ? 1 : ymax * 1.05 };
  }

  resetView(byUser = true) { this.setView(this.defaultView(), byUser); }

  _visibleYTop(x0, x1) {
    let ymax = 0;
    for (const it of this.series) if (it.x.length) ymax = Math.max(ymax, visibleMax(it.x, it.y, x0, x1));
    return ymax > 0 ? ymax * 1.05 : 1;
  }

  // Misma zona de m/z, con el eje Y ajustado a lo que se ve (tras preprocesar cambia la escala).
  fitY(byUser = false) {
    const { x0, x1 } = this.view;
    this.setView({ x0, x1, y0: 0, y1: this._visibleYTop(x0, x1) }, byUser);
  }

  // Límites de la vista como MainWindow._apply_view_limits (ViewBox.setLimits)
  _limits() {
    if (!this.series.length) return null;
    const { xmin, xmax, ymax, peaklist } = this._extent();
    if (!(xmax > xmin)) return null;
    const deg = ymax < 1e-6;
    const y = { y1: deg ? 1 : ymax * 1.2, minY: deg ? 0.5 : ymax * 1e-4 };
    if (peaklist) return { x0: 0, x1: 22000, minX: 40, maxX: 20000, ...y, maxY: deg ? 10 : ymax * 3 };
    const xr = Math.max(xmax - xmin, 1), pad = xr * 0.05;
    return { x0: Math.max(0, xmin - pad), x1: xmax + pad, minX: Math.max(20, xr * 1e-4), maxX: Math.max(xr * 1.2, 5000),
             ...y, maxY: deg ? 10 : ymax * 1.8 };
  }

  // Zoom de pyqtgraph (ViewBox.scaleBy): factor sx/sy alrededor de un punto en coordenadas de datos.
  _scaleBy(sx, sy, cx, cy) {
    const v = this.view;
    this.setView({ x0: cx + (v.x0 - cx) * sx, x1: cx + (v.x1 - cx) * sx,
                   y0: cy + (v.y0 - cy) * sy, y1: cy + (v.y1 - cy) * sy }, true);
  }

  nearest(id, xq) {
    const s = this.series.find(it => it.id === id);
    if (!s || !s.x.length) return null;
    let i = lowerBound(s.x, xq);
    if (i >= s.x.length) i = s.x.length - 1;
    if (i > 0 && Math.abs(s.x[i - 1] - xq) < Math.abs(s.x[i] - xq)) i--;
    return { i, x: s.x[i], y: s.y[i] };
  }

  // Ápice del pico sobre el que se hizo clic (MainWindow._peak_apex_index): sube por la curva suavizada
  // con 5 puntos dentro de ±0,3 % del m/z y toma el máximo real a ±3 puntos de donde llegó.
  apex(id, xq, frac = 0.003) {
    const s = this.series.find(it => it.id === id);
    const nb = this.nearest(id, xq);
    if (!s || !nb) return null;
    const x = s.x, y = s.y, n = x.length, i = nb.i;
    const lo = Math.min(i, lowerBound(x, x[i] * (1 - frac))), hi = Math.max(i, Math.min(n - 1, lowerBound(x, x[i] * (1 + frac) + 1e-9) - 1));
    const m = hi - lo + 1, k = Math.min(5, m), off = Math.floor((k - 1) / 2), ys = new Float64Array(m);
    for (let a = 0; a < m; a++) {                    // np.convolve(seg, ones(k)/k, "same")
      let acc = 0;
      for (let b = a + off - k + 1; b <= a + off; b++) if (b >= 0 && b < m) acc += y[lo + b];
      ys[a] = acc / k;
    }
    let j = i - lo;
    for (;;) {
      let best = j;
      if (j - 1 >= 0 && ys[j - 1] > ys[best]) best = j - 1;
      if (j + 1 < m && ys[j + 1] > ys[best]) best = j + 1;
      if (best === j) break;
      j = best;
    }
    let bi = Math.max(0, j - 3);
    for (let a = Math.max(0, j - 3); a <= Math.min(m - 1, j + 3); a++) if (y[lo + a] > y[lo + bi]) bi = a;
    return { i: lo + bi, x: x[lo + bi], y: y[lo + bi] };
  }

  // ---------- dibujo ----------
  requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._draw(); this._drawOverlay(); });
  }

  _resize() {
    const r = this.host.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(100, r.width); this.h = Math.max(120, r.height);
    this.canvas.width = Math.round(this.w * dpr); this.canvas.height = Math.round(this.h * dpr);
    this.canvas.style.width = this.w + "px"; this.canvas.style.height = this.h + "px";
    this.overlay.width = this.canvas.width; this.overlay.height = this.canvas.height;
    this.overlay.style.width = this.w + "px"; this.overlay.style.height = this.h + "px";
    this.dpr = dpr;
    this._draw();
    this._drawOverlay();
  }

  _theme() {
    const cs = getComputedStyle(this.host);
    const v = n => cs.getPropertyValue(n).trim();
    return { bg: v("--plot-bg") || "#fff", axis: v("--plot-axis") || "#7f8b97", text: v("--plot-text") || "#0f2235" };
  }

  _draw() {
    const { ctx, w, h, dpr, view } = this;
    if (!ctx) return;
    const th = this._theme();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = th.bg; ctx.fillRect(0, 0, w, h);
    // pyqtgraph dibuja con plumas «cosméticas» de 1: un píxel físico de la pantalla, no uno lógico
    // (en pantallas Retina, medio píxel CSS). Las posiciones se alinean al centro del píxel físico.
    const lw = 1 / dpr, snap = v => (Math.floor(v * dpr) + 0.5) / dpr;
    this._lw = lw; this._snap = snap;
    // eje Y primero: su ancho de texto fija el margen izquierdo (autoExpandTextSpace de pyqtgraph)
    const ph = h - M.t - M.b;
    const [yl, yminor] = yTickSteps(view.y1 - view.y0, ph);
    ctx.font = TICK_FONT;
    const yLabels = [];
    let tw = 0;
    for (let v = Math.ceil(view.y0 / yl - 1e-9) * yl; v <= view.y1 + yl * 1e-9; v += yl) {
      const t = fmtTick(Math.abs(v) < yl * 1e-9 ? 0 : v, yl);
      yLabels.push([v, t]); tw = Math.max(tw, ctx.measureText(t).width);
    }
    const ML = this._ml = Math.max(M.l, Math.ceil(tw) + 34);
    const pw = w - ML - M.r;
    const sx = pw / (view.x1 - view.x0), sy = ph / (view.y1 - view.y0);
    const X = x => ML + (x - view.x0) * sx;
    const Y = y => M.t + ph - (y - view.y0) * sy;
    this._geom = { ML, pw, ph };

    // ejes como _style_plot_widget: sin grilla, eje inferior e izquierdo finos, marcas en mono
    ctx.lineWidth = lw; ctx.strokeStyle = th.axis; ctx.fillStyle = th.text;
    const xs = pickTickStep(view.x1 - view.x0);
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    ctx.beginPath();
    for (let v = Math.ceil(view.x0 / (xs / 2)) * (xs / 2); v <= view.x1; v += xs / 2) {
      const px = snap(X(v));
      const major = Math.abs(v / xs - Math.round(v / xs)) < 1e-9;
      ctx.moveTo(px, M.t + ph); ctx.lineTo(px, M.t + ph + (major ? 5 : 3));
      if (major) ctx.fillText(xs >= 1 ? String(Math.round(v)) : v.toFixed(1), px, M.t + ph + 8);
    }
    ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let v = Math.ceil(view.y0 / yminor - 1e-9) * yminor; v <= view.y1 + yminor * 1e-9; v += yminor) {
      const py = snap(Y(v));
      const major = Math.abs(v / yl - Math.round(v / yl)) < 1e-6;
      ctx.moveTo(ML - (major ? 5 : 3), py); ctx.lineTo(ML, py);
    }
    ctx.stroke();
    for (const [v, t] of yLabels) ctx.fillText(t, ML - 8, Math.round(Y(v)) + 0.5);
    ctx.beginPath(); ctx.moveTo(snap(ML), M.t); ctx.lineTo(snap(ML), snap(M.t + ph)); ctx.lineTo(ML + pw, snap(M.t + ph)); ctx.stroke();
    ctx.font = LABEL_FONT; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
    ctx.fillText("m/z", ML + pw / 2, h - 4);
    ctx.save(); ctx.translate(12, M.t + ph / 2); ctx.rotate(-Math.PI / 2); ctx.textBaseline = "middle";
    ctx.fillText("Intensidad", 0, 0); ctx.restore();

    // curvas
    ctx.save();
    ctx.beginPath(); ctx.rect(ML, M.t, pw, ph); ctx.clip();
    const ordered = this.series.filter(s => s.id !== this.activeId);
    const act = this.series.find(s => s.id === this.activeId);
    if (act) ordered.push(act);
    for (const s of ordered) this._drawSeries(s, X, Y, pw);

    // anotaciones: etiquetas de picos del espectro activo, marcadores de clic, puntos de picos
    const { peaks, markers, dots, crosses, pending, lines } = this.annotations;
    // picos agregados a mano: línea en el centro (ápice) del pico, pluma de 1,5 como en la app
    for (const ln of lines || []) {
      if (ln.x < view.x0 || ln.x > view.x1) continue;
      const px = snap(X(ln.x));
      ctx.strokeStyle = ln.color; ctx.lineWidth = 1.5 * lw;
      ctx.beginPath(); ctx.moveTo(px, Y(0)); ctx.lineTo(px, Y(ln.y)); ctx.stroke();
      if (ln.label) {
        ctx.fillStyle = ln.color; ctx.font = "600 11px Inter, system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
        ctx.fillText(ln.x.toFixed(2), px, Y(ln.y) - 9);
      }
    }
    if (peaks && peaks.list.length) {
      ctx.font = "600 9px 'JetBrains Mono', ui-monospace, monospace"; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.fillStyle = peaks.color || th.text;
      for (const [mz, it] of visiblePeakLabels(peaks.list, view, 220, peaks.always || [])) ctx.fillText(mz.toFixed(2), X(mz), Y(it) - 3);
    }
    for (const d of dots) {
      ctx.fillStyle = d.color; ctx.beginPath(); ctx.arc(X(d.x), Y(d.y), 3.5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.lineWidth = 2.4; ctx.strokeStyle = "#e0303a";
    for (const c of crosses) {
      const px = X(c.x), py = Y(c.y);
      ctx.beginPath(); ctx.moveTo(px - 6, py - 6); ctx.lineTo(px + 6, py + 6); ctx.moveTo(px + 6, py - 6); ctx.lineTo(px - 6, py + 6); ctx.stroke();
    }
    ctx.lineWidth = 1;
    if (pending) {
      const px = X(pending.x), py = Y(pending.y);
      ctx.strokeStyle = "#D9A441"; ctx.lineWidth = 1.5 * lw; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(snap(px), Y(0)); ctx.lineTo(snap(px), py); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = "#D9A441"; ctx.strokeStyle = "#111"; ctx.beginPath(); ctx.arc(px, py, 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.font = "700 11px 'JetBrains Mono', monospace"; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      ctx.fillText(pending.x.toFixed(2), px, py - 9);
    }
    // marcadores de clic (_draw_main_markers): trazo punteado hacia arriba y m/z + intensidad
    const up = Math.max((view.y1 - view.y0) * 0.10, 0);
    this._markerRects = [];
    for (const [k, mk] of markers.entries()) {
      const px = X(mk.x), py = Y(mk.y), top = Y(mk.y + up);
      ctx.strokeStyle = mk.color; ctx.lineWidth = 1.2; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px, top); ctx.stroke(); ctx.setLineDash([]); ctx.lineWidth = 1;
      ctx.fillStyle = mk.color; ctx.font = "700 11px Inter, system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      const t1 = `I: ${fmtNum(mk.y)}`, t2 = `m/z ${mk.x.toFixed(2)}`;
      ctx.fillText(t1, px, top - 2);
      ctx.fillText(t2, px, top - 16);
      const tw = Math.max(ctx.measureText(t1).width, ctx.measureText(t2).width);
      this._markerRects.push({ k, x0: px - tw / 2 - 4, x1: px + tw / 2 + 4, y0: top - 32, y1: py + 2 });
    }
    ctx.restore();
  }

  _drawOverlay() {
    const { octx: ctx, w, h, dpr } = this;
    if (!ctx || !this._geom) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!this._hover) return;
    const { ML, pw, ph } = this._geom, v = this.view;
    const X = x => ML + (x - v.x0) * pw / (v.x1 - v.x0), Y = y => M.t + ph - (y - v.y0) * ph / (v.y1 - v.y0);
    const { x, y, color } = this._hover;
    if (x < v.x0 || x > v.x1) return;
    const th = this._theme();
    const px = (Math.floor(X(x) * dpr) + 0.5) / dpr;
    ctx.strokeStyle = th.axis; ctx.globalAlpha = 0.6; ctx.setLineDash([2, 3]); ctx.lineWidth = 1 / dpr;
    ctx.beginPath(); ctx.moveTo(px, M.t); ctx.lineTo(px, M.t + ph); ctx.stroke();
    ctx.setLineDash([]); ctx.globalAlpha = 1;
    if (y >= v.y0 && y <= v.y1) {
      ctx.fillStyle = color; ctx.strokeStyle = th.bg; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(X(x), Y(y), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
  }

  _requestOverlay() {
    if (this._oraf) return;
    this._oraf = requestAnimationFrame(() => { this._oraf = 0; this._drawOverlay(); });
  }

  _drawSeries(s, X, Y, pw) {
    const { ctx, view } = this;
    const x = s.x, y = s.y, n = x.length;
    if (!n) return;
    if (this.sticks && s.tied) {
      // Tied en RAW (como _plot_curve de la app): espectro con transparencia y una línea en el ápice de
      // cada pico detectado, del color del espectro; punteada si el pico es dudoso (prominencia < 0,3)
      const o = this.tiedOpts, t = s.tied;
      if (o.spectrum) {
        ctx.save(); ctx.globalAlpha = o.opacity / 100;
        this._drawSeries(Object.assign({}, s, { tied: null }), X, Y, pw);
        ctx.restore();
      }
      if (o.lines) {
        const base = Y(0);
        ctx.save(); ctx.strokeStyle = s.color; ctx.lineWidth = 2 * this._lw;   // pluma de 2 (cosmética)
        for (const clear of [1, 0]) {
          ctx.setLineDash(clear ? [] : [6, 4]);
          ctx.beginPath();
          for (let k = 0; k < t.mz.length; k++) {
            if (t.clear[k] !== clear || t.mz[k] < view.x0 || t.mz[k] > view.x1) continue;
            const px = this._snap(X(t.mz[k]));
            ctx.moveTo(px, base); ctx.lineTo(px, Y(t.y[k]));
          }
          ctx.stroke();
        }
        ctx.restore();
      }
      return;
    }
    let i0 = Math.max(0, lowerBound(x, view.x0) - 1);
    let i1 = Math.min(n - 1, lowerBound(x, view.x1));
    ctx.strokeStyle = s.color; ctx.lineWidth = this._lw; ctx.lineJoin = "miter";
    ctx.beginPath();
    if (this.sticks && s.peaklist) {
      const base = Y(0);
      for (let i = i0; i <= i1; i++) { const px = this._snap(X(x[i])); ctx.moveTo(px, base); ctx.lineTo(px, Y(y[i])); }
      ctx.stroke();
      return;
    }
    const count = i1 - i0 + 1;
    if (count <= pw * (this.dpr || 1) * 2) {
      ctx.moveTo(X(x[i0]), Y(y[i0]));
      for (let i = i0 + 1; i <= i1; i++) ctx.lineTo(X(x[i]), Y(y[i]));
      ctx.stroke();
      return;
    }
    // reducción mín/máx por columna de píxel (como downsampling "peak" de pyqtgraph), desde el nivel
    // de la pirámide que deja al menos ~2 bloques por columna
    let lx = x, lmn = y, lmx = y, a = i0, b = i1;
    const dpr = this.dpr || 1, pwd = pw * dpr;      // columnas de píxel físico
    const perPx = count / pwd;
    for (const lv of pyramid(x, y)) {
      if (lv.B * 2 > perPx) break;
      lx = lv.x; lmn = lv.mn; lmx = lv.mx;
      a = Math.max(0, lowerBound(lx, view.x0) - 1); b = Math.min(lx.length - 1, lowerBound(lx, view.x1));
    }
    const x0 = view.x0, k = pwd / (view.x1 - view.x0);
    let col = Math.floor((lx[a] - x0) * k), first = lmn[a], last = lmx[a], mn = lmn[a], mx = lmx[a], started = false;
    const flush = c => {
      const px = this._geom.ML + (c + 0.5) / dpr;
      if (!started) { ctx.moveTo(px, Y(first)); started = true; } else ctx.lineTo(px, Y(first));
      ctx.lineTo(px, Y(mn)); ctx.lineTo(px, Y(mx)); ctx.lineTo(px, Y(last));
    };
    for (let i = a + 1; i <= b; i++) {
      const c = Math.floor((lx[i] - x0) * k), lo = lmn[i], hi = lmx[i];
      if (c !== col) { flush(col); col = c; first = lo; last = hi; mn = lo; mx = hi; }
      else { last = hi; if (lo < mn) mn = lo; if (hi > mx) mx = hi; }
    }
    flush(col);
    ctx.stroke();
  }

  // ---------- interacción ----------
  _toData(ev) {
    const r = this.overlay.getBoundingClientRect();
    const px = ev.clientX - r.left, py = ev.clientY - r.top;
    const ML = this._ml, pw = this.w - ML - M.r, ph = this.h - M.t - M.b;
    const { x0, x1, y0, y1 } = this.view;
    const inX = px >= ML && px <= ML + pw, inY = py >= M.t && py <= M.t + ph;
    const zone = inX && inY ? "plot" : inY && px < ML ? "y" : inX && py > M.t + ph ? "x" : null;
    return { px, py, zone, inside: zone === "plot", pw, ph,
             x: x0 + (px - ML) / pw * (x1 - x0), y: y0 + (M.t + ph - py) / ph * (y1 - y0) };
  }

  _bindEvents() {
    // Como el gráfico de la app (ViewBox de pyqtgraph en modo «pan»):
    //   rueda o deslizar dos dedos en el trackpad: zoom de m/z e intensidad alrededor del cursor;
    //     sobre el eje X o el eje Y, solo ese eje. Pellizcar no hace nada (igual que en la app).
    //   arrastrar: mover la vista (sobre un eje, solo ese eje)
    //   clic derecho y arrastrar: estirar o encoger cada eje (derecha / arriba = acercar)
    //   clic derecho sin arrastrar: menú para guardar el gráfico como imagen o volver a la vista general
    const c = this.overlay;
    let drag = null;
    c.addEventListener("contextmenu", ev => ev.preventDefault());
    c.addEventListener("pointerdown", ev => {
      if (ev.button !== 0 && ev.button !== 2) return;
      const d = this._toData(ev);
      if (!d.zone) return;
      drag = { button: ev.ctrlKey && ev.button === 0 ? 2 : ev.button, sx: ev.clientX, sy: ev.clientY,
               lx: ev.clientX, ly: ev.clientY, moved: false, d };
      c.setPointerCapture(ev.pointerId);
    });
    c.addEventListener("pointermove", ev => {
      if (!drag) { this._updateHover(ev); return; }
      if (!drag.moved) {
        if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) < 4 || !this.series.length) return;
        drag.moved = true;
        this._hover = null; this.readout.hidden = true; this._requestOverlay();
        c.classList.add("dragging");
      }
      const dx = ev.clientX - drag.lx, dy = ev.clientY - drag.ly;
      drag.lx = ev.clientX; drag.ly = ev.clientY;
      const v = this.view, zone = drag.d.zone, mx = zone !== "y", my = zone !== "x";
      const ML = this._ml, pw = this.w - ML - M.r, ph = this.h - M.t - M.b;
      if (drag.button === 0) {
        const ddx = mx ? dx / pw * (v.x1 - v.x0) : 0, ddy = my ? dy / ph * (v.y1 - v.y0) : 0;
        this.setView({ x0: v.x0 - ddx, x1: v.x1 - ddx, y0: v.y0 + ddy, y1: v.y1 + ddy }, true);
      } else {
        // ViewBox.mouseDragEvent con el botón derecho: s = 1,02^Δpx alrededor del punto donde se apretó
        const cx = v.x0 + (drag.d.px - ML) / pw * (v.x1 - v.x0), cy = v.y0 + (M.t + ph - drag.d.py) / ph * (v.y1 - v.y0);
        this._scaleBy(mx ? Math.pow(1.02, -dx) : 1, my ? Math.pow(1.02, dy) : 1, cx, cy);
      }
    });
    const end = ev => {
      if (!drag) return;
      const d = drag; drag = null;
      c.classList.remove("dragging");
      if (d.moved) return;
      if (d.button === 0 && d.d.inside && this.onClick) this.onClick({ x: d.d.x, y: d.d.y });
      else if (d.button === 2 && this.series.length) this._menu(ev);
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", () => { drag = null; c.classList.remove("dragging"); });
    c.addEventListener("pointerleave", () => {
      if (!drag && this._hover) { this._hover = null; this.readout.hidden = true; this._requestOverlay(); }
    });
    c.addEventListener("wheel", ev => {
      const d = this._toData(ev);
      if (!d.zone || !this.series.length) return;
      ev.preventDefault();
      if (ev.ctrlKey) return;            // pellizco del trackpad: en la app no hace nada (solo se evita el zoom de la página)
      // Como QGraphicsView → ViewBox.wheelEvent: se toma el desplazamiento dominante (vertical u horizontal)
      // y s = 1,02^(delta · −1/8), con delta en unidades de Qt (120 por muesca ≈ 100 px del navegador)
      const unit = ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? d.ph : 1;
      const dy = (Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY) * unit;
      if (!dy) return;
      const s = Math.pow(1.02, Math.max(-240, Math.min(240, dy)) * 0.15);
      this._scaleBy(d.zone === "y" ? 1 : s, d.zone === "x" ? 1 : s, d.x, d.y);
      this._updateHover(ev);
    }, { passive: false });
  }

  _menu(ev) {                                       // plot_tools: «Guardar gráfico como imagen…»
    let m = document.getElementById("plotMenu");
    if (!m) {
      m = document.createElement("div"); m.id = "plotMenu"; m.className = "ctx-menu"; m.hidden = true;
      document.body.appendChild(m);
      document.addEventListener("pointerdown", e => { if (!m.hidden && !m.contains(e.target)) m.hidden = true; }, true);
      document.addEventListener("keydown", e => { if (e.key === "Escape") m.hidden = true; });
    }
    const d = this._toData(ev);
    const hit = this.onDeleteMarker && this._markerRects.find(r => d.px >= r.x0 && d.px <= r.x1 && d.py >= r.y0 && d.py <= r.y1);
    m.innerHTML = (hit ? `<button data-k="del">Eliminar esta etiqueta</button><hr>` : "") +
      `<button data-k="png">Guardar gráfico como imagen (PNG)</button><button data-k="reset">Vista general</button>`;
    m.onclick = e => {
      const k = e.target.closest("button")?.dataset.k;
      if (!k) return;
      m.hidden = true;
      if (k === "png") this.savePNG();
      else if (k === "reset") this.resetView(true);
      else if (k === "del") this.onDeleteMarker(hit.k);
    };
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = `${Math.min(ev.clientX, innerWidth - r.width - 8)}px`;
    m.style.top = `${Math.min(ev.clientY, innerHeight - r.height - 8)}px`;
  }

  savePNG(name = "espectro_maldi") {
    this._draw();
    this.canvas.toBlob(b => {
      if (!b) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b); a.download = `${name}.png`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }, "image/png");
  }

  _updateHover(ev) {
    const d = this._toData(ev);
    const id = this.activeId || (this.series[0] && this.series[0].id);
    const s = this.series.find(it => it.id === id);
    if (!d.inside || !s) {
      if (this._hover) { this._hover = null; this.readout.hidden = true; this._requestOverlay(); }
      return;
    }
    const nb = this.nearest(id, d.x);
    if (!nb) return;
    if (this._hover && this._hover.x === nb.x && this._hover.color === s.color) return;
    this._hover = { x: nb.x, y: nb.y, color: s.color };
    this.readout.hidden = false;
    this.readout.innerHTML = `<span style="color:${s.color}">●</span> m/z <b>${nb.x.toFixed(2)}</b> · ` +
      `Intensidad <b>${fmtTick(nb.y, nb.y < 1 ? 1e-6 : 0.01)}</b>`;
    this._requestOverlay();
  }
}
