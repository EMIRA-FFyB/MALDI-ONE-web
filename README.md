# MALDI-ONE web

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.24651427.svg)](https://doi.org/10.5281/zenodo.24651427)

Visualización y preprocesamiento de espectros MALDI-TOF en el navegador. Es la versión web de MALDI-ONE
(Open Network Explorer).

**Usala acá: https://emira.ffyb.uba.ar/MALDI-ONE-web/**

## Qué hace

- Abre carpetas `fid` de Bruker, mzML (listas de picos y espectros de perfil de VITEK MS), mzXML, XML de Bruker y
  listas de picos TXT o CSV, y los ordena en pestañas según el tipo de dato.
- Preprocesa los espectros: suavizado (Savitzky-Golay), sustracción de línea de base, normalización y detección de
  señales.
- Gráfico interactivo con zoom y desplazamiento por eje, etiquetas de señales y listas de picos como barras o línea.
- Tabla de señales con picos agregados a mano, control de calidad, señales biomarcadoras y etiquetado de muestras.
- Exporta los espectros al formato XML de MicrobeNet.

El análisis estadístico avanzado y el aprendizaje automático están en la aplicación de escritorio MALDI-ONE
(doi:10.5281/zenodo.24650852).

## Privacidad

Todo el cálculo se hace en tu computadora: Python corre dentro del navegador (Pyodide). Los espectros no se suben a
ningún servidor. Solo hace falta conexión a internet para cargar la página.

## Usarla en la computadora

```bash
python3 tools/servir.py
```

y abrir http://localhost:8000.

## Cómo citar

Martínez, J. A., Figueroa-Espinosa, R., Barraza, L. y Di Conza, J. A. (2026). *MALDI-ONE web: visualización y
preprocesamiento de espectros MALDI-TOF en el navegador* [Software]. EMIRA. https://doi.org/10.5281/zenodo.24651427

Ese DOI apunta siempre a la última versión. Para citar la versión 1.0-beta.1: https://doi.org/10.5281/zenodo.25390063.
Si la usás en un trabajo, citá también pyMALDI (doi:10.5281/zenodo.23349846) y MALDIquant (Gibb S, Strimmer K.
*Bioinformatics* 2012;28:2270–2271).

## Créditos

Desarrollado por **EMIRA** (IBaViM, Cátedra de Microbiología, FFyB-UBA): Jerson Andrés Martínez,
Roque Figueroa-Espinosa, Lautaro Barraza y José Alejandro Di Conza.

Agradecimientos: Claude (Anthropic) asistió en la corrección de código y en la interfaz para Windows y macOS.

Es una herramienta de investigación: no reemplaza los métodos de referencia.

## Licencia

[Apache 2.0](LICENSE). Cualquier copia o versión modificada debe conservar el archivo [NOTICE](NOTICE).
pyMALDI, incluido en `py/maldi_core.zip`, tiene licencia MIT ([py/LICENSE-pyMALDI.txt](py/LICENSE-pyMALDI.txt)).
