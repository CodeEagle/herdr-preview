// Combined and extended from jeffarese/herdr-remote-open (MIT) and hpeng526/herdr-file-jump (Apache-2.0).
// Pure routing, protocol, path/coordinate parsing, image header inspection, and loading state logic.
// Free of Herdr runtime imports so `node --test` can exercise every branch directly.

// ---------------------------------------------------------------------------
// Terminal label protocol for remote `herdr-open` compatibility (MUST NOT rename prefix!)
//   remote-open.req.<id>        {"v":1,"id","t","arg","cwd"}, put there by herdr-open
//   remote-open.bid.<id>.<mac>  when someone last used Herdr on that Mac (ms)
//   remote-open.ack.<id>        the Mac that takes it
export const PREFIX = "remote-open.";
export const REQ = "remote-open.req.";
export const ACK = "remote-open.ack.";
export const BID = "remote-open.bid.";
export const reqKey = (id) => `${REQ}${id}`;
export const ackKey = (id) => `${ACK}${id}`;
export const bidKey = (id, app) => `${BID}${id}.${app}`;

export const TAKE_WITHIN = 1800;
export const STALE_MS = 120_000;

// Shared state keys for herdr-preview
export const MOD = "herdr-preview";
export const LOADING_KEY = "herdr-preview.loading";
export const WAKE_KEY = "herdr-preview.wake";
export const CANCELLED_KEY = "herdr-preview.cancelled";
export const OPEN_CODE_KEY = "herdr-preview.open-code";
export const OPEN_WEB_KEY = "herdr-preview.open-web";
export const REQUEST_TTL = 15_000;
export const LOAD_TTL_MS = 45_000;

export const INLINE_MAX = 256 * 1024;
export const MAX_FILE = 100 * 1024 * 1024;
export const VIDEO_MAX = 250 * 1024 * 1024;
export const CODE_MAX = 50 * 1024 * 1024;

export const AUTH_SECONDS = 600;
export const IDLE_MINUTES = 5;
export const IDLE_MS = IDLE_MINUTES * 60_000;
export const CHECK_MS = 20_000;

// ---------------------------------------------------------------------------
// File types & routing classification

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
const IMAGE_RE = new RegExp(`\\.(${IMAGE_EXTS.join("|")})$`, "i");
export const isImage = (path) => IMAGE_RE.test(path ?? "");

export const MARKDOWN_EXTS = ["md", "markdown"];
const MARKDOWN_RE = new RegExp(`\\.(${MARKDOWN_EXTS.join("|")})$`, "i");
export const isMarkdown = (path) => MARKDOWN_RE.test(path ?? "");
export const MARKDOWN_MAX = 50 * 1024 * 1024;

export const HTML_EXTS = ["html", "htm"];
const HTML_RE = new RegExp(`\\.(${HTML_EXTS.join("|")})$`, "i");
export const isHtml = (path) => HTML_RE.test(path ?? "");
export const HTML_MAX = 50 * 1024 * 1024;

export const VIDEO_EXTS = ["mp4", "webm", "mov", "m4v", "ogv", "mkv"];
const VIDEO_RE = new RegExp(`\\.(${VIDEO_EXTS.join("|")})$`, "i");
export const isVideo = (path) => VIDEO_RE.test(path ?? "");

// Binary/rich documents opened via macOS default app (/usr/bin/open) after remote caching.
export const EXTERNAL_DOC_EXTS = ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "epub", "rtf"];
const EXTERNAL_DOC_RE = new RegExp(`\\.(${EXTERNAL_DOC_EXTS.join("|")})$`, "i");
export const isExternalDoc = (path) => EXTERNAL_DOC_RE.test(path ?? "");

// Safe document extensions allowed when an untrusted remote program invokes `herdr-open` via labels.
export const DOC_EXTS = ["pdf", "txt", "csv", "json", "log"];
const DOC_RE = new RegExp(`\\.(${DOC_EXTS.join("|")})$`, "i");
export const isDocument = (path) => DOC_RE.test(path ?? "");

// Files with rich previews in Herdr (also discovered for right-click menu & gallery).
export const isViewable = (path) => isImage(path) || isMarkdown(path) || isHtml(path) || isVideo(path);

// Allowed targets for remote `herdr-open` label requests (no executables or scripts).
export const opensHere = (path) => isViewable(path) || isDocument(path);

export function artifactAction(path) {
  if (!/(?:^|\/)\.codex-artifacts\//.test(path ?? "")) return null;
  if (/\.html?$/i.test(path)) return "preview";
  if (/\.zip$/i.test(path)) return "download";
  if (/\.command$/i.test(path)) return "source";
  return null;
}

export const codexAction = (path) => (/\.(zip|dmg)$/i.test(path ?? "") ? "download" : artifactAction(path));

// Unified preview category for Cmd+Click, Files sidebar, Right-click menu, Gallery, and Codex links:
// "image" | "video" | "markdown" | "html" | "document" | "download" | "code"
export function fileCategory(path, { codex = false } = {}) {
  const action = codex ? codexAction(path) : artifactAction(path);
  if (action === "download") return "download";
  if (action === "source") return "code";
  if (action === "preview") return "html";
  if (isImage(path)) return "image";
  if (isVideo(path)) return "video";
  if (isMarkdown(path)) return "markdown";
  if (isHtml(path)) return "html";
  if (isExternalDoc(path)) return "document";
  return "code";
}

// ---------------------------------------------------------------------------
// Protocol request & bid helpers

export const hasControl = (s) => /[\u0000-\u001f\u007f]/.test(s);
const validPath = (p) => typeof p === "string" && p.length > 0 && p.length <= 4096 && !hasControl(p);
const posInt = (n) => (Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff ? n : null);

export function parseRequest(value) {
  if (typeof value !== "string" || value.length > 16384) return null;
  let r;
  try {
    r = JSON.parse(value);
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || r.v !== 1) return null;
  if (typeof r.id !== "string" || !/^[0-9a-f]{6,32}$/.test(r.id)) return null;
  if (typeof r.arg !== "string" || r.arg === "" || hasControl(r.arg)) return null;
  const cwd = typeof r.cwd === "string" && r.cwd.startsWith("/") && !hasControl(r.cwd) ? r.cwd : null;
  return { id: r.id, t: Number.isFinite(r.t) ? r.t : 0, arg: r.arg, cwd };
}

export function requestsIn(labels) {
  const out = [];
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (!key.startsWith(REQ)) continue;
    const req = parseRequest(value);
    if (req && req.id === key.slice(REQ.length)) out.push(req);
  }
  return out;
}

export function splitAddress(address) {
  const i = (address ?? "").lastIndexOf("/");
  return i < 0 ? { machine: null, id: address } : { machine: address.slice(0, i), id: address.slice(i + 1) };
}

export function normalize(path) {
  const out = [];
  for (const part of String(path ?? "").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

export function absolutePath(path, cwd, homeDir = null) {
  if (!validPath(path)) return null;
  if (path.startsWith("/")) return path;
  const useHome = path.startsWith("~/");
  const prefix = useHome ? homeDir : cwd;
  if (!validPath(prefix) || !prefix.startsWith("/")) return null;
  return `${prefix.replace(/\/+$/, "")}/${useHome ? path.slice(2) : path}`;
}

export function classify(arg, cwd) {
  if (typeof arg !== "string" || !arg || hasControl(arg)) return null;
  if (/^https?:\/\//i.test(arg)) {
    let url;
    try {
      url = new URL(arg);
    } catch {
      return null;
    }
    return url.hostname ? { kind: "web", url: url.href } : null;
  }
  if (/^file:\/\//i.test(arg)) {
    let url;
    try {
      url = new URL(arg);
    } catch {
      return null;
    }
    if (url.hostname && url.hostname.toLowerCase() !== "localhost") return null;
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    return path.startsWith("/") && !hasControl(path) ? { kind: "file", path: normalize(path) } : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(arg)) return null;
  if (arg.startsWith("/")) return { kind: "file", path: normalize(arg) };
  if (cwd) return { kind: "file", path: normalize(`${cwd}/${arg}`) };
  return null;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
export const isLoopback = (host) => LOOPBACK.has((host ?? "").toLowerCase());

function loopbackPort(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !isLoopback(url.hostname) || !url.port) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { port, host: url.hostname === "[::1]" ? "::1" : url.hostname.toLowerCase() };
}

const paramKey = (k) => k.toLowerCase().replace(/[_-]/g, "");
const REDIRECT = new Set(["redirecturi", "redirecturl", "redirect", "redirectto", "callback", "callbackurl", "returnto", "returnurl"]);
const CARRIES = new Set([...REDIRECT, "continue", "next", "target", "url", "goto", "dest", "destination", "fromuri"]);

function params(url) {
  const out = [...url.searchParams.entries()];
  if (url.hash.length > 1) {
    try {
      out.push(...new URLSearchParams(url.hash.slice(1)).entries());
    } catch {
      // ignore non-query fragment
    }
  }
  return out;
}

const callbackIn = (url) => {
  for (const [k, v] of params(url)) {
    if (!REDIRECT.has(paramKey(k))) continue;
    const hit = loopbackPort(v);
    if (hit) return hit;
  }
  return null;
};

export function rewriteLoopbackUrl(href, localPort) {
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) return href;
  try {
    const u = new URL(href);
    if (!isLoopback(u.hostname)) return href;
    u.port = String(localPort);
    return u.href;
  } catch {
    return href;
  }
}

export function loopbackTarget(href) {
  const direct = loopbackPort(href);
  if (direct) return { ...direct, auth: false };
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  const hit = callbackIn(url);
  if (hit) return { ...hit, auth: true };
  for (const [k, v] of params(url)) {
    if (!CARRIES.has(paramKey(k)) || !/^https?:\/\//i.test(v)) continue;
    let inner;
    try {
      inner = new URL(v);
    } catch {
      continue;
    }
    const deep = callbackIn(inner);
    if (deep) return { ...deep, auth: true };
  }
  return null;
}

export function bidsFor(labels, id) {
  const pre = `${BID}${id}.`;
  const out = [];
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (key.startsWith(pre) && key.length > pre.length) out.push({ app: key.slice(pre.length), at: Number(value) || 0 });
  }
  return out;
}

export function winner(bids) {
  let best = null;
  for (const b of bids) if (!best || b.at > best.at || (b.at === best.at && b.app < best.app)) best = b;
  return best?.app ?? null;
}

export const ackOf = (labels, id) => (typeof labels?.[ackKey(id)] === "string" ? labels[ackKey(id)] : null);

export const appName = (host, tag = "") => `${baseAppName(host)}${tag ? `-${tag}` : ""}`;
const baseAppName = (host) => (host ?? "").trim().toLowerCase().replace(/\..*$/, "").replace(/[^a-z0-9-]/g, "-").slice(0, 40) || "herdr";

// ---------------------------------------------------------------------------
// Unified link & coordinate parsing (supports both local machine===null and remote machine!==null)

const LINE_ANCHOR_RE = /^L([1-9]\d*)(?:-L?[1-9]\d*)?$/i;
const COORD_SUFFIX_RE = /(?:#L([1-9]\d*)(?:-L?[1-9]\d*)?|:([1-9]\d*)-L?[1-9]\d*|:([1-9]\d*)(?::([1-9]\d*))?(?:-[1-9]\d*(?::[1-9]\d*)?)?)\.?$/i;

export function parseFileLink(link, machine = null) {
  if (!link || (link.kind !== "file" && link.kind !== "url")) return null;
  const rawInput = link.kind === "url" ? (link.url ?? link.raw) : link.raw;
  if (!validPath(rawInput)) return null;

  const isSandbox = /^sandbox:/i.test(rawInput);
  const isFileUri = /^file:/i.test(rawInput);
  if (link.kind === "url" && !isSandbox && !isFileUri) return null;

  let path = rawInput;
  let line = posInt(link.line);
  let column = line ? posInt(link.column) : null;

  if (isFileUri) {
    const uri =
      /^file:\/\/([^/]*)(\/[^?#]*)(?:\?[^#]*)?(?:#(.*))?$/i.exec(path) ??
      /^file:()(\/[^?#]*)(?:\?[^#]*)?(?:#(.*))?$/i.exec(path);
    if (!uri) return null;
    const host = uri[1] ?? "";
    if (host && ![machine, "localhost"].some((h) => h && h.toLowerCase() === host.toLowerCase())) return null;
    try {
      path = decodeURIComponent(uri[2]);
    } catch {
      return null;
    }
    const anchor = uri[3]?.match(LINE_ANCHOR_RE);
    line = anchor ? posInt(Number(anchor[1])) : null;
    column = null;
    if (!line) {
      const tail = COORD_SUFFIX_RE.exec(path);
      if (tail) {
        line = posInt(Number(tail[1] ?? tail[2] ?? tail[3]));
        column = line && tail[4] ? posInt(Number(tail[4])) : null;
        path = path.slice(0, tail.index);
      }
    }
  } else if (isSandbox) {
    const uri = /^sandbox:(\/(?!\/)[^?#]+)(?:\?[^#]*)?(?:#(.*))?$/i.exec(path);
    if (!uri) return null;
    try {
      path = decodeURIComponent(uri[1]);
    } catch {
      return null;
    }
    if (path.startsWith("//")) return null;
    const anchor = uri[2]?.match(LINE_ANCHOR_RE);
    if (anchor) {
      line = posInt(Number(anchor[1]));
      column = null;
    } else {
      const tail = COORD_SUFFIX_RE.exec(path);
      if (tail) {
        line = posInt(Number(tail[1] ?? tail[2] ?? tail[3]));
        column = line && tail[4] ? posInt(Number(tail[4])) : null;
        path = path.slice(0, tail.index);
      }
    }
  } else {
    // Plain file link
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
    if (validPath(link.path)) {
      // Herdr verified `link.path` on this Mac (keeping literal colons if they belong to the real filename).
      path = link.path;
      if (!line) {
        const tail = COORD_SUFFIX_RE.exec(rawInput);
        if (tail && !path.endsWith(tail[0])) {
          line = posInt(Number(tail[1] ?? tail[2] ?? tail[3]));
          column = line && tail[4] ? posInt(Number(tail[4])) : null;
        }
      }
    } else {
      const tail = COORD_SUFFIX_RE.exec(path);
      if (tail) {
        const parsedLine = posInt(Number(tail[1] ?? tail[2] ?? tail[3]));
        const parsedCol = parsedLine && tail[4] ? posInt(Number(tail[4])) : null;
        if (!line) {
          line = parsedLine;
          column = parsedCol;
        }
        path = path.slice(0, tail.index);
      }
    }
  }

  if (!validPath(path) || path.startsWith("//") || path === "/") return null;
  return { path, line, column: line ? column : null };
}

export function recoverWrappedSandbox(text, fragment) {
  if (typeof text !== "string" || !validPath(fragment) || !fragment.startsWith("/")) return null;
  const wrapped = /\([ \t]*(sandbox:\/[^\s()]+(?:\r?\n[ \t]*[^\s()]+){1,4})\)/gi;
  let found = null;
  for (const [, raw] of text.matchAll(wrapped)) {
    const uri = raw.replace(/\r?\n[ \t]*/g, "");
    const target = parseFileLink({ kind: "url", raw: uri });
    if (!target || target.path === fragment || !target.path.startsWith(fragment)) continue;
    if (found && (found.path !== target.path || found.line !== target.line)) return null;
    found = target;
  }
  return found;
}

export function selectionAt(text, line, column) {
  if (!posInt(line) || typeof text !== "string") return null;
  let start = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return null;
    start = next + 1;
  }
  const next = text.indexOf("\n", start);
  let end = next < 0 ? text.length : next;
  if (end > start && text[end - 1] === "\r") end--;
  if (!posInt(column)) return { start, end };
  const offset = Math.min(end, start + column - 1);
  return { start: offset, end: offset };
}

// Unified Cmd+Click router for BOTH local (`machine === null`) and remote (`machine !== null`) terminals.
// Returns:
//   - `{ kind: "web", machine, url }` for remote localhost / OAuth loopback redirects
//   - `{ kind: "file", machine, path, raw?, terminal?, cwd?, space?, line?, column?, repairTerminal?, category }`
//   - `null` to pass through to Herdr's native opener (e.g. external https:// URLs, local localhost URLs)
export function linkClick(click) {
  const link = click?.link;
  const src = click?.source ?? {};
  if (!link) return null;

  const terminal = typeof src.terminal === "string" && src.terminal && !hasControl(src.terminal) ? src.terminal : null;
  const rawMachine = typeof src.machine === "string" && src.machine ? src.machine : splitAddress(terminal ?? "").machine;
  const machine = rawMachine || null;
  if (machine !== null && hasControl(machine)) return null;

  const cwd = typeof src.cwd === "string" && src.cwd.startsWith("/") && !hasControl(src.cwd) ? src.cwd : null;
  const space = typeof src.space === "string" && src.space && !hasControl(src.space) ? src.space : null;
  const tab = typeof src.tab === "string" && src.tab && !hasControl(src.tab) ? src.tab : null;

  // 1. HTTP(S) links:
  //    - Remote terminals: intercept localhost URLs AND OAuth loopback redirects (SSH port forwarding + sidebar WebView).
  //    - Local terminals: intercept direct localhost / 127.0.0.1 / [::1] URLs (open in sidebar WebView),
  //      while passing external URLs and OAuth redirects to the system browser.
  if (link.kind === "url" && !/^(file|sandbox):/i.test(link.url ?? link.raw ?? "")) {
    const rawUrl = typeof link.url === "string" && !hasControl(link.url) ? link.url : null;
    const page = rawUrl ? classify(rawUrl, null) : null;
    if (page?.kind !== "web") return null;
    const lb = loopbackTarget(page.url);
    if (!lb) return null;
    if (!machine && lb.auth) return null;
    return {
      kind: "web",
      machine,
      url: page.url,
      ...(tab ? { tab } : {}),
      ...(space ? { space } : {}),
    };
  }

  // 2. File links (`file` kind, `file://`, `sandbox:/`): handled uniformly for local & remote!
  const parsed = parseFileLink(link, machine);
  if (!parsed) return null;

  const isRel = !parsed.path.startsWith("/") && !parsed.path.startsWith("~/");
  let resolvedPath = null;
  if (parsed.path.startsWith("~/")) {
    resolvedPath = parsed.path;
  } else if (parsed.path.startsWith("/")) {
    resolvedPath = parsed.path;
  } else if (cwd) {
    resolvedPath = absolutePath(parsed.path, cwd);
  }

  // Without cwd, a relative path can still be resolved from terminal directory headers if `terminal` is known.
  if (!resolvedPath && (!isRel || !terminal)) return null;

  const category = fileCategory(resolvedPath ?? parsed.path);
  const repairTerminal =
    link.kind === "file" &&
    typeof link.raw === "string" &&
    link.raw.startsWith("/") &&
    !parsed.line &&
    terminal
      ? terminal
      : null;

  return {
    kind: "file",
    machine,
    path: resolvedPath,
    category,
    ...(isRel ? { raw: parsed.path } : {}),
    ...(terminal ? { terminal } : {}),
    ...(cwd ? { cwd } : {}),
    ...(space ? { space } : {}),
    ...(tab ? { tab } : {}),
    ...(parsed.line ? { line: parsed.line } : {}),
    ...(parsed.column ? { column: parsed.column } : {}),
    ...(repairTerminal ? { repairTerminal } : {}),
  };
}

// Legacy alias kept for tests & callers expecting `linkTarget`.
export const linkTarget = linkClick;

export function codexPath(raw, cwd, directory = false) {
  if (typeof raw !== "string" || !raw || raw.startsWith("//")) return null;
  if (!/^file:\/\//i.test(raw)) {
    try {
      raw = decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw !== "string" || !raw || raw.length > 4096 || hasControl(raw)) return null;
  let text = raw;
  if (/^file:\/\//i.test(text)) text = classify(text, null)?.path;
  if (!text || /^[a-z][a-z0-9+.-]*:/i.test(text) || text.startsWith("//")) return null;
  if (!directory) text = text.replace(COORD_SUFFIX_RE, "");
  const path = text.startsWith("~/") ? text : classify(text, cwd)?.path;
  if (!path || path === "/") return null;
  if (directory) return /\.app\/?$/i.test(path) ? null : path;
  return path;
}

// ---------------------------------------------------------------------------
// Loading state & localStorage click queue

export const CLICKS = "clicks";
export const CLICK_WAIT = 1000;

export function activeLoads(value, now = Date.now()) {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (it) =>
      it &&
      typeof it.id === "string" &&
      it.id.length > 0 &&
      typeof it.name === "string" &&
      typeof it.stage === "string" &&
      (it.machine === null || it.machine === undefined || typeof it.machine === "string") &&
      Number.isFinite(it.startedAt) &&
      now - it.startedAt < LOAD_TTL_MS,
  );
}

export function initialStage(target) {
  if (target?.kind === "web") {
    const lb = loopbackTarget(target.url);
    if (lb) return target.machine ? `Forwarding :${lb.port}…` : `Opening localhost:${lb.port}…`;
    return "Opening link…";
  }
  const name = baseName(target?.path || target?.raw || "file");
  return `Loading ${name}…`;
}

export function parseClicks(text) {
  let list;
  try {
    list = JSON.parse(text ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const validAbsOrHome = (p) => typeof p === "string" && /^(~\/|\/)/.test(p) && p.length <= 4096 && !hasControl(p);
  const validRaw = (r) => typeof r === "string" && r.length > 0 && r.length <= 4096 && !/^(~\/|\/)/.test(r) && !hasControl(r);
  const validOptStr = (s) => s === undefined || s === null || (typeof s === "string" && s.length > 0 && !hasControl(s));
  return list.filter((j) => {
    if (!j || typeof j.id !== "string" || !Number.isFinite(j.at)) return false;
    if (!(j.machine === null || (typeof j.machine === "string" && j.machine.length > 0 && !hasControl(j.machine)))) return false;
    if (j.kind === "web") return typeof j.url === "string" && classify(j.url, null)?.kind === "web";
    if (j.kind !== "file") return false;
    if (!validOptStr(j.terminal) || !validOptStr(j.space) || !validOptStr(j.loadId) || !validOptStr(j.repairTerminal)) return false;
    if (j.cwd !== undefined && j.cwd !== null && !(typeof j.cwd === "string" && j.cwd.startsWith("/") && !hasControl(j.cwd))) return false;
    if (j.raw !== undefined && !validRaw(j.raw)) return false;
    return validAbsOrHome(j.path) || (j.path === null && validRaw(j.raw) && typeof j.terminal === "string" && j.terminal.length > 0);
  });
}

// ---------------------------------------------------------------------------
// Cache names, Base64/UTF-8 helpers, and image dimension parsers

export function cacheName(machine, path, now) {
  const base = String(path ?? "").split("/").pop() || "file";
  const clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(-80);
  return `${now.toString(36)}-${hash(`${machine ?? ""}:${path}`)}-${clean}`;
}

export function hashCacheName(digest, path, suffix = "") {
  const cleanHash = String(digest ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || hash(path);
  const base = String(path ?? "").split("/").pop() || "file";
  const clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(-80);
  return `${cleanHash}-${clean}${suffix}`;
}

export function parseProbe(out) {
  const parts = String(out ?? "").trim().split(/\s+/);
  if (parts.length < 2) return null;
  const size = parseInt(parts[0], 10);
  const digest = parts[1];
  if (!Number.isFinite(size) || size < 0 || !digest || !/^[A-Za-z0-9._-]{4,128}$/.test(digest)) return null;
  return { size, hash: digest };
}

export function parseProbeBatch(out) {
  const map = new Map();
  for (const line of String(out ?? "").split("\n")) {
    const parts = line.trim().split("\t");
    if (parts.length < 3) continue;
    const idx = parseInt(parts[0], 10);
    const size = parseInt(parts[1], 10);
    const digest = parts[2];
    if (!Number.isInteger(idx) || idx < 0 || !Number.isFinite(size) || size < 0) continue;
    if (!digest || !/^[A-Za-z0-9._-]{4,128}$/.test(digest)) continue;
    map.set(idx, { size, hash: digest });
  }
  return map;
}

export const cacheTime = (name) => parseInt(String(name ?? "").split("-")[0], 36) || 0;

export function hash(s) {
  let h = 0x811c9dc5;
  const str = String(s ?? "");
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

export async function freeName(name, taken) {
  if (!(await taken(name))) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; n < 1000; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!(await taken(next))) return next;
  }
  return null;
}

export const parseSize = (wcOut) => {
  const n = parseInt(String(wcOut).trim().split(/\s+/)[0], 10);
  return Number.isFinite(n) ? n : null;
};

const B64 = new Int16Array(128).fill(-1);
"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".split("").forEach((c, i) => (B64[c.charCodeAt(0)] = i));

export function decodeBase64(text) {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const v = c < 128 ? B64[c] : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, n);
}

export function encodeUtf8(str) {
  const s = String(str ?? "");
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return new Uint8Array(out);
}

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const i32le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

export function imageSize(b) {
  if (!b || b.length < 10) return null;
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b.length >= 24) return { w: u32be(b, 16), h: u32be(b, 20) };
  if (ascii(b, 0, 4) === "GIF8") return { w: u16le(b, 6), h: u16le(b, 8) };
  if (ascii(b, 0, 2) === "BM" && b.length >= 26) return { w: Math.abs(i32le(b, 18)), h: Math.abs(i32le(b, 22)) };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP" && b.length >= 30) {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 ") return { w: u16le(b, 26) & 0x3fff, h: u16le(b, 28) & 0x3fff };
    if (chunk === "VP8L") return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (chunk === "VP8X") return { w: 1 + u24le(b, 24), h: 1 + u24le(b, 27) };
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const mk = b[i + 1];
      if (mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7) || mk === 0xff) {
        i += mk === 0xff ? 1 : 2;
        continue;
      }
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { w: u16be(b, i + 7), h: u16be(b, i + 5) };
      i += 2 + u16be(b, i + 2);
    }
    return null;
  }
  const head = ascii(b, 0, Math.min(b.length, 2048));
  if (/<svg[\s>]/i.test(head)) return svgSize(head);
  return null;
}

export function svgSize(text) {
  const tag = String(text ?? "").match(/<svg[^>]*>/i)?.[0] ?? "";
  const num = (name) => {
    const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(px)?\\s*["']`, "i"));
    return m ? Number(m[1]) : null;
  };
  const w = num("width");
  const h = num("height");
  if (w && h) return { w: Math.round(w), h: Math.round(h) };
  const vb = tag.match(/viewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
  if (vb) return { w: Math.round(Number(vb[1])), h: Math.round(Number(vb[2])) };
  return { w: 800, h: 600 };
}

export function fit(w, h, maxW, maxH) {
  if (!(w > 0) || !(h > 0)) return { w: Math.max(0, Math.floor(maxW)), h: Math.max(0, Math.floor(maxH)) };
  const s = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(1, Math.floor(w * s)), h: Math.max(1, Math.floor(h * s)) };
}

export function fitWidth(w, h, targetW) {
  if (!(w > 0) || !(h > 0) || !(targetW > 0)) return null;
  const s = Math.min(1, targetW / w);
  return { w: Math.max(1, Math.floor(w * s)), h: Math.max(1, Math.floor(h * s)) };
}

export function viewerSize(img, bar) {
  const inner = img ? fit(img.w, img.h, 1100, 760) : { w: 640, h: 420 };
  return { width: Math.max(380, inner.w + 2), height: Math.max(240, inner.h + bar + 2) };
}

export function decodeUtf8(bytes) {
  let out = "";
  let i = 0;
  const n = bytes.length;
  if (n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  const cont = (k) => k < n && (bytes[k] & 0xc0) === 0x80;
  while (i < n) {
    const b = bytes[i];
    let cp = 0xfffd;
    let len = 1;
    if (b < 0x80) cp = b;
    else if (b >= 0xc2 && b < 0xe0 && cont(i + 1)) [cp, len] = [((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f), 2];
    else if (b >= 0xe0 && b < 0xf0 && cont(i + 1) && cont(i + 2)) {
      const c = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      if (c >= 0x800 && (c < 0xd800 || c > 0xdfff)) [cp, len] = [c, 3];
    } else if (b >= 0xf0 && b < 0xf5 && cont(i + 1) && cont(i + 2) && cont(i + 3)) {
      const c = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      if (c >= 0x10000 && c <= 0x10ffff) [cp, len] = [c, 4];
    }
    out += String.fromCodePoint(cp);
    i += len;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Viewable paths (images, videos, Markdown, HTML) printed in terminal text, for right-click menu & gallery

const EXT = [...IMAGE_EXTS, ...VIDEO_EXTS, ...MARKDOWN_EXTS, ...HTML_EXTS].join("|");
const QUOTED = new RegExp(`(["'\`])((?:file://)?[^"'\`\\n]*?\\.(?:${EXT}))\\1`, "gi");
const PATH_TOKEN = /(?:file:\/\/)?(?:\([\p{L}\p{M}\p{N} _-]{1,64}\)(?=[./_-])|\[[\p{L}\p{M}\p{N} _-]{1,64}\](?=[./_-])|[\p{L}\p{M}\p{N}\p{So}._@%+~/-]|\\[ ()[\]])+/giu;
const FILE_END = new RegExp(`\\.(?:${EXT})(?=\\.*$)`, "i");
const unescapePath = (path) => path.replace(/\\([ ()[\]])/g, "$1");
const terminalLines = (text) => String(text ?? "").replace(/\x1b\[[0-9;:]*m/g, "").split("\n");
const URL_SPAN = /https?:\/\/[^\s"'`<>()]+/gi;
const DIR_QUOTED = /(["'`])((?:file:\/\/)?[^"'`\n]+?\/)\1/g;
const DIR_HEADER = /^\s*(?:[-*•]\s+)?((?:~\/|\/)[^"'`<>|\n]+?):\s*$/;

export function joinTerminalRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return "";
  let out = "";
  for (const row of rows) {
    const cells = row?.cells ?? [];
    let end = cells.length;
    while (end > 0 && !cells[end - 1]?.text) end--;
    let text = "";
    for (let i = 0; i < end; i++) text += cells[i]?.text || " ";
    if (row?.wrapped) out += end < cells.length ? `${text} ` : text;
    else out += `${text}\n`;
  }
  return out;
}

function withSpaces(line, at, bare) {
  for (let s = at - 1; s >= 0 && at - s <= 240; s--) {
    const c = line[s];
    if (`"'` + "`<>|".includes(c)) return null;
    const opens = (c === "/" || (c === "~" && line[s + 1] === "/")) && (s === 0 || /[\s(=:]/.test(line[s - 1]));
    if (!opens) continue;
    const path = line.slice(s, at) + bare;
    return /\s/.test(line.slice(s, at)) ? path : null;
  }
  return null;
}

function wrappedContinuations(lines, i, at, bare) {
  if (i <= 0 || lines[i].slice(0, at).trim() !== "" || bare.startsWith("/") || bare.startsWith("~/") || /^file:\/\//i.test(bare)) return [];
  const prev = lines[i - 1].trimEnd();
  if (!prev) return [];
  for (let s = prev.length - 1; s >= 0 && prev.length - s <= 240; s--) {
    const c = prev[s];
    if (`"'` + "`<>|".includes(c)) return [];
    const opens = (c === "/" || (c === "~" && prev[s + 1] === "/")) && (s === 0 || /[\s(=:]/.test(prev[s - 1]));
    if (!opens) continue;
    const head = prev.slice(s);
    if (head.startsWith("//") || isViewable(`x${head}`) || /[.,;!?:)]$/.test(head)) return [];
    if (head.endsWith("/")) return [`${head}${bare}`];
    return [`${head} ${bare}`, `${head}${bare}`];
  }
  return [];
}

function cleanDir(raw) {
  let d = raw;
  if (/^file:\/\//i.test(d)) {
    try {
      d = decodeURIComponent(new URL(d).pathname);
    } catch {
      return null;
    }
  }
  if (!d || d.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(d) || hasControl(d)) return null;
  d = d.replace(/\/+$/, "");
  if (!d || d === "." || d === ".." || d === "~") return null;
  if (d.startsWith("/")) {
    d = normalize(d);
    return d === "/" ? null : d;
  }
  if (d.startsWith("~/")) {
    const rest = normalize(`/${d.slice(2)}`).slice(1);
    return rest ? `~/${rest}` : null;
  }
  return d;
}

function lineDirs(line) {
  if (!line.includes("/")) return [];
  const dirs = [];
  const seen = new Set();
  const add = (raw) => {
    const d = cleanDir(raw);
    if (d && !seen.has(d)) {
      seen.add(d);
      dirs.push(d);
    }
  };
  const urls = [...line.matchAll(URL_SPAN)].map((m) => [m.index, m.index + m[0].length]);
  const inUrl = (at) => urls.some(([a, b]) => at >= a && at < b);
  const quoted = [];
  for (const m of line.matchAll(DIR_QUOTED)) {
    if (inUrl(m.index)) continue;
    quoted.push([m.index, m.index + m[0].length]);
    add(m[2]);
  }
  for (const m of line.matchAll(PATH_TOKEN)) {
    if (!m[0].endsWith("/") && !m[0].endsWith("/.")) continue;
    const dir = unescapePath(m[0].replace(/\.$/, ""));
    if (inUrl(m.index) || quoted.some(([a, b]) => m.index >= a && m.index < b)) continue;
    const long = withSpaces(line, m.index, dir);
    if (long) add(long);
    add(dir);
  }
  const hdr = line.match(DIR_HEADER);
  if (hdr) {
    const d = cleanDir(hdr[1]);
    if (d && !/\.[A-Za-z0-9]{1,8}$/.test(baseName(d))) add(d);
  }
  return dirs;
}

const indentOf = (line) => {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
};

function joinDir(dir, rel) {
  const cleanRel = rel.replace(/^\.\//, "");
  if (dir.startsWith("/")) return normalize(`${dir}/${cleanRel}`);
  if (dir.startsWith("~/")) {
    const rest = normalize(`/${dir.slice(2)}/${cleanRel}`).slice(1);
    return rest ? `~/${rest}` : rel;
  }
  return `${dir}/${cleanRel}`;
}

function parentDir(dir) {
  if (dir.startsWith("/")) {
    const parts = dir.split("/").filter(Boolean);
    return parts.length >= 2 ? `/${parts.slice(0, -1).join("/")}` : null;
  }
  if (dir.startsWith("~/")) {
    const parts = dir.slice(2).split("/").filter(Boolean);
    return parts.length >= 2 ? `~/${parts.slice(0, -1).join("/")}` : null;
  }
  return null;
}

const DIR_LOOKBACK = 60;
const MAX_CONTEXT_DIRS = 6;

function contextDirsAbove(lines, dirsByLine, i) {
  const indent = indentOf(lines[i]);
  const parents = [];
  const others = [];
  const seen = new Set();
  const stop = Math.max(0, i - DIR_LOOKBACK);
  for (let k = i - 1; k >= stop && seen.size < MAX_CONTEXT_DIRS; k--) {
    const list = dirsByLine[k];
    if (!list?.length) continue;
    const isParent = indentOf(lines[k]) < indent;
    for (const d of list) {
      if (seen.has(d)) continue;
      seen.add(d);
      (isParent ? parents : others).push(d);
      if (seen.size >= MAX_CONTEXT_DIRS) break;
    }
  }
  return { parents, others };
}

function cleanViewable(raw) {
  let p = raw;
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
    } catch {
      return null;
    }
  }
  if (!p || p.startsWith("//") || !isViewable(`x${p}`) || hasControl(p)) return null;
  if (/^\.[A-Za-z]+$/.test(p)) return null;
  return p;
}

export function filePaths(text, max = 8) {
  const lines = terminalLines(text);
  const dirsByLine = lines.map(lineDirs);
  const seen = new Set();
  const out = [];
  const emit = (p) => {
    if (!p || seen.has(p) || out.length >= max) return;
    seen.add(p);
    out.push(p);
  };
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    if (!lines[i].includes(".")) continue;
    const found = [];
    const spans = [...lines[i].matchAll(URL_SPAN)].map((m) => [m.index, m.index + m[0].length]);
    for (const m of lines[i].matchAll(QUOTED)) {
      if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      found.push({ at: m.index, path: m[2] });
      spans.push([m.index, m.index + m[0].length]);
    }
    for (const m of lines[i].matchAll(PATH_TOKEN)) {
      if (!FILE_END.test(m[0])) continue;
      const bare = unescapePath(m[0].replace(/\.+$/, ""));
      if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      for (const full of wrappedContinuations(lines, i, m.index, bare)) found.push({ at: m.index + 0.75, path: full });
      const long = withSpaces(lines[i], m.index, bare);
      if (long) found.push({ at: m.index + 0.5, path: long });
      found.push({ at: m.index, path: bare });
    }
    found.sort((a, b) => b.at - a.at);
    for (const f of found) {
      const p = cleanViewable(f.path);
      if (!p) continue;
      if (p.startsWith("/") || p.startsWith("~/")) {
        emit(p);
      } else {
        const { parents, others } = contextDirsAbove(lines, dirsByLine, i);
        const bareName = !p.includes("/");
        for (const d of parents) {
          emit(joinDir(d, p));
          if (bareName) {
            const up = parentDir(d);
            if (up) emit(joinDir(up, p));
          }
        }
        emit(p);
        for (const d of others) {
          emit(joinDir(d, p));
          if (bareName) {
            const up = parentDir(d);
            if (up) emit(joinDir(up, p));
          }
        }
      }
      if (out.length >= max) break;
    }
  }
  return out;
}

export function contextualCandidates(text, rel) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.startsWith("~/") || hasControl(rel)) return [];
  const lines = terminalLines(text);
  const dirsByLine = lines.map(lineDirs);
  const seen = new Set();
  const out = [];
  const emit = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  const bareName = !rel.includes("/");
  const findRel = (line) => {
    let at = line.indexOf(rel);
    while (at >= 0) {
      const before = at === 0 ? "" : line[at - 1];
      if (!before || /[\s"'`(\[{:=,]/.test(before)) return at;
      at = line.indexOf(rel, at + 1);
    }
    return -1;
  };
  let matchedLine = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = findRel(lines[i]);
    if (idx < 0) continue;
    matchedLine = true;
    for (const full of wrappedContinuations(lines, i, idx, rel)) emit(full);
    const { parents, others } = contextDirsAbove(lines, dirsByLine, i);
    for (const d of [...parents, ...others]) {
      emit(joinDir(d, rel));
      if (bareName) {
        const up = parentDir(d);
        if (up) emit(joinDir(up, rel));
      }
    }
  }
  if (!matchedLine) {
    for (let i = lines.length - 1; i >= 0; i--) {
      for (const d of dirsByLine[i]) {
        emit(joinDir(d, rel));
        if (bareName) {
          const up = parentDir(d);
          if (up) emit(joinDir(up, rel));
        }
      }
    }
  }
  return out;
}

export const baseName = (path) => String(path ?? "").split("/").filter(Boolean).pop() ?? String(path ?? "");

// ---------------------------------------------------------------------------
// Gallery & forwards helpers

export const MENU_FILES = 5;
export const GALLERY_MAX = 500;
export const HISTORY_LINES = 10000;
export const THUMB_PX = 480;

export const thumbName = (machine, path, now) => `${cacheName(machine, path, now)}.thumb.png`;

export async function each(list, lanes, fn) {
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const i = next++;
      await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(lanes, list.length) }, lane));
}

export function galleryCount(tiles) {
  const images = tiles.filter((t) => t.kind === "image").length;
  const videos = tiles.filter((t) => t.kind === "video").length;
  const notes = tiles.filter((t) => t.kind === "markdown").length;
  const pages = tiles.filter((t) => t.kind === "html").length;
  const parts = [];
  if (images) parts.push(`${images} image${images === 1 ? "" : "s"}`);
  if (videos) parts.push(`${videos} video${videos === 1 ? "" : "s"}`);
  if (notes) parts.push(`${notes} markdown file${notes === 1 ? "" : "s"}`);
  if (pages) parts.push(`${pages} HTML file${pages === 1 ? "" : "s"}`);
  return parts.join(", ");
}

export function loopbackPorts(netstat) {
  const listening = new Set();
  const open = new Set();
  for (const line of String(netstat ?? "").split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (!cols[0]?.startsWith("tcp")) continue;
    const port = Number(cols[3]?.match(/^(?:127\.0\.0\.1|::1)\.(\d+)$/)?.[1]);
    if (!port) continue;
    if (cols.at(-1) === "LISTEN") listening.add(port);
    else if (cols.at(-1) === "ESTABLISHED") open.add(port);
  }
  return { listening, open };
}

export function idleAfter(prev, inUse, now) {
  if (inUse) return { ms: 0, at: now, inUse: true };
  const gap = prev ? Math.min(Math.max(0, now - prev.at), 2 * CHECK_MS) : 0;
  return { ms: (prev?.ms ?? 0) + gap, at: now, inUse: false };
}
