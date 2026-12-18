/* MALDI-ONE web — worker: corre Python (Pyodide) fuera del hilo de la interfaz, así la página
   nunca se congela mientras lee o procesa espectros. Protocolo: {id, cmd, args} -> {id, ok, result|error}. */
"use strict";

// Worker de tipo módulo: con importScripts (worker clásico) algunos navegadores bloquean la carga
// de Pyodide desde el CDN; como módulo funciona en todos.
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/pyodide.mjs";

let py = null;
let api = null;
let batch = 0;

const status = (text, progress) => postMessage({ type: "status", text, progress });

async function init() {
  status("Cargando Python…", 0.08);
  py = await loadPyodide();
  status("Cargando librerías científicas…", 0.3);
  await py.loadPackage(["numpy", "scipy", "lxml", "micropip"]);
  status("Cargando lectores de espectros…", 0.55);
  const micropip = py.pyimport("micropip");
  await micropip.install(["pyteomics", "psims"]);
  status("Cargando MALDI-ONE…", 0.75);
  const zip = await (await fetch("py/maldi_core.zip", { cache: "no-cache" })).arrayBuffer();
  py.unpackArchive(zip, "zip", { extractDir: "/home/pyodide/lib" });
  py.runPython("import sys; sys.path.insert(0, '/home/pyodide/lib')");
  api = py.pyimport("web_api");
  status("Preparando lectores…", 0.9);
  api.warmup();
  postMessage({ type: "ready" });
}

const toJs = proxy => proxy.toJs({ dict_converter: Object.fromEntries, create_proxies: false });

function bytesToF64(u8) {
  const copy = u8.slice();                         // buffer propio y alineado
  return new Float64Array(copy.buffer, 0, copy.byteLength / 8);
}

function procResult(resProxy) {
  const res = toJs(resProxy);
  resProxy.destroy();
  const transfer = [];
  for (const r of res) {
    if (r.y) { r.y = bytesToF64(r.y); transfer.push(r.y.buffer); }
    if (r.mz) { r.mz = bytesToF64(r.mz); transfer.push(r.mz.buffer); }
  }
  return { result: res, transfer };
}

const handlers = {
  // args: {files: [{rel, buf}], groups: [{rel, kind}]}
  load({ files, groups }) {
    const root = `/data/b${++batch}`;
    for (const f of files) {
      const dest = `${root}/${f.rel}`;
      py.FS.mkdirTree(dest.substring(0, dest.lastIndexOf("/")));
      py.FS.writeFile(dest, new Uint8Array(f.buf));
    }
    const entries = py.toPy(groups.map(g => ({ path: `${root}/${g.rel}`, kind: g.kind })));
    const resProxy = api.load(entries);
    entries.destroy();
    const res = toJs(resProxy);
    resProxy.destroy();
    const transfer = [];
    for (const r of res) {
      if (r.mz) { r.mz = bytesToF64(r.mz); r.y = bytesToF64(r.y); transfer.push(r.mz.buffer, r.y.buffer); }
    }
    return { result: res, transfer };
  },
  preprocess({ uids, cfg }) {
    const p = py.toPy(uids);
    const res = procResult(api.preprocess(p, cfg.do_smooth, cfg.window, cfg.poly, cfg.baseline,
                                          cfg.baseline_window, cfg.baseline_iterations));
    p.destroy();
    return res;
  },
  normalize({ uids, method }) {
    const p = py.toPy(uids);
    const res = procResult(api.normalize(p, method));
    p.destroy();
    return res;
  },
  detectPeaks({ uids, cfg }) {
    const p = py.toPy(uids);
    const res = procResult(api.detect_peaks(p, cfg.method, cfg.half_window_size, cfg.snr, cfg.max_peaks,
                                            cfg.baseline_subtract));
    p.destroy();
    return res;
  },
  tiedPeaks({ uids, cfg }) {
    const p = py.toPy(uids);
    const out = procResult(api.tied_peaks(p, cfg.method, cfg.half_window_size, cfg.snr, cfg.max_peaks,
                                          cfg.baseline_subtract));
    p.destroy();
    for (const r of out.result) if (r.clear) r.clear = r.clear.slice();
    return out;
  },
  qc({ uids, minPoints, minPeaks }) {
    const p = py.toPy(uids);
    const res = procResult(api.qc(p, minPoints, minPeaks));
    p.destroy();
    return res;
  },
  microbenet({ items, projectName }) {
    const p = py.toPy(items);
    const resProxy = api.microbenet(p, projectName);
    p.destroy();
    const res = toJs(resProxy);
    resProxy.destroy();
    return { result: res, transfer: [res.xml.buffer] };
  },
  forget({ uids }) {
    const p = py.toPy(uids); api.forget(p); p.destroy();
    return { result: true };
  },
};

// Los pedidos que llegan mientras Python todavía carga (p. ej. archivos soltados sobre el splash)
// esperan a que termine init() en vez de fallar.
const ready = init();

onmessage = async e => {
  const { id, cmd, args } = e.data;
  try {
    await ready;
    const { result, transfer } = await handlers[cmd](args || {});
    postMessage({ id, ok: true, result }, transfer || []);
  } catch (err) {
    postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};

ready.catch(err => postMessage({ type: "fatal", error: String(err && err.message || err) }));
