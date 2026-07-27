# LaTeX Live Preview

Vista previa local de LaTeX en el navegador con recompilacion automatica al guardar.

> Este repositorio contiene solo la herramienta. No incluye ningun documento
> `.tex` real: los archivos `.tex` y `.bib` estan en `.gitignore` para que
> puedas usar la herramienta con tus propios documentos sin subirlos aqui.

## Uso

1. Crea o copia tu propio `document.tex` en la raiz del proyecto (no se subira a git).
2. Ejecuta:

```powershell
npm run dev
```

3. Abre la URL que imprime la terminal, normalmente:

```text
http://localhost:3000
```

Cada vez que guardes `document.tex` o cualquier archivo `.tex`, `.bib`, `.sty` o `.cls` de la carpeta, el servidor recompila y el navegador se actualiza solo.

Si hay un compilador LaTeX disponible, veras el PDF real. Si no hay compilador, o si Tectonic tarda demasiado descargando paquetes, el navegador muestra una vista HTML del `.tex` para que puedas seguir viendo el contenido mientras editas.

El boton `TXT` descarga una version en texto plano del archivo actual.

## Cambiar el archivo principal

Puedes iniciar el servidor con otro archivo:

```powershell
node server.mjs apuntes.tex
```

## Motor LaTeX

El servidor intenta usar, en este orden:

1. `TECTONIC_PATH`, si defines esa variable de entorno.
2. `tectonic` si esta en el PATH.
3. El `tectonic.exe` incluido en el plugin local de LaTeX de Codex.
4. `latexmk` si esta en el PATH.
5. `pdflatex` si esta en el PATH.

Si el documento usa paquetes que no estan en cache, Tectonic puede necesitar internet para descargarlos. Para documentos grandes con bibliografia avanzada, lo ideal es instalar una distribucion completa de TeX Live o MiKTeX.
