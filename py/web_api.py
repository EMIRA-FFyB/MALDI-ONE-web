"""API de MALDI-ONE web (la llama worker.js dentro de Pyodide).

Lee, etiqueta y procesa con el mismo código que la app de escritorio: el detector de tipo y el
lector salen de maldi.pymaldi_backend / maldi.readers, y el etiquetado y la carga de cada espectro
(_infer_labels_from_name, _load_spectrum_from_source) se extraen tal cual de maldi/ui.py al armar
el paquete (ver tools/build_py_bundle.py). La lógica de nombres refleja MainWindow.add_files.
"""
from __future__ import annotations

import traceback
import uuid
from pathlib import Path

import numpy as np

from maldi import pymaldi_backend as _pm
from maldi.app_shared import _infer_labels_from_name, _is_peaklist_type, _load_spectrum_from_source
from maldi.processing import (apply_baseline, detect_peaks_maldi, normalize_max, normalize_tic, peak_prominence_ratio,
                              qc_peaklist, qc_raw, smooth_savgol)
from maldi.readers import detect_file_type as _native_detect, read_bruker_xml_spectra
from maldi.microbenet import build_microbenet_xml, peaks_for_export
from maldi.models import QCConfig, SpectrumData

TAB_FOR_TYPE = {
    "csv_peaklist": "csv",
    "txt_peaklist": "txt_vitek",
    "bruker_xml": "xml",
    "bruker_fid": "raw_bruker",
    "mzml_raw": "raw_vitek",
    "mzxml_raw": "mzxml",
}

# uid -> {"raw": SpectrumData, "proc": SpectrumData | None, "file_type": str}
SPECTRA: dict[str, dict] = {}


def warmup() -> None:
    """Importa pyMALDI y pyteomics durante la carga inicial, no en la primera lectura."""
    _pm.has_pymaldi()
    try:
        from pyteomics import mzml, mzxml  # noqa: F401
    except Exception:
        pass


def _detect(path: Path) -> str:
    if _pm.use_pymaldi_primary() and _pm.has_pymaldi():
        try:
            return _pm.detect_file_type(path)
        except Exception:
            return _native_detect(path)
    return _native_detect(path)


def _f64(a) -> bytes:
    return np.ascontiguousarray(np.asarray(a, dtype="<f8")).tobytes()


def _record(uid: str, meta: dict, spec: SpectrumData) -> dict:
    mz = np.asarray(spec.mz, dtype=float)
    it = np.asarray(spec.intensity, dtype=float)
    order = np.argsort(mz, kind="stable")
    if order.size and np.any(order != np.arange(order.size)):
        mz, it = mz[order], it[order]
    spec = SpectrumData(mz=mz, intensity=it, is_profile=bool(spec.is_profile))
    SPECTRA[uid] = {"raw": spec, "proc": None, "file_type": meta["file_type"]}
    rec = dict(meta)
    rec.update(uid=uid, is_profile=bool(spec.is_profile), n=int(mz.size), mz=_f64(mz), y=_f64(it))
    return rec


def load(entries: list[dict]) -> list[dict]:
    """entries: [{"path": "/data/...", "kind": "file" | "fid"}]. Devuelve un registro por espectro."""
    out: list[dict] = []
    for ent in entries:
        path = Path(ent["path"])
        try:
            file_type = "bruker_fid" if ent.get("kind") == "fid" else _detect(path)
            if file_type == "bruker_xml":
                for i, e in enumerate(read_bruker_xml_spectra(path)):
                    sample_name = str(e.get("sample_name", "") or "")
                    analyte_name = str(e.get("analyte_name", "") or f"Analyte_{i+1}")
                    display = sample_name or analyte_name or f"{path.stem}_{i+1}"
                    treatment, class_label, replica, inferred_sid = _infer_labels_from_name(display)
                    spec = e.get("spectrum")
                    if not isinstance(spec, SpectrumData):
                        continue
                    meta = dict(display_name=display, file_type="bruker_xml", tab="xml",
                                treatment=treatment, class_label=class_label, replica=replica,
                                sample_name=sample_name or inferred_sid, position=str(e.get("position", "") or ""),
                                source_id=str(e.get("source_id", f"analyte:{i}")), backend="native",
                                file_name=path.name, src=str(path))
                    out.append(_record(uuid.uuid4().hex, meta, spec))
                continue

            display_name = path.stem
            source_id = sample_name = position = ""
            if file_type == "bruker_fid":
                parts = path.parts
                if len(parts) >= 4:
                    sample_name, position, replica_hint = parts[-4], parts[-3], parts[-2]
                    display_name = f"{sample_name}_{position}_r{replica_hint}"
                else:
                    display_name = path.name
                source_id = display_name
            treatment, class_label, replica, inferred_sid = _infer_labels_from_name(display_name)
            if file_type == "bruker_fid" and not replica and "r" in display_name.lower():
                tail = display_name.lower().split("r")[-1]
                if tail.isdigit():
                    replica = tail
            sample_name = sample_name or inferred_sid
            spec, loaded_type, _scan_count, backend = _load_spectrum_from_source(path, file_type, source_id, 0)
            meta = dict(display_name=display_name, file_type=loaded_type or file_type,
                        tab=TAB_FOR_TYPE.get(file_type, "vitek"), treatment=treatment,
                        class_label=class_label, replica=replica, sample_name=sample_name,
                        position=position, source_id=source_id, backend=backend, file_name=path.name,
                        src=str(path))
            out.append(_record(uuid.uuid4().hex, meta, spec))
        except Exception as exc:
            out.append({"error": f"{type(exc).__name__}: {exc}", "file_name": path.name, "src": str(path),
                        "trace": traceback.format_exc()[-800:]})
    return out


def forget(uids: list[str]) -> None:
    for u in uids:
        SPECTRA.pop(u, None)


# ------------------------------------------------------------------ preprocesamiento
# Igual que _task_preprocess / _task_normalize de la app: se procesa el espectro de trabajo
# (el preprocesado si ya existe, así los pasos se acumulan) y el resultado queda como "proc".
PREPROCESS_TYPES = {"mzml_raw", "mzml_peaklist", "mzxml_raw", "bruker_fid"}


def _working(e: dict) -> SpectrumData:
    return e["proc"] if e["proc"] is not None else e["raw"]


def _set_proc(uid: str, spec: SpectrumData) -> dict:
    e = SPECTRA[uid]
    mz = np.asarray(spec.mz, dtype=float)
    it = np.asarray(spec.intensity, dtype=float)
    e["proc"] = SpectrumData(mz=mz, intensity=it, is_profile=bool(spec.is_profile))
    rec = {"uid": uid, "y": _f64(it)}
    raw_mz = np.asarray(e["raw"].mz, dtype=float)
    if mz.size != raw_mz.size or not np.array_equal(mz, raw_mz):
        rec["mz"] = _f64(mz)                       # solo si cambió el eje m/z
    return rec


def preprocess(uids: list[str], do_smooth: bool, window: int, poly: int, baseline_method: str,
               baseline_window: int, baseline_iterations: int) -> list[dict]:
    out: list[dict] = []
    for uid in uids:
        e = SPECTRA.get(uid)
        if e is None:
            continue
        file_type = e["file_type"]
        if file_type not in PREPROCESS_TYPES:
            out.append({"uid": uid, "skip": True})
            continue
        try:
            spec = _working(e)
            if _pm.has_pymaldi():
                processed = _pm.preprocess_raw(spec, file_type=file_type, do_smooth=do_smooth, window=window,
                                               poly=poly, baseline_method=baseline_method,
                                               baseline_window=baseline_window,
                                               baseline_iterations=baseline_iterations)
            else:
                intensity = spec.intensity
                if do_smooth:
                    intensity = smooth_savgol(intensity, window=window, polyorder=poly)
                if baseline_method.lower() != "none":
                    _, intensity = apply_baseline(spec.mz, intensity, baseline_method,
                                                  snip_iterations=baseline_iterations,
                                                  tophat_size=baseline_window, median_kernel=baseline_window)
                processed = SpectrumData(mz=spec.mz, intensity=intensity, is_profile=spec.is_profile)
            out.append(_set_proc(uid, processed))
        except Exception as exc:
            out.append({"uid": uid, "error": str(exc)})
    return out


def normalize(uids: list[str], method: str) -> list[dict]:
    out: list[dict] = []
    for uid in uids:
        e = SPECTRA.get(uid)
        if e is None:
            continue
        try:
            spec = _working(e)
            inten = normalize_tic(spec.intensity) if method == "tic" else normalize_max(spec.intensity)
            out.append(_set_proc(uid, SpectrumData(mz=spec.mz, intensity=inten, is_profile=spec.is_profile)))
        except Exception as exc:
            out.append({"uid": uid, "error": str(exc)})
    return out


# ------------------------------------------------------------------ detección de picos
RAW_TYPES = {"mzml_raw", "mzxml_raw", "bruker_fid"}


def detect_peaks(uids: list[str], method: str, half_window_size: int, snr: float, max_peaks: int,
                 baseline_subtract: str) -> list[dict]:
    """Como _task_detect_peaks: sobre el espectro de trabajo de cada RAW."""
    out: list[dict] = []
    for uid in uids:
        e = SPECTRA.get(uid)
        if e is None or e["file_type"] not in RAW_TYPES:
            continue
        try:
            spec = _working(e)
            _idx, px, py, _noise = detect_peaks_maldi(spec.mz, spec.intensity, method=method,
                                                      half_window_size=half_window_size, snr=snr,
                                                      max_peaks=max_peaks, baseline_subtract=baseline_subtract)
            out.append({"uid": uid, "mz": _f64(px), "y": _f64(py)})
        except Exception as exc:
            out.append({"uid": uid, "error": str(exc)})
    return out


TIED_PROMINENCE_MIN = 0.3   # como en la app: por debajo, el pico se dibuja punteado (hombro o picos pegados)


def tied_peaks(uids: list[str], method: str, half_window_size: int, snr: float, max_peaks: int,
               baseline_subtract: str) -> list[dict]:
    """Como MainWindow._tied_peaks: ápices de los picos detectados sobre el espectro de trabajo y si cada
    uno es claro (prominencia relativa >= 0,3). clear: un byte por pico (1 = claro, 0 = dudoso)."""
    out: list[dict] = []
    for uid in uids:
        e = SPECTRA.get(uid)
        if e is None or e["file_type"] not in RAW_TYPES:
            continue
        try:
            spec = _working(e)
            idx, _px, _py, _noise = detect_peaks_maldi(spec.mz, spec.intensity, method=method,
                                                       half_window_size=half_window_size, snr=snr,
                                                       max_peaks=max_peaks, baseline_subtract=baseline_subtract)
            idx = np.asarray(idx, dtype=int)
            ratio = peak_prominence_ratio(spec.mz, spec.intensity, idx, baseline_subtract=baseline_subtract,
                                          half_window_size=half_window_size)
            clear = (ratio >= TIED_PROMINENCE_MIN).astype(np.uint8)
            out.append({"uid": uid, "mz": _f64(np.asarray(spec.mz)[idx]), "y": _f64(np.asarray(spec.intensity)[idx]),
                        "clear": clear.tobytes()})
        except Exception as exc:
            out.append({"uid": uid, "error": str(exc)})
    return out


# ------------------------------------------------------------------ QC
def qc(uids: list[str], min_points: int, min_peaks: int) -> list[dict]:
    """Como _task_apply_qc: sobre el espectro original (no el preprocesado)."""
    cfg = QCConfig(min_points=int(min_points), min_peaks=int(min_peaks))
    out: list[dict] = []
    for uid in uids:
        e = SPECTRA.get(uid)
        if e is None:
            continue
        spec = e["raw"]
        try:
            status = qc_peaklist(spec, cfg) if _is_peaklist_type(e["file_type"]) else qc_raw(spec, cfg)
        except Exception as exc:
            status = f"ERR: {exc}"
        out.append({"uid": uid, "qc": status})
    return out


# ------------------------------------------------------------------ MicrobeNET
def microbenet(items: list[dict], project_name: str) -> dict:
    """Como show_microbenet_dialog._convert: un XML batch con un <Analyte> por espectro.
    items: [{"uid", "name" (labeled_name), "display"}]."""
    analytes: list[dict] = []
    errors: list[str] = []
    for it in items:
        e = SPECTRA.get(it["uid"])
        if e is None:
            continue
        disp = it["display"]
        try:
            spec = _working(e)                      # _best_spectrum: el preprocesado si existe
            if spec.mz.size == 0:
                errors.append(f"{disp}: sin datos")
                continue
            mz, inten = peaks_for_export(spec, file_type=e["file_type"])
            if mz.size == 0:
                errors.append(f"{disp}: 0 picos en 2000–20000")
                continue
            analytes.append({"name": it["name"], "mz": mz, "intensity": inten})
        except Exception as exc:
            errors.append(f"{disp}: {exc}")
    xml = build_microbenet_xml(analytes, project_name=project_name) if analytes else b""
    return {"xml": xml, "n": len(analytes), "errors": errors}
