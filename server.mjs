import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const texFile = resolve(root, process.argv[2] || "document.tex");
const buildDir = join(root, ".latex-build");
const publicDir = join(root, "public");
const baseName = basename(texFile, extname(texFile));
const pdfFile = join(buildDir, `${baseName}.pdf`);
const portStart = Number(process.env.PORT || 3000);
const clients = new Set();

let state = {
  status: "building",
  texFile: basename(texFile),
  pdfPath: `/pdf/${baseName}.pdf`,
  htmlPath: "/preview",
  textPath: "/export.txt",
  viewerPath: "/preview",
  stats: {
    words: 0,
    characters: 0,
    charactersNoSpaces: 0
  },
  log: "Esperando primera compilacion...",
  updatedAt: null
};

let compiling = false;
let queued = false;
let debounceTimer = null;
let watcher = null;

if (!existsSync(texFile)) {
  console.error(`No existe el archivo LaTeX: ${texFile}`);
  process.exit(1);
}

mkdirSync(buildDir, { recursive: true });

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function broadcast() {
  const payload = `data: ${JSON.stringify(state)}\n\n`;
  for (const client of clients) {
    client.write(payload);
  }
}

function updateState(next) {
  state = { ...state, ...next };
  broadcast();
}

function isWatchedFile(filePath) {
  const ext = extname(filePath).toLowerCase();
  return [".tex", ".bib", ".sty", ".cls"].includes(ext);
}

function findBundledTectonic() {
  const userProfile = process.env.USERPROFILE || process.env.HOME;
  if (!userProfile) return null;

  const candidatesRoot = join(userProfile, ".codex", "plugins", "cache", "openai-bundled", "latex");
  if (!existsSync(candidatesRoot)) return null;

  const stack = [candidatesRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.name.toLowerCase() === "tectonic.exe") {
        return fullPath;
      }
    }
  }

  return null;
}

function commandExists(command) {
  return new Promise((resolveCommand) => {
    const probe = process.platform === "win32"
      ? spawn("where.exe", [command], { windowsHide: true })
      : spawn("which", [command]);

    probe.on("error", () => resolveCommand(false));
    probe.on("close", (code) => resolveCommand(code === 0));
  });
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stripComments(source) {
  return source
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^\\])%.*/, "$1"))
    .join("\n");
}

function extractCommand(source, command, fallback = "") {
  const match = source.match(new RegExp(`\\\\${command}\\s*\\{([^}]*)\\}`));
  return match ? match[1].trim() : fallback;
}

function extractDocumentBody(source) {
  const match = source.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/);
  return match ? match[1] : source;
}

function renderMath(mathSource) {
  let html = escapeHtml(mathSource.trim());
  const greek = {
    "\\alpha": "alpha",
    "\\beta": "beta",
    "\\gamma": "gamma",
    "\\delta": "delta",
    "\\epsilon": "epsilon",
    "\\lambda": "lambda",
    "\\mu": "mu",
    "\\pi": "pi",
    "\\sigma": "sigma",
    "\\theta": "theta",
    "\\omega": "omega"
  };

  for (const [tex, name] of Object.entries(greek)) {
    html = html.replaceAll(escapeHtml(tex), `&${name};`);
  }

  html = html
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '<span class="frac"><span>$1</span><span>$2</span></span>')
    .replace(/\^\{([^{}]+)\}/g, "<sup>$1</sup>")
    .replace(/_\{([^{}]+)\}/g, "<sub>$1</sub>")
    .replace(/\^([A-Za-z0-9+\-=])/g, "<sup>$1</sup>")
    .replace(/_([A-Za-z0-9+\-=])/g, "<sub>$1</sub>")
    .replace(/\\sqrt\{([^{}]+)\}/g, '&radic;<span class="sqrt">$1</span>')
    .replaceAll("\\times", "&times;")
    .replaceAll("\\cdot", "&middot;")
    .replaceAll("\\leq", "&le;")
    .replaceAll("\\geq", "&ge;")
    .replaceAll("\\neq", "&ne;");

  return html;
}

function renderInline(text) {
  let html = escapeHtml(text);
  const today = new Intl.DateTimeFormat("es", { dateStyle: "long" }).format(new Date());
  html = html
    .replaceAll("\\today", today)
    .replace(/\\textbf\{([^{}]+)\}/g, "<strong>$1</strong>")
    .replace(/\\emph\{([^{}]+)\}/g, "<em>$1</em>")
    .replace(/\\textit\{([^{}]+)\}/g, "<em>$1</em>")
    .replace(/\\href\{([^{}]+)\}\{([^{}]+)\}/g, '<a href="$1">$2</a>')
    .replace(/\$([^$]+)\$/g, (_match, math) => `<span class="math">${renderMath(math)}</span>`);
  return html;
}

function renderLatexToHtml(source) {
  const cleanSource = stripComments(source);
  const title = extractCommand(cleanSource, "title", basename(texFile));
  const author = extractCommand(cleanSource, "author");
  const date = extractCommand(cleanSource, "date");
  let body = extractDocumentBody(cleanSource)
    .replace(/\\maketitle/g, `\\__titleblock{${title}}{${author}}{${date}}`)
    .replace(/\\\[((?:.|\n)*?)\\\]/g, (_match, math) => `<div class="equation">${renderMath(math)}</div>`)
    .replace(/\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g, (_match, math) => `<div class="equation">${renderMath(math)}</div>`)
    .replace(/\\begin\{itemize\}([\s\S]*?)\\end\{itemize\}/g, (_match, items) => {
      const renderedItems = items
        .split(/\\item/g)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => `<li>${renderInline(item)}</li>`)
        .join("");
      return `<ul>${renderedItems}</ul>`;
    });

  const blocks = [];
  const lines = body.split(/\n{2,}/);

  for (const rawBlock of lines) {
    const block = rawBlock.trim();
    if (!block) continue;

    let match = block.match(/^\\__titleblock\{([^{}]*)\}\{([^{}]*)\}\{([^{}]*)\}$/);
    if (match) {
      blocks.push(`<header class="doc-title"><h1>${renderInline(match[1])}</h1>${match[2] ? `<p>${renderInline(match[2])}</p>` : ""}${match[3] ? `<time>${renderInline(match[3])}</time>` : ""}</header>`);
      continue;
    }

    match = block.match(/^\\section\{([^{}]+)\}/);
    if (match) {
      blocks.push(`<h2>${renderInline(match[1])}</h2>`);
      const rest = block.replace(/^\\section\{([^{}]+)\}/, "").trim();
      if (rest) blocks.push(`<p>${renderInline(rest)}</p>`);
      continue;
    }

    match = block.match(/^\\subsection\{([^{}]+)\}/);
    if (match) {
      blocks.push(`<h3>${renderInline(match[1])}</h3>`);
      const rest = block.replace(/^\\subsection\{([^{}]+)\}/, "").trim();
      if (rest) blocks.push(`<p>${renderInline(rest)}</p>`);
      continue;
    }

    if (block.startsWith("<div") || block.startsWith("<ul")) {
      blocks.push(block);
      continue;
    }

    blocks.push(`<p>${renderInline(block)}</p>`);
  }

  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      body { margin: 0; background: #eef2f4; color: #172026; font-family: Georgia, "Times New Roman", serif; }
      article { width: min(840px, calc(100vw - 32px)); min-height: calc(100vh - 32px); margin: 16px auto; padding: 52px 60px; background: white; box-shadow: 0 12px 35px rgba(23, 32, 38, 0.16); }
      .doc-title { text-align: center; margin-bottom: 36px; }
      .doc-title h1 { margin: 0 0 8px; font-size: 30px; }
      .doc-title p, .doc-title time { display: block; margin: 3px 0; color: #52606b; }
      h2 { margin: 30px 0 10px; font-size: 22px; }
      h3 { margin: 24px 0 8px; font-size: 18px; }
      p, li { font-size: 17px; line-height: 1.65; }
      .math, .equation { font-family: "Cambria Math", Cambria, Georgia, serif; }
      .equation { margin: 22px 0; text-align: center; font-size: 20px; }
      .frac { display: inline-grid; grid-template-rows: auto auto; vertical-align: middle; text-align: center; line-height: 1.1; }
      .frac span:first-child { border-bottom: 1px solid currentColor; padding: 0 4px 2px; }
      .frac span:last-child { padding: 2px 4px 0; }
      .sqrt { border-top: 1px solid currentColor; padding-left: 2px; }
      @media (max-width: 700px) { article { width: 100vw; min-height: 100vh; margin: 0; padding: 32px 24px; } }
    </style>
  </head>
  <body>
    <article>${blocks.join("\n")}</article>
  </body>
</html>`;
}

function renderLatexToText(source) {
  const cleanSource = stripComments(source);
  const title = extractCommand(cleanSource, "title");
  const author = extractCommand(cleanSource, "author");
  const date = extractCommand(cleanSource, "date");
  const today = new Intl.DateTimeFormat("es", { dateStyle: "long" }).format(new Date());
  let body = extractDocumentBody(cleanSource);

  if (title || author || date) {
    const titleBlock = [title, author, date.replaceAll("\\today", today)]
      .filter(Boolean)
      .join("\n");
    body = body.replace(/\\maketitle/g, `${titleBlock}\n\n`);
  }

  body = body
    .replace(/\\\[((?:.|\n)*?)\\\]/g, "\n$1\n")
    .replace(/\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g, "\n$1\n")
    .replace(/\\begin\{itemize\}([\s\S]*?)\\end\{itemize\}/g, (_match, items) => {
      return items
        .split(/\\item/g)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => `- ${item}`)
        .join("\n");
    })
    .replace(/\\section\{([^{}]+)\}/g, "\n$1\n")
    .replace(/\\subsection\{([^{}]+)\}/g, "\n$1\n")
    .replace(/\\subsubsection\{([^{}]+)\}/g, "\n$1\n")
    .replace(/\\textbf\{([^{}]+)\}/g, "$1")
    .replace(/\\emph\{([^{}]+)\}/g, "$1")
    .replace(/\\textit\{([^{}]+)\}/g, "$1")
    .replace(/\\href\{([^{}]+)\}\{([^{}]+)\}/g, "$2 ($1)")
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, "$1/$2")
    .replace(/\\sqrt\{([^{}]+)\}/g, "sqrt($1)")
    .replaceAll("\\today", today)
    .replaceAll("\\times", "x")
    .replaceAll("\\cdot", "*")
    .replaceAll("\\leq", "<=")
    .replaceAll("\\geq", ">=")
    .replaceAll("\\neq", "!=")
    .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})?/g, "")
    .replace(/[{}]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return `${body}\n`;
}

function getTextStats(source) {
  const text = renderLatexToText(source)
    .replace(/\s+/g, " ")
    .trim();
  const words = text ? text.match(/[A-Za-zÀ-ÿ0-9]+(?:['’-][A-Za-zÀ-ÿ0-9]+)*/g) || [] : [];

  return {
    words: words.length,
    characters: text.length,
    charactersNoSpaces: text.replace(/\s/g, "").length
  };
}

async function refreshStats() {
  try {
    const source = await readFile(texFile, "utf8");
    return getTextStats(source);
  } catch {
    return state.stats;
  }
}

async function pickCompiler() {
  if (process.env.TECTONIC_PATH && existsSync(process.env.TECTONIC_PATH)) {
    return {
      name: "tectonic",
      command: process.env.TECTONIC_PATH,
      args: ["--keep-logs", "--keep-intermediates", "--outdir", buildDir, texFile]
    };
  }

  if (await commandExists("tectonic")) {
    return {
      name: "tectonic",
      command: "tectonic",
      args: ["--keep-logs", "--keep-intermediates", "--outdir", buildDir, texFile]
    };
  }

  const bundled = findBundledTectonic();
  if (bundled) {
    return {
      name: "tectonic",
      command: bundled,
      args: ["--keep-logs", "--keep-intermediates", "--outdir", buildDir, texFile]
    };
  }

  if (await commandExists("latexmk")) {
    return {
      name: "latexmk",
      command: "latexmk",
      args: ["-pdf", "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", `-outdir=${buildDir}`, texFile]
    };
  }

  if (await commandExists("pdflatex")) {
    return {
      name: "pdflatex",
      command: "pdflatex",
      args: ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", `-output-directory=${buildDir}`, texFile],
      repeat: 2
    };
  }

  return null;
}

function runProcess(command, args, timeoutMs = 20000) {
  return new Promise((resolveProcess) => {
    const child = spawn(command, args, { cwd: root, windowsHide: true });
    let output = "";
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolveProcess({
        code: 124,
        output: `${output}\nLa compilacion supero ${Math.round(timeoutMs / 1000)} segundos. Si Tectonic esta descargando paquetes, instala TeX Live/MiKTeX o vuelve a intentar con internet disponible.`
      });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolveProcess({ code: 1, output: error.message });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolveProcess({ code, output });
    });
  });
}

async function compile() {
  if (compiling) {
    queued = true;
    return;
  }

  compiling = true;
  queued = false;
  updateState({
    status: "building",
    stats: await refreshStats(),
    log: "Compilando...",
    updatedAt: new Date().toISOString()
  });

  const compiler = await pickCompiler();
  if (!compiler) {
    compiling = false;
    updateState({
      status: "preview",
      viewerPath: state.htmlPath,
      stats: await refreshStats(),
      log: "No encontre un compilador LaTeX. Mostrando vista HTML. Instala Tectonic, TeX Live o MiKTeX, o define TECTONIC_PATH para obtener PDF.",
      updatedAt: new Date().toISOString()
    });
    return;
  }

  let result = { code: 0, output: "" };
  const runs = compiler.repeat || 1;

  for (let index = 0; index < runs; index += 1) {
    result = await runProcess(compiler.command, compiler.args);
    if (result.code !== 0) break;
  }

  const header = `Motor: ${compiler.name}\nArchivo: ${texFile}\n\n`;
  if (result.code === 0 && existsSync(pdfFile)) {
    const stats = statSync(pdfFile);
    updateState({
      status: "success",
      viewerPath: state.pdfPath,
      stats: await refreshStats(),
      log: `${header}${result.output || "Compilacion correcta."}`,
      updatedAt: new Date(stats.mtimeMs).toISOString()
    });
  } else {
    updateState({
      status: "preview",
      viewerPath: state.htmlPath,
      stats: await refreshStats(),
      log: `${header}${result.output || "La compilacion fallo sin salida adicional."}\n\nMostrando vista HTML mientras corriges o configuras el compilador.`,
      updatedAt: new Date().toISOString()
    });
  }

  compiling = false;

  if (queued) {
    compile();
  }
}

function scheduleCompile() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(compile, 250);
}

function startWatcher() {
  watcher = watch(root, { recursive: true }, (eventType, fileName) => {
    if (!fileName) return;
    const normalized = String(fileName).replaceAll("\\", "/");
    if (normalized.startsWith(".latex-build/") || normalized.startsWith(".git/") || normalized.startsWith("node_modules/")) {
      return;
    }

    if (isWatchedFile(normalized)) {
      scheduleCompile();
    }
  });

  watcher.on("error", (error) => {
    updateState({
      status: "error",
      log: `El watcher fallo: ${error.message}`,
      updatedAt: new Date().toISOString()
    });
  });
}

async function serveStatic(response, filePath, contentType) {
  try {
    const body = await readFile(filePath);
    response.writeHead(200, { "content-type": contentType });
    response.end(body);
  } catch {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("No encontrado");
  }
}

function createApp() {
  return createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");

    if (url.pathname === "/") {
      await serveStatic(response, join(publicDir, "index.html"), "text/html; charset=utf-8");
      return;
    }

    if (url.pathname === "/state") {
      sendJson(response, 200, state);
      return;
    }

    if (url.pathname === "/preview") {
      try {
        const source = await readFile(texFile, "utf8");
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(renderLatexToHtml(source));
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        response.end(error.message);
      }
      return;
    }

    if (url.pathname === "/export.txt") {
      try {
        const source = await readFile(texFile, "utf8");
        response.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": `attachment; filename="${baseName}.txt"`
        });
        response.end(renderLatexToText(source));
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        response.end(error.message);
      }
      return;
    }

    if (url.pathname === "/events") {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "connection": "keep-alive"
      });
      response.write(`data: ${JSON.stringify(state)}\n\n`);
      clients.add(response);
      request.on("close", () => clients.delete(response));
      return;
    }

    if (url.pathname === state.pdfPath) {
      await serveStatic(response, pdfFile, "application/pdf");
      return;
    }

    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("No encontrado");
  });
}

function listen(port) {
  const app = createApp();
  app.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      listen(port + 1);
      return;
    }
    throw error;
  });

  app.listen(port, () => {
    console.log(`LaTeX Live Preview`);
    console.log(`Archivo: ${texFile}`);
    console.log(`URL: http://localhost:${port}`);
    startWatcher();
    compile();
  });
}

listen(portStart);
