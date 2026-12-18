/* MALDI-ONE web — interfaz. Replica la ventana principal de MALDI-ONE: pestañas por tipo de archivo,
   etiquetado, y el gráfico con las mismas reglas (graficar/quitar, mismo tipo, conservar la zona vista). */
import { SpectrumPlot } from "./plot.js?v=20261210h";   // ?v=: al cambiar estos archivos, subir la fecha (index.html, aquí y el worker) para que el navegador no use los viejos

const TABS = [
  ["txt_vitek", "📄", "TXT VK"], ["vitek", "🔬", "RUO-IVD VK"], ["raw_vitek", "⚡", "RAW VK"],
  ["raw_bruker", "⚡", "RAW BK"], ["xml", "🗂", "XML BK"], ["mzxml", "🗂", "MZXML"], ["csv", "📑", "CSV"],
];
const PALETTE = ["#2C7BB8", "#C8553D", "#3DA77A", "#7B5EA7", "#D9A441", "#5B6B7A"];   // MainWindow._color_for
const EXTS = new Set(["txt", "csv", "mzml", "mzxml", "xml"]);
const PEAKLIST = new Set(["txt_peaklist", "csv_peaklist", "mzml_peaklist", "bruker_xml"]);
const SPLASH_MIN_MS = 2300;                                                                // fin de la intro del splash

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = {
  spectra: new Map(),                                     // uid -> espectro
  order: Object.fromEntries(TABS.map(t => [t[0], []])),   // pestaña -> [uid]
  sel: Object.fromEntries(TABS.map(t => [t[0], new Set()])),
  sort: {},                                               // pestaña -> {key, dir}
  anchor: {},
  tab: "txt_vitek",
  loadedRel: new Set(),
  plotted: [],
  active: null,
  remembered: null,
  sticks: false,
  peaks: new Map(),                                       // uid -> [{mz, y, manual}] (_auto_peak_markers)
  hiddenLabels: new Set(),                                // _hidden_peak_label_uids
  showLabels: true,                                       // _show_auto_peak_labels_main
  markers: [],                                            // clics en el gráfico (_main_markers)
};

// ---------------------------------------------------------------- worker
const worker = new Worker("worker.js?v=20261210h", { type: "module" });
let seq = 0, busy = 0;
const pending = new Map();
const t0 = performance.now();

function setBusy(d) { busy = Math.max(0, busy + d); $("busy").classList.toggle("on", busy > 0); }
function call(cmd, args, transfer) {
  return new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    setBusy(+1);
    worker.postMessage({ id, cmd, args }, transfer || []);
  });
}
worker.onmessage = e => {
  const m = e.data;
  if (m.type === "status") { $("splashStatus").textContent = m.text; $("splashBar").style.width = Math.round(m.progress * 100) + "%"; return; }
  if (m.type === "ready") { $("splashBar").style.width = "100%"; $("splashStatus").textContent = "Listo"; hideSplash(); return; }
  if (m.type === "fatal") {
    $("splashStatus").innerHTML = `<span class="splash-error">No se pudo iniciar MALDI-ONE web: ${esc(m.error)}<br>Revisá la conexión a internet y recargá la página.</span>`;
    return;
  }
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id); setBusy(-1);
  m.ok ? p.res(m.result) : p.rej(new Error(m.error));
};

// ---------------------------------------------------------------- splash
// ---------------------------------------------------------------- modo claro / oscuro
const isDark = () => document.documentElement.dataset.theme
  ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
function paintThemeBtn() {
  $("themeIc").style.setProperty("--i", `url(assets/ui/${isDark() ? "sun" : "moon"}.svg)`);
  $("themeBtn").title = isDark() ? "Pasar a modo claro" : "Pasar a modo oscuro";
}
$("themeBtn").addEventListener("click", () => {
  const t = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("mo-theme", t); } catch (e) {}
  paintThemeBtn();
  plot.requestDraw();
  if (pt.plot) pt.plot.requestDraw();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { paintThemeBtn(); plot.requestDraw(); });
paintThemeBtn();
$("splashImg").src = `assets/splash/splash-${isDark() ? "dark" : "light"}.svg`;
function hideSplash() {
  const wait = Math.max(0, SPLASH_MIN_MS - (performance.now() - t0));
  setTimeout(() => { $("splash").classList.add("out"); setTimeout(() => $("splash").remove(), 320); }, wait);
}

// ---------------------------------------------------------------- utilidades
let toastTimer = 0;
function toast(msg, ms = 4200) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function status(msg) { $("statusMsg").textContent = msg; }
function labeledName(s) {                                 // SpectrumFile.labeled_name
  const parts = [s.treatment, s.class_label].filter(Boolean);
  return parts.length ? `${s.display_name}__${parts.join("_")}` : s.display_name;
}
const shortName = n => n.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 10);   // MainWindow._short_name
const selected = () => state.order[state.tab].filter(u => state.sel[state.tab].has(u));

function updateCounts() {
  const n = state.spectra.size, p = state.plotted.length;
  $("statusCount").textContent = n ? `${n} espectro${n === 1 ? "" : "s"} · ${p} graficado${p === 1 ? "" : "s"}` : "";
}

// ---------------------------------------------------------------- pestañas y tabla
function renderTabs() {                                     // pestañas como la app: solo el nombre
  $("tabs").innerHTML = TABS.map(([k, , lb]) => {
    const n = state.order[k].length;
    return `<button class="tab${k === state.tab ? " on" : ""}" data-tab="${k}" title="${lb}${n ? ` · ${n} espectro(s)` : ""}">${lb}</button>`;
  }).join("");
  fitTabs();
  const lb = tabLabel(state.tab);
  $("tabChip").textContent = lb;                               // current_tab_chip
  $("qcApplySide").textContent = `QC (${lb}) a seleccionados`;  // _build_qc_page de la pestaña
  $("qcPointsSide").value = qcCfg[state.tab].minPoints; $("qcPeaksSide").value = qcCfg[state.tab].minPeaks;
}

function renderTable() {
  const uids = state.order[state.tab];
  const wrap = $("tableWrap");
  if (!uids.length) {
    wrap.innerHTML = `<div class="empty"><b>Sin espectros en esta pestaña</b>
      Arrastrá archivos o carpetas a la ventana, o usá <b style="display:inline">Agregar</b> en la barra.<br>
      TXT y CSV de VITEK, mzML (crudo y listas de picos), mzXML, XML Bruker y carpetas .fid de Bruker.</div>`;
    return;
  }
  const plottedSet = new Set(state.plotted);
  const sel = state.sel[state.tab];
  const qcColor = { ok: "var(--good)", warn: "var(--warnc)", bad: "var(--err)" };
  const rows = uids.map((u, i) => {
    const s = state.spectra.get(u);
    const dot = plottedSet.has(u) ? `<span class="dotc" style="background:${s.plotColor}"></span>` : "";
    const qc = s.qc ?? "", qk = qcClass(qc);
    return `<tr data-uid="${u}" class="${sel.has(u) ? "sel" : ""}">
      <td class="rn">${i + 1}</td>
      <td class="name" title="${esc(s.file_name)}">${dot}${esc(s.display_name)}</td>
      <td>${esc(s.file_type)}</td>
      <td class="edit" data-f="treatment">${esc(s.treatment)}</td>
      <td class="edit" data-f="class_label">${esc(s.class_label)}</td>
      <td class="edit" data-f="replica">${esc(s.replica)}</td>
      <td class="num">${s.peak_count ?? ""}</td>
      <td>${qk ? `<span class="qdot" style="background:${qcColor[qk]}"></span>` : ""}${esc(qc)}</td>
      <td>${esc(s.backend || "")}</td></tr>`;
  }).join("");
  const srt = state.sort[state.tab];
  const th = COLS.map(([k, lb]) => `<th data-sort="${k}"${k === "rn" ? ' class="rn"' : ""}>${lb}${srt && srt.key === k ? `<span class="arr">${srt.dir > 0 ? "▲" : "▼"}</span>` : ""}</th>`).join("");
  wrap.innerHTML = `<table class="sp"><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table>`;
}

// _fit_file_tabs: todas del mismo ancho; si un nombre no entra, la letra baja de 12,5 a 10 px antes de cortarlo
function fitTabs() {
  const tabs = [...$("tabs").children];
  for (const px of [12.5, 12, 11.5, 11, 10.5, 10]) {
    $("tabs").style.fontSize = px + "px";
    if (tabs.every(t => t.scrollWidth <= t.clientWidth)) break;
  }
}
new ResizeObserver(() => fitTabs()).observe($("tabs"));

// Columnas de _make_table (más el número de fila, que en la app es el encabezado vertical)
const COLS = [["rn", ""], ["display_name", "Nombre"], ["file_type", "Tipo"], ["treatment", "Tratamiento"],
              ["class_label", "Clase"], ["replica", "Replica"], ["peak_count", "Picos"], ["qc", "QC"], ["backend", "Backend"]];
const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });

$("tableWrap").addEventListener("click", e => {             // ordenar al tocar el encabezado (setSortingEnabled)
  const h = e.target.closest("th[data-sort]");
  if (!h || h.dataset.sort === "rn") return;
  const key = h.dataset.sort, cur = state.sort[state.tab];
  const dir = cur && cur.key === key ? -cur.dir : 1;
  state.sort[state.tab] = { key, dir };
  state.order[state.tab].sort((a, b) => dir * collator.compare(String(state.spectra.get(a)[key] ?? ""), String(state.spectra.get(b)[key] ?? "")));
  renderTable();
});

const qcClass = q => /^OK/.test(q || "") ? "ok" : /^WARN/.test(q || "") ? "warn" : /^(FAIL|ERR)/.test(q || "") ? "bad" : "";

function refreshAll() { renderTabs(); renderTable(); renderNames(); updateCounts(); }

$("tabs").addEventListener("click", e => {
  const b = e.target.closest("[data-tab]");
  if (!b) return;
  state.tab = b.dataset.tab;
  renderTabs(); renderTable();
});

$("tableWrap").addEventListener("click", e => {
  const tr = e.target.closest("tr[data-uid]");
  if (!tr || e.target.closest("input")) return;
  const u = tr.dataset.uid, sel = state.sel[state.tab], list = state.order[state.tab];
  if (e.shiftKey && state.anchor[state.tab]) {
    const a = list.indexOf(state.anchor[state.tab]), b = list.indexOf(u);
    if (!(e.metaKey || e.ctrlKey)) sel.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) sel.add(list[i]);
  } else if (e.metaKey || e.ctrlKey) {
    sel.has(u) ? sel.delete(u) : sel.add(u);
    state.anchor[state.tab] = u;
  } else {
    sel.clear(); sel.add(u); state.anchor[state.tab] = u;
  }
  paintSelection();
});

// Solo cambia el resaltado de las filas: rehacer la tabla en cada clic la hacía parpadear y, con muchas
// filas, demoraba el clic siguiente (y el doble clic para editar caía en una fila recién creada).
function paintSelection() {
  const sel = state.sel[state.tab];
  for (const tr of $("tableWrap").querySelectorAll("tr[data-uid]")) tr.classList.toggle("sel", sel.has(tr.dataset.uid));
}

// Shift/Cmd + clic: sin esto el navegador empieza a seleccionar texto entre los dos clics y las filas parpadean
$("tableWrap").addEventListener("mousedown", e => {
  if ((e.shiftKey || e.metaKey || e.ctrlKey) && e.target.closest("tr[data-uid]") && !e.target.closest("input")) e.preventDefault();
});

$("tableWrap").addEventListener("dblclick", e => {
  const td = e.target.closest("td.edit");
  if (!td) return;
  const u = td.parentElement.dataset.uid, f = td.dataset.f, s = state.spectra.get(u);
  td.innerHTML = `<input value="${esc(s[f])}">`;
  const inp = td.firstChild;
  inp.focus(); inp.select();
  let done = false;
  const commit = save => {
    if (done) return; done = true;
    if (save) { s[f] = inp.value.trim(); if (state.plotted.includes(u)) renderNames(); }
    renderTable();
  };
  inp.addEventListener("keydown", ev => { if (ev.key === "Enter") commit(true); if (ev.key === "Escape") commit(false); });
  inp.addEventListener("blur", () => commit(true));
});

$("lbApply").addEventListener("click", () => {
  const uids = selected();
  if (!uids.length) { toast("Seleccioná espectros en la tabla para etiquetarlos."); return; }
  const t = $("lbTreat").value.trim().toUpperCase(), c = $("lbClass").value.trim().toUpperCase(), r = $("lbRep").value.trim();
  if (!t && !c && !r) { toast("Escribí al menos un tratamiento, clase o réplica."); return; }
  for (const u of uids) {
    const s = state.spectra.get(u);
    if (t) s.treatment = t;
    if (c) s.class_label = c;
    if (r) s.replica = r;
  }
  status(`Etiquetados ${uids.length} espectro(s).`);
  renderTable(); renderNames();
});

// ---------------------------------------------------------------- carga de archivos
function extOf(name) { const i = name.lastIndexOf("."); return i < 0 ? "" : name.slice(i + 1).toLowerCase(); }

async function intake(items) {
  items = items.filter(it => !it.rel.split("/").some(seg => seg.startsWith(".")));
  // Carpeta Bruker = carpeta que contiene un archivo "fid" (como _collect_supported_paths de la app):
  // se toma entera y no se buscan otros espectros adentro (sus XML internos no son espectros).
  const fidDirs = new Set();
  for (const it of items) {
    const segs = it.rel.split("/");
    if (segs[segs.length - 1] === "fid" && segs.length > 1) fidDirs.add(segs.slice(0, -1).join("/"));
  }
  const fidOf = rel => {
    const segs = rel.split("/");
    for (let k = segs.length - 1; k > 0; k--) { const d = segs.slice(0, k).join("/"); if (fidDirs.has(d)) return d; }
    return null;
  };
  const groups = new Map();
  let ignored = 0;
  for (const it of items) {
    const fd = fidOf(it.rel);
    if (fd) {
      if (!groups.has(fd)) groups.set(fd, { rel: fd, kind: "fid", files: [] });
      groups.get(fd).files.push(it);
    } else if (EXTS.has(extOf(it.rel))) {
      groups.set(it.rel, { rel: it.rel, kind: "file", files: [it] });
    } else ignored++;
  }
  let list = [...groups.values()].sort((a, b) => a.rel.toLowerCase().localeCompare(b.rel.toLowerCase()));
  const dup = list.filter(g => state.loadedRel.has(g.rel)).length;
  list = list.filter(g => !state.loadedRel.has(g.rel));
  if (!list.length) {
    toast(dup ? `${dup} archivo(s) ya estaban cargados.` : "No hay espectros en lo que soltaste (TXT, CSV, mzML, mzXML, XML o carpetas .fid).");
    return;
  }
  const errors = [];
  let added = 0, firstTab = null;
  const CHUNK = 24;
  for (let i = 0; i < list.length; i += CHUNK) {
    const chunk = list.slice(i, i + CHUNK);
    status(`Leyendo espectros… ${Math.min(i + CHUNK, list.length)} de ${list.length}`);
    const files = [], transfer = [];
    for (const g of chunk) {
      state.loadedRel.add(g.rel);
      for (const it of g.files) {
        const buf = await it.file.arrayBuffer();
        files.push({ rel: it.rel, buf }); transfer.push(buf);
      }
    }
    let recs;
    try {
      recs = await call("load", { files, groups: chunk.map(g => ({ rel: g.rel, kind: g.kind })) }, transfer);
    } catch (err) {
      for (const g of chunk) { state.loadedRel.delete(g.rel); errors.push(`${g.rel}: ${err.message}`); }
      continue;
    }
    for (const r of recs) {
      const rel = (r.src || "").replace(/^\/data\/b\d+\//, "");
      if (r.error) { state.loadedRel.delete(rel); errors.push(`${r.file_name}: ${r.error}`); console.warn(r.trace); continue; }
      const s = Object.assign(r, { rel, x: r.mz, color: "", plotColor: "", qc: "",
                                   peak_count: PEAKLIST.has(r.file_type) ? r.n : null });   // count_peaks
      delete r.mz;
      state.spectra.set(s.uid, s);
      state.order[s.tab].push(s.uid);
      firstTab = firstTab || s.tab;
      added++;
    }
    renderTabs(); updateCounts();
  }
  if (firstTab && !state.order[state.tab].length) state.tab = firstTab;
  refreshAll();
  const parts = [`${added} espectro(s) cargado(s)`];
  if (dup) parts.push(`${dup} ya estaban`);
  if (ignored) parts.push(`${ignored} archivo(s) ignorados`);
  status(parts.join(" · ") + ".");
  if (errors.length) {
    toast(`No se pudieron leer ${errors.length} archivo(s): ${errors.slice(0, 3).join(" · ")}${errors.length > 3 ? " …" : ""}`, 8000);
    console.warn("Errores de lectura:", errors);
  }
}

$("inFiles").addEventListener("change", e => { intake([...e.target.files].map(f => ({ rel: f.name, file: f }))); e.target.value = ""; });
$("inFolder").addEventListener("change", e => {
  intake([...e.target.files].map(f => ({ rel: f.webkitRelativePath || f.name, file: f }))); e.target.value = "";
});

async function walkEntry(entry, out) {
  if (entry.isFile) {
    await new Promise(res => entry.file(f => { out.push({ rel: entry.fullPath.replace(/^\//, ""), file: f }); res(); }, res));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise(res => reader.readEntries(res, () => res([])));
      for (const en of batch) await walkEntry(en, out);
    } while (batch.length);
  }
}
let dragDepth = 0;
addEventListener("dragenter", e => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { dragDepth++; $("dropzone").hidden = false; } });
addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $("dropzone").hidden = true; });
addEventListener("dragover", e => e.preventDefault());
addEventListener("drop", async e => {
  e.preventDefault(); dragDepth = 0; $("dropzone").hidden = true;
  const out = [];
  const entries = [...(e.dataTransfer.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) for (const en of entries) await walkEntry(en, out);
  else for (const f of e.dataTransfer.files) out.push({ rel: f.name, file: f });
  intake(out);
});

// ---------------------------------------------------------------- gráfico
const plot = new SpectrumPlot($("plotHost"));
plot.onViewChange = (v, byUser) => { if (byUser && state.plotted.length) state.remembered = v; };

function renderNames() {                                 // _update_colored_plot_title
  $("names").innerHTML = state.plotted.map(u => {
    const s = state.spectra.get(u);
    const has = !!(state.peaks.get(u) || []).length, hidden = has && state.hiddenLabels.has(u);
    const cls = u === state.active ? "on" : hidden ? "off" : "";
    const tip = hidden ? " [picos ocultos]" : has ? " [picos visibles — click para ocultar]" : "";
    return `<a data-uid="${u}" class="${cls}" title="${esc(labeledName(s) + tip)}"><i style="color:${s.plotColor}">●</i>${esc(shortName(labeledName(s)))}</a>`;
  }).join("");
}
$("names").addEventListener("click", e => {               // _on_plot_name_clicked
  const a = e.target.closest("a[data-uid]");
  if (!a) return;
  const u = a.dataset.uid, wasActive = u === state.active;
  state.active = u;
  if (wasActive && (state.peaks.get(u) || []).length) {
    state.hiddenLabels.has(u) ? state.hiddenLabels.delete(u) : state.hiddenLabels.add(u);
  }
  plot.setActive(u);
  renderNames(); updateAnnotations();
});

function updateAnnotations() {                            // _draw_auto_peak_markers + _draw_main_markers
  const u = state.active, list = state.peaks.get(u);
  const show = state.showLabels && u && list && list.length && !state.hiddenLabels.has(u);
  const plotted = new Set(state.plotted);
  state.markers = state.markers.filter(m => plotted.has(m.uid));
  const man = show ? list.filter(p => p.manual) : [];
  const col = u && state.spectra.get(u) ? state.spectra.get(u).plotColor : "";
  plot.setAnnotations({
    peaks: show ? { list: list.map(p => [p.mz, p.y]), color: col, always: man.map(p => [p.mz, p.y]) } : null,
    lines: man.map(p => ({ x: p.mz, y: p.y, color: col })),          // línea en el centro de cada pico manual
    markers: state.markers,
  });
}

plot.onClick = ({ x }) => {                               // _on_plot_mouse_clicked
  if (!state.plotted.length) return;
  const pool = state.plotted.includes(state.active) ? [state.active] : state.plotted;
  let best = null;
  for (const u of pool) {
    const n = plot.nearest(u, x);
    if (n && (!best || Math.abs(n.x - x) < best.dx)) best = { dx: Math.abs(n.x - x), uid: u, x: n.x, y: n.y };
  }
  if (!best) return;
  // _toggle_main_marker: clic en un pico agrega la etiqueta; si ya estaba etiquetado, la quita
  const k = state.markers.findIndex(m => m.uid === best.uid && m.x === best.x);
  if (k >= 0) state.markers.splice(k, 1);
  else {
    state.markers.push({ uid: best.uid, x: best.x, y: best.y, color: state.spectra.get(best.uid).plotColor });
    state.markers = state.markers.slice(-10);
  }
  updateAnnotations();
};
plot.onDeleteMarker = k => { state.markers.splice(k, 1); updateAnnotations(); };   // clic derecho sobre una etiqueta

function syncPlot(viewMode) {
  const series = state.plotted.map(u => {
    const s = state.spectra.get(u);
    return { id: u, x: s.px || s.x, y: s.py || s.y, color: s.plotColor, fileType: s.file_type, peaklist: PEAKLIST.has(s.file_type),
             tied: state.sticks && tiedReady(s) && s.tiedKey === tiedKey(s) ? s.tied : null };
  });
  const before = plot.getView();
  plot.setSeries(series);
  if (!state.plotted.includes(state.active)) state.active = state.plotted[0] || null;
  plot.setActive(state.active);
  if (!series.length) plot.setView({ x0: 2000, x1: 20000, y0: 0, y1: 1 });
  else if (viewMode === "keep") plot.setView(before);
  else if (state.remembered) plot.setView(state.remembered);
  else plot.resetView(false);
  $("plotEmpty").hidden = series.length > 0;
  renderNames(); renderTable(); updateCounts(); updateAnnotations();
  if (state.sticks) ensureTied();
}

function plotSelected() {                                  // MainWindow.plot_selected
  const uids = selected();
  if (!uids.length) { toast("Seleccioná espectros en la tabla para graficarlos."); return; }
  if (uids.length > 40 && !confirm(`Vas a graficar ${uids.length} espectros. ¿Continuar?`)) return;
  const types = new Set(uids.map(u => state.spectra.get(u).file_type));
  if (types.size > 1) { toast("Solo se pueden graficar archivos del mismo tipo."); return; }
  const selType = [...types][0];
  const curTypes = new Set(state.plotted.map(u => state.spectra.get(u).file_type));
  if (curTypes.size && !curTypes.has(selType)) state.plotted = [];
  const cur = new Set(state.plotted);
  const list = state.order[state.tab];
  if (uids.every(u => cur.has(u))) {
    const rm = new Set(uids);
    state.plotted = state.plotted.filter(u => !rm.has(u));
  } else {
    for (const u of uids) {
      if (cur.has(u)) continue;
      const s = state.spectra.get(u);
      s.plotColor = s.color || PALETTE[list.indexOf(u) % PALETTE.length];
      state.plotted.push(u);
    }
  }
  const had = cur.size > 0 && state.plotted.some(u => cur.has(u));
  syncPlot(had ? "keep" : "restore");
  if (had) {
    const v = plot.getView();
    const fresh = uids.filter(u => !cur.has(u)).map(u => state.spectra.get(u)).filter(s => s.x.length);
    if (fresh.length && (Math.min(...fresh.map(s => s.x[0])) > v.x1 || Math.max(...fresh.map(s => s.x[s.x.length - 1])) < v.x0)) {
      status("El espectro agregado queda fuera de la zona que estás viendo — usá ⊡ para volver a la vista general.");
    }
  }
}

function clearPlot() { state.plotted = []; syncPlot("restore"); }

async function removeSelected() {
  const uids = selected();
  if (!uids.length) { toast("Seleccioná espectros para quitarlos."); return; }
  const rm = new Set(uids);
  for (const u of uids) {
    state.loadedRel.delete(state.spectra.get(u).rel); state.spectra.delete(u);
    state.peaks.delete(u); state.hiddenLabels.delete(u);
  }
  state.order[state.tab] = state.order[state.tab].filter(u => !rm.has(u));
  state.sel[state.tab].clear();
  const wasPlotted = state.plotted.some(u => rm.has(u));
  state.plotted = state.plotted.filter(u => !rm.has(u));
  if (wasPlotted) syncPlot("keep"); else refreshAll();
  renderTabs();
  status(`Se quitaron ${uids.length} espectro(s).`);
  call("forget", { uids }).catch(() => {});
}

function selectAll() {
  const sel = state.sel[state.tab], list = state.order[state.tab];
  if (list.length && sel.size === list.length) sel.clear(); else list.forEach(u => sel.add(u));
  paintSelection();
}

// El clic llega directo al selector nativo (ver .color-btn): antes de que se abra se carga el color actual
$("inColor").addEventListener("click", e => {
  const sel = selected();
  if (!sel.length) { e.preventDefault(); toast("Seleccioná espectros para cambiarles el color."); return; }
  const s = state.spectra.get(sel[0]);
  e.currentTarget.value = s.color || s.plotColor || PALETTE[state.order[state.tab].indexOf(sel[0]) % PALETTE.length];
});
$("inColor").addEventListener("input", e => {
  const c = e.target.value;
  for (const u of selected()) { const s = state.spectra.get(u); s.color = c; s.plotColor = c; }
  syncPlot("keep");
});

// ---------------------------------------------------------------- preprocesamiento
// Como preprocess_selected / normalize_selected: cada paso se aplica sobre lo ya procesado.
const PREPROC_TABS = new Set(["raw_vitek", "raw_bruker", "mzxml"]);
const PREPROC_RAW = { do_smooth: true, window: 9, poly: 2, baseline: "SNIP", baseline_window: 101, baseline_iterations: 80 };
const preCfg = {                                           // _ensure_preprocess_cfg_defaults
  raw_vitek: { ...PREPROC_RAW }, raw_bruker: { ...PREPROC_RAW },
  mzxml: { do_smooth: true, window: 11, poly: 3, baseline: "TopHat", baseline_window: 101, baseline_iterations: 60 },
};
const tabLabel = k => TABS.find(t => t[0] === k)[2];

function targetsForProcessing() {                          // _target_rows_for_processing
  const sel = selected();
  if (sel.length) return sel;
  const plotted = new Set(state.plotted);
  return state.order[state.tab].filter(u => plotted.has(u));
}

async function runProcessing(cmd, uids, args, label) {
  const CHUNK = 20, errors = [];
  let n = 0;
  for (let i = 0; i < uids.length; i += CHUNK) {
    const chunk = uids.slice(i, i + CHUNK);
    status(`${label}… ${Math.min(i + CHUNK, uids.length)} de ${uids.length}`);
    let res;
    try { res = await call(cmd, { uids: chunk, ...args }); } catch (err) { errors.push(err.message); continue; }
    for (const r of res) {
      const s = state.spectra.get(r.uid);
      if (!s || r.skip) continue;
      if (r.error) { errors.push(`${s.display_name}: ${r.error}`); continue; }
      s.py = r.y; s.px = r.mz || null; n++;
      s.ver = (s.ver || 0) + 1;                            // las líneas de Tied se recalculan
      if (cmd === "preprocess") {                          // pasos aplicados (SpectrumFile.preproc_steps)
        s.steps = s.steps || new Set();
        if (args.cfg.do_smooth) s.steps.add("smooth");
        if (String(args.cfg.baseline).toLowerCase() !== "none") s.steps.add("baseline");
      }
    }
  }
  if (errors.length) toast(`No se pudieron procesar ${errors.length} espectro(s): ${errors.slice(0, 2).join(" · ")}`, 8000);
  const plotted = new Set(state.plotted);
  if (n && uids.some(u => plotted.has(u))) {
    syncPlot("keep");
    plot.fitY();                                           // misma zona de m/z, Y a la nueva escala
    state.remembered = plot.getView();
  }
  return n;
}

async function preprocess(mode) {                          // preprocess_selected
  const uids = targetsForProcessing();
  if (!uids.length) { toast("Seleccioná espectros (o dejalos graficados) para procesar."); return; }
  if (!PREPROC_TABS.has(state.tab)) { toast("Solo aplica a RAW VK, RAW BK y MZXML."); return; }
  const cfg = { ...preCfg[state.tab] };
  if (mode === "smooth") cfg.baseline = "none";
  else if (mode === "baseline") cfg.do_smooth = false;
  const n = await runProcessing("preprocess", uids, { cfg }, mode === "smooth" ? "Suavizando" : "Restando línea base");
  if (!n) { toast("No se aplicó pre-procesamiento a la selección actual."); status("Listo."); return; }
  status(mode === "smooth"
    ? `Suavizado Savitzky-Golay (ventana ${cfg.window}, polinomio ${cfg.poly}) aplicado a ${n} espectro(s).`
    : `Línea base ${cfg.baseline} restada en ${n} espectro(s).`);
}

function openPreSettings() {                               // open_smoothing/baseline_settings_dialog
  if (!PREPROC_TABS.has(state.tab)) { toast("El preprocesamiento solo aplica a RAW VK, RAW BK y MZXML."); return; }
  const c = preCfg[state.tab];
  $("dlgPreTitle").textContent = `Parámetros (${tabLabel(state.tab)})`;
  const pc = peakCfg;
  $("pkMethod").value = pc.method; $("pkHw").value = pc.half_window_size; $("pkSnr").value = pc.snr;
  $("pkMax").value = pc.max_peaks; $("pkBase").value = pc.baseline_subtract;
  $("cfgSmooth").checked = c.do_smooth;
  $("cfgWin").value = c.window; $("cfgPoly").value = c.poly;
  $("cfgBase").value = c.baseline; $("cfgBw").value = c.baseline_window; $("cfgBit").value = c.baseline_iterations;
  $("dlgPre").showModal();
}
$("dlgPre").addEventListener("close", () => {
  if ($("dlgPre").returnValue !== "save") return;
  const vals = ["cfgWin", "cfgPoly", "cfgBw", "cfgBit", "pkHw", "pkMax"].map(id => Math.trunc(Number($(id).value)));
  const snr = Number($("pkSnr").value);
  if (vals.some(v => !Number.isFinite(v)) || !Number.isFinite(snr)) { toast("Parámetros inválidos."); return; }
  Object.assign(peakCfg, {                                 // rangos de los spinbox de la app
    method: $("pkMethod").value, half_window_size: Math.min(2000, Math.max(3, vals[4])),
    snr: Math.min(100, Math.max(0.5, snr)), max_peaks: Math.min(2000, Math.max(0, vals[5])),
    baseline_subtract: $("pkBase").value,
  });
  const [w, p, bw, bit] = vals;
  Object.assign(preCfg[state.tab], {
    do_smooth: $("cfgSmooth").checked, window: Math.max(3, w), poly: Math.max(1, p),
    baseline: $("cfgBase").value, baseline_window: Math.max(3, bw), baseline_iterations: Math.max(1, bit),
  });
  status(`Parámetros de ${tabLabel(state.tab)} guardados.`);
  if (state.sticks) syncPlot("keep");                      // Tied usa la configuración de detección
});

// ---------------------------------------------------------------- detección de picos
const RAW_TYPES = new Set(["mzml_raw", "mzxml_raw", "bruker_fid"]);
const peakCfg = { method: "MAD", half_window_size: 20, snr: 3.0, max_peaks: 150, baseline_subtract: "SNIP" };

// ---------------------------------------------------------------- Tied en espectros RAW
// Como en la app: con suavizado y línea base aplicados, una línea en el ápice de cada pico detectado
// (misma configuración que «Detección de picos»); los dudosos (prominencia relativa < 0,3) van punteados.
const tiedReady = s => RAW_TYPES.has(s.file_type) && !!s.steps && s.steps.has("smooth") && s.steps.has("baseline");
const tiedKey = s => JSON.stringify(peakCfg) + "|" + (s.ver || 0);
let tiedBusy = false;
async function ensureTied() {
  if (tiedBusy) return;
  const need = state.plotted.filter(u => { const s = state.spectra.get(u); return tiedReady(s) && s.tiedKey !== tiedKey(s); });
  if (!need.length) return;
  tiedBusy = true;
  const keys = new Map(need.map(u => [u, tiedKey(state.spectra.get(u))]));
  try {
    const res = await call("tiedPeaks", { uids: need, cfg: { ...peakCfg } });
    for (const u of need) { const s = state.spectra.get(u); if (s) { s.tied = null; s.tiedKey = keys.get(u); } }
    for (const r of res) {
      const s = state.spectra.get(r.uid);
      if (s && !r.error) s.tied = { mz: r.mz, y: r.y, clear: r.clear };
    }
  } catch (err) {
    console.warn(err);
    for (const u of need) { const s = state.spectra.get(u); if (s) { s.tied = null; s.tiedKey = keys.get(u); } }
  } finally { tiedBusy = false; }
  if (state.sticks) syncPlot("keep");
}

const tiedOpts = { lines: true, spectrum: true, opacity: 40 };
try { Object.assign(tiedOpts, JSON.parse(localStorage.getItem("mo-tied") || "{}")); } catch (e) {}
tiedOpts.opacity = Math.min(100, Math.max(10, Number(tiedOpts.opacity) || 40));
plot.setTiedOpts(tiedOpts);

function openTiedMenu(ev) {                                // _tied_options_menu: clic derecho sobre Tied
  ev.preventDefault();
  let m = $("tiedMenu");
  if (!m) {
    m = document.createElement("div"); m.id = "tiedMenu"; m.className = "tied-menu";
    m.innerHTML = `<label><input type="checkbox" id="tmLines"> Mostrar líneas de picos</label>
      <label><input type="checkbox" id="tmSpec"> Mostrar espectro</label>
      <div class="tm-op">Opacidad del espectro: <b id="tmOpV"></b><input type="range" id="tmOp" min="10" max="100" step="5"></div>
      <div class="tm-note">Líneas punteadas: picos dudosos (hombro o picos pegados).<br>Solo en RAW con suavizado y línea base.</div>`;
    document.body.appendChild(m);
    const save = () => {
      Object.assign(tiedOpts, { lines: $("tmLines").checked, spectrum: $("tmSpec").checked, opacity: Number($("tmOp").value) });
      try { localStorage.setItem("mo-tied", JSON.stringify(tiedOpts)); } catch (e) {}
      $("tmOpV").textContent = `${tiedOpts.opacity} %`;
      plot.setTiedOpts(tiedOpts);
    };
    m.addEventListener("input", save);
    document.addEventListener("pointerdown", e => { if (!m.hidden && !m.contains(e.target)) m.hidden = true; });
    document.addEventListener("keydown", e => { if (e.key === "Escape") m.hidden = true; });
  }
  $("tmLines").checked = tiedOpts.lines; $("tmSpec").checked = tiedOpts.spectrum;
  $("tmOp").value = tiedOpts.opacity; $("tmOpV").textContent = `${tiedOpts.opacity} %`;
  const b = ev.currentTarget.getBoundingClientRect();
  m.style.left = `${Math.min(b.left, innerWidth - 300)}px`; m.style.top = `${b.bottom + 4}px`;
  m.hidden = false;
}
document.querySelector('[data-act="sticks"]').addEventListener("contextmenu", openTiedMenu);

async function detectPeaks() {                             // detect_peaks_selected
  let uids = selected().filter(u => RAW_TYPES.has(state.spectra.get(u).file_type));
  if (!uids.length) {                                      // _selected_raw_item: el activo del gráfico
    const a = state.active && state.spectra.get(state.active);
    if (a && RAW_TYPES.has(a.file_type)) uids = [state.active];
  }
  if (!uids.length) { toast("Seleccioná (o dejá activo en la gráfica) un espectro RAW para detectar picos."); return; }
  const cfg = { ...peakCfg }, CHUNK = 20;
  let errors = 0, last = null;
  for (let i = 0; i < uids.length; i += CHUNK) {
    status(`Detectando picos… ${Math.min(i + CHUNK, uids.length)} de ${uids.length}`);
    let res;
    try { res = await call("detectPeaks", { uids: uids.slice(i, i + CHUNK), cfg }); }
    catch (err) { errors += Math.min(CHUNK, uids.length - i); console.warn(err); continue; }
    for (const r of res) {
      const s = state.spectra.get(r.uid);
      if (!s) continue;
      if (r.error) { errors++; if (uids.length === 1) toast(r.error, 8000); continue; }
      const manual = (state.peaks.get(r.uid) || []).filter(p => p.manual);   // los manuales se conservan
      const list = Array.from(r.mz, (mz, k) => ({ mz, y: r.y[k], manual: false })).concat(manual);
      state.peaks.set(r.uid, list);
      state.hiddenLabels.delete(r.uid);                    // auto-mostrar
      s.peak_count = list.length;
      s.qc = `OK: ${r.mz.length} peaks`;
      last = s;
    }
  }
  renderTable(); renderNames(); updateAnnotations();
  const bs = cfg.baseline_subtract ? `, base=${cfg.baseline_subtract}` : "";
  if (uids.length === 1) {
    if (last) status(`${last.display_name}: ${last.peak_count} picos (${cfg.method}, hw=${cfg.half_window_size}, SNR=${cfg.snr.toFixed(1)}${bs})`);
  } else {
    status(`Detección completada: ${uids.length} espectros procesados (${cfg.method}, SNR=${cfg.snr.toFixed(1)}${bs})`);
    toast(`Detección de picos completada en los ${uids.length} espectros seleccionados.` +
          (errors ? ` ${errors} espectro(s) sin picos detectados o con error.` : ""), 6000);
  }
}

// ---------------------------------------------------------------- QC (apply_qc)
const RAW_TABS = new Set(["raw_vitek", "raw_bruker", "mzxml"]);
const qcCfg = Object.fromEntries(TABS.map(([k]) => [k, { minPoints: RAW_TABS.has(k) ? 18000 : 100, minPeaks: 70 }]));

function openQC() {
  if (!selected().length) { toast("Seleccioná espectros en la tabla para aplicarles QC."); return; }
  $("dlgQCTitle").textContent = `QC (${tabLabel(state.tab)})`;
  $("qcPoints").value = qcCfg[state.tab].minPoints; $("qcPeaks").value = qcCfg[state.tab].minPeaks;
  $("dlgQC").showModal();
}
$("dlgQC").addEventListener("close", () => {
  if ($("dlgQC").returnValue !== "ok") return;
  runQC($("qcPoints").value, $("qcPeaks").value);
});
// Sección «QC» del panel izquierdo, como en la app
$("qcApplySide").addEventListener("click", () => {
  if (!selected().length) { toast("Seleccioná espectros en la tabla para aplicarles QC."); return; }
  runQC($("qcPointsSide").value, $("qcPeaksSide").value);
});

async function runQC(pointsTxt, peaksTxt) {                // apply_qc
  const minPoints = Math.trunc(Number(pointsTxt)), minPeaks = Math.trunc(Number(peaksTxt));
  if (!Number.isFinite(minPoints) || !Number.isFinite(minPeaks)) { toast("Valores de QC inválidos"); return; }
  Object.assign(qcCfg[state.tab], { minPoints, minPeaks });
  const uids = selected();
  const res = await call("qc", { uids, minPoints, minPeaks });
  const tally = { ok: 0, warn: 0, bad: 0 };
  for (const r of res) {
    const s = state.spectra.get(r.uid);
    if (!s) continue;
    s.qc = r.qc;
    tally[qcClass(r.qc)] = (tally[qcClass(r.qc)] || 0) + 1;
  }
  renderTable();
  status(`QC aplicado a ${res.length} espectro(s): ${tally.ok} OK · ${tally.warn} WARN · ${tally.bad} FAIL.`);
}

// Secciones plegables (Etiquetado, QC): cerradas al iniciar, como en la app
for (const sec of document.querySelectorAll(".section")) {
  sec.firstElementChild.addEventListener("click", () => sec.classList.toggle("open"));
}

// ---------------------------------------------------------------- biomarcadores (find_mz_6650_in_txt)
const PRESET_MARKERS = [["mcr-1 (hicA)", 6650.0, 6645.0, 6655.0]];
const BM_PLATFORMS = [                                     // [etiqueta, pestaña, tipos, es RAW]
  ["TXT VK", "txt_vitek", ["txt_peaklist"], false], ["CSV", "csv", ["csv_peaklist"], false],
  ["RUO-IVD VK", "vitek", ["mzml_peaklist"], false], ["XML BK", "xml", ["bruker_xml"], false],
  ["RAW VK (mzML)", "raw_vitek", ["mzml_raw"], true], ["FID BK (Bruker)", "raw_bruker", ["bruker_fid"], true],
  ["MZXML BK", "mzxml", ["mzxml_raw"], true],
];
const bmRow = i => `<input placeholder="${i < 5 ? `Nombre ${i + 1}` : `Pico ${i - 4}`}"><input placeholder="m/z" inputmode="decimal"><input value="5" inputmode="decimal">`;
$("bmPlatform").innerHTML = BM_PLATFORMS.map((p, i) => `<option value="${i}">${p[0]}</option>`).join("");
$("bmPresets").innerHTML = PRESET_MARKERS.map(([n, , lo, hi], i) =>
  `<label class="chk"><input type="checkbox" data-i="${i}" checked> ${n}  (m/z ${lo}–${hi})</label>`).join("");
$("bmRows").innerHTML = Array.from({ length: 5 }, (_, i) => bmRow(i)).join("");
$("bmExtra").innerHTML = Array.from({ length: 20 }, (_, i) => bmRow(i + 5)).join("");
$("bmMore").addEventListener("click", () => { $("bmExtra").hidden = false; $("bmMore").hidden = true; });

function openBiomarkers() {
  const cur = BM_PLATFORMS.findIndex(p => p[1] === state.tab);
  $("bmPlatform").value = String(cur < 0 ? 0 : cur);
  $("dlgBM").showModal();
}
$("dlgBM").addEventListener("close", () => {
  if ($("dlgBM").returnValue !== "ok") return;
  const markers = [...$("bmPresets").querySelectorAll("input:checked")].map(cb => PRESET_MARKERS[+cb.dataset.i]);
  for (const grid of [$("bmRows"), $("bmExtra")]) {
    const ins = grid.querySelectorAll("input");
    for (let i = 0; i < ins.length; i += 3) {
      const mzS = ins[i + 1].value.trim(), tolS = ins[i + 2].value.trim();
      if (!mzS) continue;
      const mz = Number(mzS.replace(",", ".")), tol = tolS ? Math.abs(Number(tolS.replace(",", "."))) : 5;
      if (!Number.isFinite(mz) || !Number.isFinite(tol)) continue;
      markers.push([ins[i].value.trim() || mzS, mz, mz - tol, mz + tol]);
    }
  }
  if (!markers.length) { toast("No seleccionaste biomarcadores."); return; }
  const matchAll = $("bmAll").checked;
  const [plat, tab, types, isRaw] = BM_PLATFORMS[+$("bmPlatform").value];
  const cands = state.order[tab].map(u => state.spectra.get(u)).filter(s => types.includes(s.file_type));
  let pool = cands;
  if (isRaw) {
    pool = cands.filter(s => s.peak_count > 0 && (state.peaks.get(s.uid) || []).length);
    if (!pool.length) {
      toast(`No hay archivos RAW con picos detectados en ${plat}. (${cands.length} archivo(s) sin detección de picos — ejecutá "Detectar picos" primero.)`, 8000);
      return;
    }
    if (pool.length < cands.length) toast(`${cands.length - pool.length} archivo(s) sin picos detectados serán omitidos.`);
  }
  if (!pool.length) { toast(`No hay archivos cargados en la plataforma ${plat}.`); return; }

  const has = [], no = [], details = [], rows = [];   // rows: [cepa, biomarcador, m/z, intensidad]
  for (const s of pool) {
    let mzA, inA;
    if (isRaw) { const pk = state.peaks.get(s.uid); mzA = pk.map(p => p.mz); inA = pk.map(p => p.y); }
    else { mzA = s.x; inA = s.y; }
    if (!mzA.length) { no.push(s.display_name); continue; }
    const hits = [], vals = [];
    for (const [name, , lo, hi] of markers) {
      let best = -1;
      for (let i = 0; i < mzA.length; i++) if (mzA[i] >= lo && mzA[i] <= hi && (best < 0 || inA[i] > inA[best])) best = i;
      if (best >= 0) { hits.push(`${name}: m/z ${mzA[best].toFixed(4)}`); vals.push([name, mzA[best], inA[best]]); }
    }
    if (matchAll ? hits.length === markers.length : hits.length > 0) {
      for (const v of vals) rows.push([s.display_name, ...v]);
      has.push(s.display_name); details.push(`${s.display_name}: ${hits.join(", ") || "-"}`);
    } else no.push(s.display_name);
  }
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;           // orden de sorted() en Python
  has.sort(cmp); no.sort(cmp);
  $("bmResTitle").textContent = `Resultado biomarcadores (${plat})`;
  $("bmResInfo").textContent = `Plataforma: ${plat}  |  Biomarcadores: ${markers.map(m => m[0]).join(", ")}  |  Modo: ${matchAll ? "AND" : "OR"}`;
  $("bmHasN").textContent = `✓ Coinciden: ${has.length}`;
  $("bmNoN").textContent = `✗ No coinciden: ${no.length}`;
  $("bmHas").innerHTML = has.map(n => `<li>${esc(n)}</li>`).join("");
  $("bmNo").innerHTML = no.map(n => `<li>${esc(n)}</li>`).join("");
  $("bmDetails").value = details.join("\n");
  $("bmDetailsWrap").hidden = !details.length;
  rows.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  bmLists = { has, no, rows };
  $("dlgBMRes").showModal();
});
let bmLists = { has: [], no: [], rows: [] };
const csvCell = v => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
function exportNames(names, suffix, rows) {                // _export_name_list (CSV)
  if (!names.length) { toast("La lista está vacía."); return; }
  const text = rows
    ? "cepa,biomarcador,mz,intensidad\n" + rows.map(([c, b, mz, y]) =>
        [csvCell(c), csvCell(b), mz.toFixed(4), String(Number(y.toPrecision(10)))].join(",") + "\n").join("")
    : "cepa\n" + names.map(n => n + "\n").join("");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = `lista_${suffix}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$("bmExpHas").addEventListener("click", () => exportNames(bmLists.has, "coinciden_biomarcadores", bmLists.rows));
$("bmExpNo").addEventListener("click", () => exportNames(bmLists.no, "no_coinciden_biomarcadores"));

// ---------------------------------------------------------------- MicrobeNET (show_microbenet_dialog)
const MN_TYPE_LABELS = {
  txt_peaklist: "TXT (lista de picos)", csv_peaklist: "CSV (lista de picos)", mzml_peaklist: "mzML (lista de picos)",
  mzml_raw: "RAW mzML (perfil)", mzxml_raw: "mzXML (perfil)", bruker_fid: "Bruker .fid (perfil)", bruker_xml: "XML Bruker",
};
function mnByType() {
  const by = new Map();
  for (const k of TABS.map(t => t[0])) for (const u of state.order[k]) {
    const ft = state.spectra.get(u).file_type;
    if (!by.has(ft)) by.set(ft, []);
    by.get(ft).push(u);
  }
  return by;
}
function mnPopulate() {
  const uids = mnByType().get($("mnType").value) || [], all = $("mnAll").checked;
  $("mnList").innerHTML = uids.map(u => `<label class="chk"><input type="checkbox" value="${u}"${all ? " checked" : ""}> ${esc(labeledName(state.spectra.get(u)))}</label>`).join("");
}
function openMicrobenet() {
  const by = mnByType();
  if (!by.size) { toast("No hay archivos abiertos para convertir."); return; }
  const prev = $("mnType").value;
  $("mnType").innerHTML = [...by].map(([ft, l]) => `<option value="${ft}">${MN_TYPE_LABELS[ft] || ft}  (${l.length})</option>`).join("");
  const cur = state.order[state.tab].length && state.spectra.get(state.order[state.tab][0]).file_type;
  $("mnType").value = by.has(prev) ? prev : by.has(cur) ? cur : [...by.keys()][0];
  $("mnAll").checked = true;
  $("mnStatus").textContent = "";
  mnPopulate();
  $("dlgMN").showModal();
}
$("mnType").addEventListener("change", mnPopulate);
$("mnAll").addEventListener("change", e => $("mnList").querySelectorAll("input").forEach(cb => (cb.checked = e.target.checked)));
$("mnConvert").addEventListener("click", async () => {
  const uids = [...$("mnList").querySelectorAll("input:checked")].map(cb => cb.value);
  if (!uids.length) { toast("Seleccioná al menos un espectro."); return; }
  let fname = $("mnName").value.trim() || "microbenet_batch";
  if (!fname.toLowerCase().endsWith(".xml")) fname += ".xml";
  const items = uids.map(u => { const s = state.spectra.get(u); return { uid: u, name: labeledName(s), display: s.display_name }; });
  $("mnConvert").disabled = true;
  $("mnStatus").textContent = `Convirtiendo ${uids.length} espectro(s)…`;
  let res;
  try { res = await call("microbenet", { items, projectName: fname.replace(/\.xml$/i, "") }); }
  catch (err) { $("mnStatus").textContent = ""; toast(`No se pudo convertir: ${err.message}`, 8000); return; }
  finally { $("mnConvert").disabled = false; }
  if (!res.n) {
    $("mnStatus").textContent = "";
    toast("No se pudo convertir ningún espectro. " + res.errors.slice(0, 8).join(" · "), 9000);
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([res.xml], { type: "application/xml" }));
  a.download = fname;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  let msg = `✓ ${res.n} espectro(s) → ${fname}`;
  if (res.errors.length) msg += `\n${res.errors.length} omitido(s):\n` + res.errors.slice(0, 6).join("\n");
  $("mnStatus").textContent = msg;
  status(`XML MicrobeNET generado: ${fname} (${res.n} espectros).`);
});

function openNormalize() {                                 // show_normalize_dialog
  if (!selected().length) { toast("Seleccioná uno o más espectros en la tabla para normalizar su intensidad."); return; }
  $("dlgNorm").showModal();
}
$("dlgNorm").addEventListener("close", async () => {
  if ($("dlgNorm").returnValue !== "ok") return;
  const uids = selected();
  if (!uids.length) return;
  const method = document.querySelector('input[name="normMethod"]:checked').value;
  const n = await runProcessing("normalize", uids, { method }, "Normalizando");
  status(n ? `Normalización ${method.toUpperCase()} aplicada a ${n} espectro(s).` : "Listo.");
});

const actions = {
  addFiles: () => $("inFiles").click(),
  addFolder: () => $("inFolder").click(),
  remove: removeSelected,
  plot: plotSelected,
  clearPlot,
  selectAll,
  smooth: () => preprocess("smooth"),
  baseline: () => preprocess("baseline"),
  normalize: openNormalize,
  preSettings: openPreSettings,
  detectPeaks,
  qc: openQC,
  biomarkers: openBiomarkers,
  microbenet: openMicrobenet,
  sticks: () => {
    state.sticks = !state.sticks; plot.setSticks(state.sticks);
    document.querySelector('[data-act="sticks"]').classList.toggle("on", state.sticks);
    if (state.sticks) {
      const pend = state.plotted.filter(u => { const s = state.spectra.get(u); return RAW_TYPES.has(s.file_type) && !tiedReady(s); }).length;
      if (pend) toast(`Tied: ${pend} espectro(s) RAW sin suavizado y línea base; aplicalos primero para ver las líneas de picos.`, 6000);
    }
    syncPlot("keep");
  },
};
const HEAVY = new Set(["smooth", "baseline", "detectPeaks"]);   // no lanzar dos veces seguidas mientras Python trabaja
$("toolbar").addEventListener("click", e => {
  const b = e.target.closest("[data-act]");
  if (!b || !actions[b.dataset.act]) return;
  if (busy > 0 && HEAVY.has(b.dataset.act)) { toast("Esperá a que termine el proceso en curso."); return; }
  b.blur();
  actions[b.dataset.act]();
});
$("resetView").addEventListener("click", () => plot.resetView(true));
$("clearMarks").addEventListener("click", () => { state.markers = []; updateAnnotations(); });
$("toggleLabels").addEventListener("click", e => {          // _toggle_auto_labels_main
  state.showLabels = !state.showLabels;
  e.currentTarget.classList.toggle("on", state.showLabels);
  updateAnnotations();
});
$("peakTable").addEventListener("click", openPeakTable);

// ---------------------------------------------------------------- tabla de picos (open_peak_table_dialog)
const ORIGIN_COLOR = { auto: "#3DA77A", manual: "#D9A441" };
const pt = { uid: null, pending: null, sort: { key: "mz", dir: 1 }, sel: new Set(), anchor: null, plot: null };
const fmtI = v => Math.abs(v) >= 1 || v === 0 ? v.toFixed(2) : v.toPrecision(4);

function openPeakTable() {
  if (!state.spectra.size) { toast("No hay espectros abiertos."); return; }
  if (!pt.plot) {
    pt.plot = new SpectrumPlot($("ptPlot"));
    pt.plot.onClick = ({ x }) => {                         // marca el ápice del pico más cercano al clic
      const n = pt.uid && pt.plot.apex(pt.uid, x);
      if (!n) return;
      pt.pending = { x: n.x, y: n.y };
      $("ptAdd").disabled = false;
      $("ptPending").textContent = `Pico marcado: m/z=${n.x.toFixed(4)}, intensidad=${fmtI(n.y)}. ` +
        `Click en "Agregar etiqueta a pico detectado" para agregarlo a la tabla.`;
      ptAnnotate();
    };
  }
  const opts = [];
  for (const k of TABS.map(t => t[0])) for (const u of state.order[k]) opts.push(`<option value="${u}">${esc(state.spectra.get(u).display_name)}</option>`);
  $("ptSelect").innerHTML = opts.join("");
  const start = state.active && state.spectra.has(state.active) ? state.active : state.order[TABS.find(t => state.order[t[0]].length)[0]][0];
  $("ptSelect").value = start;
  $("dlgPeaks").showModal();
  ptLoad(start);
}

function ptLoad(uid) {
  const s = state.spectra.get(uid);
  pt.uid = uid; pt.sel.clear(); pt.anchor = null;
  ptClearPending();
  pt.plot.setSeries([{ id: uid, x: s.px || s.x, y: s.py || s.y, color: s.color || "#3DA7E0",
                       fileType: s.file_type, peaklist: PEAKLIST.has(s.file_type) }]);
  pt.plot.setActive(uid);
  requestAnimationFrame(() => pt.plot.resetView(false));  // tras el primer layout del diálogo
  ptRender();
}

function ptClearPending() {
  pt.pending = null;
  $("ptAdd").disabled = true;
  $("ptPending").textContent = "Click sobre el espectro para marcar un pico manual.";
}

function ptRows() {
  const list = (state.peaks.get(pt.uid) || []).map(p => ({ p, mz: p.mz, y: p.y, src: p.manual ? "manual" : "auto" }));
  const { key, dir } = pt.sort;
  return list.sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : a.mz - b.mz) * dir);
}

function ptRender() {
  const rows = ptRows();
  const arrow = k => pt.sort.key === k ? (pt.sort.dir > 0 ? " ▲" : " ▼") : "";
  $("ptTable").innerHTML = `<table class="sp"><thead><tr>
      <th data-k="mz">m/z${arrow("mz")}</th><th data-k="y">Intensidad${arrow("y")}</th><th data-k="src">Origen${arrow("src")}</th>
    </tr></thead><tbody>${rows.map((r, i) => `<tr data-i="${i}" class="${pt.sel.has(r.p) ? "sel" : ""}">
      <td class="mono">${r.mz.toFixed(4)}</td><td class="mono">${fmtI(r.y)}</td>
      <td style="color:${ORIGIN_COLOR[r.src]};font-weight:600">${r.src}</td></tr>`).join("")}</tbody></table>`;
  const nm = rows.filter(r => r.src === "manual").length;
  $("ptCount").textContent = `${rows.length - nm} auto  |  ${nm} manual  |  ${rows.length} total`;
  pt.rows = rows;
  ptAnnotate();
}

function ptAnnotate() {
  const rows = pt.rows || [];
  pt.plot.setAnnotations({
    dots: rows.map(r => ({ x: r.mz, y: r.y, color: ORIGIN_COLOR[r.src] })),      // un punto por fila
    crosses: rows.filter(r => pt.sel.has(r.p)).map(r => ({ x: r.mz, y: r.y })),
    pending: pt.pending,
    // picos manuales: línea en el centro del pico y su m/z, en dorado como la columna «Origen»
    lines: rows.filter(r => r.src === "manual").map(r => ({ x: r.mz, y: r.y, color: ORIGIN_COLOR.manual,
                                                          label: !(pt.pending && pt.pending.x === r.mz) })),   // sin texto doble
  });
}

$("ptSelect").addEventListener("change", e => ptLoad(e.target.value));
$("ptReset").addEventListener("click", () => pt.plot.resetView(true));
$("ptTable").addEventListener("click", e => {
  const th = e.target.closest("th[data-k]");
  if (th) {
    const k = th.dataset.k;
    pt.sort = { key: k, dir: pt.sort.key === k ? -pt.sort.dir : 1 };
    ptRender(); return;
  }
  const tr = e.target.closest("tr[data-i]");
  if (!tr) return;
  const i = +tr.dataset.i, p = pt.rows[i].p;
  if (e.shiftKey && pt.anchor != null) {
    if (!(e.metaKey || e.ctrlKey)) pt.sel.clear();
    for (let k = Math.min(pt.anchor, i); k <= Math.max(pt.anchor, i); k++) pt.sel.add(pt.rows[k].p);
  } else if (e.metaKey || e.ctrlKey) { pt.sel.has(p) ? pt.sel.delete(p) : pt.sel.add(p); pt.anchor = i; }
  else { pt.sel.clear(); pt.sel.add(p); pt.anchor = i; }
  ptRender();
});
$("ptAdd").addEventListener("click", () => {              // _promote_pending
  if (!pt.pending || !pt.uid) {
    toast("No hay ningún pico marcado todavía. Hacé click (sin arrastrar) sobre el espectro, cerca del pico que querés etiquetar, y después click en este botón.", 7000);
    return;
  }
  const { x, y } = pt.pending, s = state.spectra.get(pt.uid);
  const list = state.peaks.get(pt.uid) || [];
  state.peaks.set(pt.uid, list);
  list.push({ mz: x, y, manual: true });
  state.hiddenLabels.delete(pt.uid);
  s.peak_count = list.length;
  ptClearPending(); ptRender();
  renderTable(); renderNames(); updateAnnotations();
  status(`Pico manual agregado: m/z=${x.toFixed(4)}, intensidad=${fmtI(y)}`);
});
$("ptShowMain").addEventListener("click", () => {          // _show_on_main_plot
  const u = pt.uid, s = state.spectra.get(u);
  if (!s) return;
  if (!state.plotted.includes(u)) {                        // _ensure_uid_plotted: mismo tipo o reemplaza
    const types = new Set(state.plotted.map(v => state.spectra.get(v).file_type));
    if (types.size && !types.has(s.file_type)) state.plotted = [];
    s.plotColor = s.color || PALETTE[state.order[s.tab].indexOf(u) % PALETTE.length];
    state.plotted.push(u);
  }
  const fresh = state.plotted.length === 1;
  state.active = u; state.hiddenLabels.delete(u);
  syncPlot(fresh ? "restore" : "keep");
  status(`Mostrando etiquetas de ${s.display_name} en el gráfico principal`);
});
$("ptExport").addEventListener("click", () => {
  const s = state.spectra.get(pt.uid);
  if (!s) return;
  const lines = ["mz,intensidad,origen", ...ptRows().sort((a, b) => a.mz - b.mz).map(r => `${r.mz.toFixed(4)},${r.y.toFixed(2)},${r.src}`)];
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/csv" }));
  a.download = `picos_${s.display_name}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  status(`Picos exportados → ${a.download}`);
});

addEventListener("keydown", e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a" && !e.target.closest("input")) { e.preventDefault(); selectAll(); }
});

// ---------------------------------------------------------------- divisor de paneles
(() => {
  const split = $("split"), main = $("main");
  let on = false;
  split.addEventListener("pointerdown", e => { on = true; split.classList.add("drag"); split.setPointerCapture(e.pointerId); });
  split.addEventListener("pointermove", e => {
    if (!on) return;
    const r = main.getBoundingClientRect();
    const pct = Math.min(75, Math.max(22, (e.clientX - r.left) / r.width * 100));
    main.style.setProperty("--left", pct + "%");
  });
  split.addEventListener("pointerup", () => { on = false; split.classList.remove("drag"); });
})();

refreshAll();
window.__mo = { state, plot, intake, call };              // para pruebas
