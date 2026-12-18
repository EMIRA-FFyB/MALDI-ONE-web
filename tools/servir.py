"""Sirve MALDI-ONE web en http://localhost:8000 sin que el navegador guarde copias viejas.

python3 -m http.server no manda encabezados de caché, así que Safari y Chrome pueden seguir usando
index.html o los .js de antes después de una actualización. Este servidor pide revalidar todo.

Uso (desde la carpeta MALDI-ONE-web): python3 tools/servir.py [puerto]
"""
from __future__ import annotations

import functools
import http.server
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class SinCache(http.server.SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f"MALDI-ONE web en http://localhost:{port}  (Ctrl+C para cerrar)")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(SinCache, directory=str(ROOT))).serve_forever()
