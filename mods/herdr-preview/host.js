// Combined and extended from jeffarese/herdr-remote-open (MIT) and hpeng526/herdr-file-jump (Apache-2.0).
// Host operations for herdr-preview: SSH port forwards, remote/local file transfers, loading pill
// state & cancellation, Markdown concurrent image fetching, WebKit HTML snapshot/window helpers,
// and preloaded Load-Before-Show code routing.

import {
  exec,
  hc,
  appHome,
  home,
  notify,
  openOverlay,
  panes,
  terminalRows,
  readTextFile,
  layout,
  spaces,
  focused,
  run,
  shared,
  setShared,
} from "herdr";
import * as fs from "fs/promises";
import net from "net";
import * as m from "./model.js";
import { CODEX_LINKS, CODEX_FOLDER } from "./codex.js";
import {
  parseMarkdownSegments,
  resolveMarkdownTarget,
  dirOf,
  MAX_MD_IMAGES,
  MD_IMAGE_CONCURRENCY,
  MD_IMAGE_TIMEOUT_MS,
  MD_TOTAL_TIMEOUT_MS,
} from "./markdown.js";
import {
  extractHtmlTitle,
  extractHtmlAssets,
  parseHtmlReaderSegments,
  MAX_HTML_ASSET_BYTES,
  HTML_SNAPSHOT_TIMEOUT_MS,
} from "./html.js";

export const MOD = m.MOD;
export const VIEWER_KEY = "herdr-preview-viewer";
export const MARKDOWN_KEY = "herdr-preview-markdown";
export const HTML_KEY = "herdr-preview-html";
export const CODE_KEY = "herdr-preview-code";
export const GALLERY_KEY = "herdr-preview-gallery";
export const BAR = 36;

const dataDir = () => `${appHome()}/data/${MOD}`;
const legacyDataDir = () => `${appHome()}/data/remote-open`;
const cacheDir = () => `${dataDir()}/cache`;
const byHashDir = () => `${cacheDir()}/by-hash`;
const bundlesDir = () => `${cacheDir()}/bundles`;
const binDir = () => `${dataDir()}/bin`;
const sockDir = () => `${dataDir()}/cm`;
const recordsFile = () => `${dataDir()}/forwards.json`;

export const message = (e) => (e && typeof e.message === "string" ? e.message : String(e));

// ---------------------------------------------------------------------------
// Automatic one-time migration from `data/remote-open` -> `data/herdr-preview`

let migratedPromise = null;
export function ensureDataMigrated() {
  if (migratedPromise) return migratedPromise;
  migratedPromise = (async () => {
    await fs.mkdir(dataDir(), { recursive: true }).catch(() => {});
    for (const name of ["id", "forwards.json"]) {
      const dst = `${dataDir()}/${name}`;
      const exists = await fs.exists(dst).catch(() => false);
      if (exists) continue;
      const src = `${legacyDataDir()}/${name}`;
      try {
        const content = await fs.readFile(src);
        await fs.writeFile(dst, content);
      } catch {
        // nothing to migrate
      }
    }
  })();
  return migratedPromise;
}

// ---------------------------------------------------------------------------
// Zero-latency Loading Pill state (`herdr-preview.loading`, `herdr-preview.wake`, cancellation)

let loadSeq = 0;
const cancelledMemory = new Set();

export function makeJobId() {
  return `${Date.now().toString(36)}-${(loadSeq++).toString(36)}-${Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, "0")}`;
}

export function beginLoad({ id = makeJobId(), name, stage, machine = null }) {
  const now = Date.now();
  const list = m.activeLoads(shared(m.LOADING_KEY), now).filter((it) => it.id !== id);
  list.push({
    id,
    name: String(name || "file"),
    stage: String(stage || `Loading ${name || "file"}…`),
    machine: machine ?? null,
    startedAt: now,
  });
  setShared(m.LOADING_KEY, list);
  setShared(m.WAKE_KEY, now);
  return id;
}

export function updateLoad(id, stage) {
  if (!id || isCancelled(id)) return;
  const now = Date.now();
  const list = m.activeLoads(shared(m.LOADING_KEY), now);
  let changed = false;
  const next = list.map((it) => {
    if (it.id !== id) return it;
    if (it.stage === stage) return it;
    changed = true;
    return { ...it, stage };
  });
  if (changed) setShared(m.LOADING_KEY, next);
}

export function finishLoad(id) {
  if (!id) return;
  const now = Date.now();
  const list = m.activeLoads(shared(m.LOADING_KEY), now);
  const next = list.filter((it) => it.id !== id);
  if (next.length !== list.length) setShared(m.LOADING_KEY, next);
}

export function isCancelled(id) {
  if (!id) return false;
  if (cancelledMemory.has(id)) return true;
  const list = shared(m.CANCELLED_KEY);
  return Array.isArray(list) && list.some((it) => it?.id === id);
}

export function cancelLoad(id) {
  if (!id) return;
  cancelledMemory.add(id);
  const now = Date.now();
  const raw = shared(m.CANCELLED_KEY);
  const recent = Array.isArray(raw) ? raw.filter((it) => it && typeof it.id === "string" && now - (it.at ?? 0) < 120_000) : [];
  recent.push({ id, at: now });
  setShared(m.CANCELLED_KEY, recent.slice(-32));
  dropClickByLoadId(id);
  finishLoad(id);
}

class CancelledError extends Error {
  constructor() {
    super("Loading cancelled");
    this.cancelled = true;
  }
}

function throwIfCancelled(id) {
  if (id && isCancelled(id)) throw new CancelledError();
}

// ---------------------------------------------------------------------------
// Preloaded code handoff between watcher / link loader and Files panel / floating code viewer

const preloadedCode = new Map();
let codeSignalWaiters = [];

export function putPreloadedCode(entry) {
  const now = Date.now();
  for (const [k, v] of preloadedCode) {
    if (now - (v.time ?? 0) > 60_000) preloadedCode.delete(k);
  }
  preloadedCode.set(entry.id, { ...entry, time: now });
}

export function getPreloadedCode(id) {
  return id ? preloadedCode.get(id) ?? null : null;
}

export function waitCodeSignal() {
  return new Promise((resolve) => {
    codeSignalWaiters.push(resolve);
  });
}

export function signalCodeReady() {
  const list = codeSignalWaiters.splice(0);
  for (const resolve of list) resolve();
}

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export function hasFilesPanelInLayout() {
  const root = layout();
  const body = findNode(root, "panel-body");
  const filesBlock = body?.children?.find((n) => n.id === "files");
  return filesBlock?.content?.mod === MOD;
}

// ---------------------------------------------------------------------------
// Machines & labels

let machinesCache = { at: 0, list: [] };

export async function sshTarget(machine) {
  if (!machine) return null;
  if (Date.now() - machinesCache.at > 60_000 || !machinesCache.list.some((x) => x.name === machine)) {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      if (r?.code === 0) machinesCache = { at: Date.now(), list: JSON.parse(r.stdout).machines ?? [] };
    } catch {
      // keep previous list
    }
  }
  const found = machinesCache.list.find((x) => x.name === machine);
  const target = found && !found.via ? found.target : null;
  return typeof target === "string" && target && !target.startsWith("-") && !m.hasControl(target) && !/\s/.test(target) ? target : null;
}

export async function myName() {
  await ensureDataMigrated();
  const r = await exec("/bin/hostname", ["-s"], { timeout: 3000 }).catch(() => null);
  const file = `${dataDir()}/id`;
  let tag = "";
  try {
    tag = (await fs.readFile(file, "utf8")).trim();
  } catch {
    tag = "";
  }
  if (!/^[0-9a-f]{6}$/.test(tag)) {
    tag = Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, "0");
    await fs.mkdir(dataDir(), { recursive: true }).catch(() => {});
    await fs.writeFile(file, `${tag}\n`).catch(() => {});
  }
  return m.appName(r?.stdout, tag);
}

export async function labelsNow(address) {
  const r = await hc(["get", address, "--json"]).catch(() => null);
  if (r?.code !== 0) return null;
  try {
    const labels = JSON.parse(r.stdout)?.labels;
    return labels && typeof labels === "object" ? labels : {};
  } catch {
    return null;
  }
}

export async function setLabels(address, pairs) {
  if (!pairs.length) return true;
  const r = await hc(["label", address, ...pairs]).catch(() => null);
  return r?.code === 0;
}

export async function idleMs() {
  const r = await exec("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-d", "1", "-k", "HIDIdleTime"], { timeout: 3000 }).catch(() => null);
  const ns = Number(r?.stdout?.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1]);
  return Number.isFinite(ns) ? Math.floor(ns / 1e6) : 0;
}

export async function listening(port) {
  for (const host of ["127.0.0.1", "::1"]) {
    try {
      const s = await net.connect(host, port);
      s.close();
      return true;
    } catch {
      // port not listening on this interface
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// SSH Port Forwards

const fw = { list: [], load: null, check: null, version: 0, busy: new Map(), stopped: new Map(), idle: new Map() };
const PENDING_MS = 40_000;

export const forwards = () => fw.list.filter((r) => !r.until || r.until > Date.now());
export const forwardsVersion = () => fw.version;

const validRecord = (r) =>
  r && Number.isInteger(r.port) && r.port > 0 && r.port < 65536 && typeof r.machine === "string" && typeof r.target === "string" && typeof r.sock === "string" && typeof r.host === "string";

async function saveForwards() {
  fw.version++;
  try {
    await fs.mkdir(dataDir(), { recursive: true });
    await fs.writeFile(recordsFile(), `${JSON.stringify(fw.list, null, 1)}\n`);
  } catch {
    // keep in-memory state
  }
}

async function alive(r) {
  if (r.until && r.until <= Date.now()) return false;
  const res = await exec("/usr/bin/ssh", ["-S", r.sock, "-O", "check", "--", r.target], { timeout: 5000 }).catch(() => null);
  return res?.code === 0;
}

async function end(sock, target = "herdr") {
  await exec("/usr/bin/ssh", ["-S", sock, "-O", "exit", "--", target], { timeout: 5000 }).catch(() => null);
  await fs.unlink(sock).catch(() => {});
}

export function loadForwards(fresh = false) {
  if (fw.load && (fw.load.done ? !fresh : Date.now() - fw.load.at < 20_000)) return fw.load.p;
  const job = { at: Date.now(), done: false, p: null };
  job.p = (async () => {
    await ensureDataMigrated();
    let text = "";
    let saved = [];
    try {
      text = await fs.readFile(recordsFile(), "utf8");
      saved = JSON.parse(text);
    } catch {
      saved = [];
    }
    const kept = [];
    for (const r of Array.isArray(saved) ? saved : []) {
      if (!validRecord(r)) continue;
      if (r.pending && Date.now() - r.started < PENDING_MS) kept.push(r);
      else if (await alive(r)) kept.push({ ...r, pending: false });
      else await end(r.sock, r.target);
    }
    const ports = new Set([...kept.map((r) => r.port), ...fw.busy.keys(), ...fw.list.map((r) => r.port)]);
    for (const name of await fs.readdir(sockDir()).catch(() => [])) {
      const port = Number(name.match(/^(\d+)\.sock$/)?.[1]);
      if (port && !ports.has(port)) await end(`${sockDir()}/${name}`);
    }
    const since = fw.list.filter((r) => r.started >= job.at || fw.busy.has(r.port));
    const stopped = (r) => (fw.stopped.get(r.port) ?? 0) > r.started;
    const before = JSON.stringify(fw.list);
    fw.list = [...kept.filter((r) => !stopped(r) && !since.some((x) => x.port === r.port)), ...since];
    if (`${JSON.stringify(fw.list, null, 1)}\n` !== text) await saveForwards();
    else if (JSON.stringify(fw.list) !== before) fw.version++;
  })()
    .catch(() => {})
    .finally(() => {
      job.done = true;
    });
  fw.load = job;
  return job.p;
}

export function expire() {
  const now = Date.now();
  const kept = fw.list.filter((r) => !r.until || r.until > now);
  if (kept.length === fw.list.length) return false;
  fw.list = kept;
  saveForwards();
  return true;
}

export function checkForwards(now = Date.now()) {
  if (fw.check && !fw.check.done && Date.now() - fw.check.at < 60_000) return fw.check.p;
  const job = { at: Date.now(), done: false, p: null };
  job.p = (async () => {
    await loadForwards(true);
    for (const port of fw.idle.keys()) if (!fw.list.some((r) => r.port === port)) fw.idle.delete(port);
    const pages = fw.list.filter((r) => !r.until && !r.pending);
    if (!pages.length) return;
    const r = await exec("/usr/sbin/netstat", ["-an", "-p", "tcp"], { timeout: 10_000 }).catch(() => null);
    if (r?.code !== 0) return;
    const { listening: ls, open } = m.loopbackPorts(r.stdout);
    for (const rec of pages) {
      if (!ls.has(rec.port)) continue;
      const old = fw.idle.get(rec.port);
      const prev = old?.started === rec.started ? old : null;
      const next = { ...m.idleAfter(prev, open.has(rec.port), now), started: rec.started, hold: prev?.hold ?? 0 };
      fw.idle.set(rec.port, next);
      if (next.ms >= m.IDLE_MS && next.hold <= now) await stopUnused(rec);
    }
  })()
    .catch(() => {})
    .finally(() => {
      job.done = true;
    });
  fw.check = job;
  return job.p;
}

async function stopUnused(r) {
  if (fw.busy.has(r.port)) return;
  fw.busy.set(r.port, Date.now());
  try {
    if (fw.list.find((x) => x.port === r.port)?.started !== r.started) return;
    await stopForward(r);
  } finally {
    fw.busy.delete(r.port);
  }
  notify({
    title: `Stopped :${r.port} from ${r.machine}`,
    body: `Nothing used it for ${m.IDLE_MINUTES} minutes. Open the link again to bring it back.`,
    level: "info",
    timeout: 8000,
  });
}

function used(r, auth = false) {
  const now = Date.now();
  const hold = Math.max(
    fw.idle.get(r.port)?.started === r.started ? fw.idle.get(r.port).hold : 0,
    auth ? now + m.AUTH_SECONDS * 1000 : 0,
  );
  fw.idle.set(r.port, { ms: 0, at: now, inUse: true, started: r.started, hold });
}

export function usage(r) {
  const u = fw.idle.get(r.port);
  return u && u.started === r.started ? { inUse: u.inUse, idleMs: u.ms } : { inUse: false, idleMs: 0 };
}

export async function stopForward(r) {
  fw.stopped.set(r.port, Date.now());
  await end(r.sock, r.target);
  fw.list = fw.list.filter((x) => x.port !== r.port);
  fw.idle.delete(r.port);
  await saveForwards();
}

export async function stopForwardByPort(port) {
  if (!Number.isInteger(port)) return false;
  const rec = fw.list.find((r) => r.port === port);
  if (!rec) return false;
  await stopForward(rec);
  return true;
}

export async function detachForwardForBrowser(port) {
  if (!Number.isInteger(port)) return;
  const rec = fw.list.find((r) => r.port === port);
  if (!rec || !rec.managedByWebView) return;
  rec.managedByWebView = false;
  used(rec, false);
  await saveForwards();
}

export async function stopAll() {
  for (const r of [...fw.list]) await stopForward(r);
}

export async function ensureForward(want, sleep) {
  const { port } = want;
  while (fw.busy.has(port) && Date.now() - fw.busy.get(port) < PENDING_MS) await sleep(250);
  fw.busy.set(port, Date.now());
  try {
    return await forward(want, sleep);
  } finally {
    fw.busy.delete(port);
  }
}

async function pickFreeLocalPort(preferred) {
  const taken = new Set([...fw.list.map((r) => r.port), ...fw.busy.keys()]);
  const candidates = [];
  for (let d = 1; d <= 30; d++) {
    const p = preferred + d;
    if (p <= 65535 && !taken.has(p)) candidates.push(p);
  }
  for (let i = 0; i < 20; i++) {
    const p = 49152 + Math.floor(Math.random() * 12000);
    if (!taken.has(p)) candidates.push(p);
  }
  for (const p of candidates) {
    if (!(await listening(p))) return p;
  }
  return null;
}

async function forward({ machine, target, port: remotePort, host, auth, allowRemap = false, managedByWebView = false, tab = null }, sleep) {
  // Reuse an existing live forward to the exact same (machine, remotePort)
  let cur = fw.list.find((r) => r.machine === machine && (r.remotePort ?? r.port) === remotePort);
  if (cur && !(await alive(cur))) {
    await end(cur.sock, cur.target);
    fw.list = fw.list.filter((r) => r !== cur);
    cur = null;
  }
  if (cur) {
    if (!cur.until) {
      used(cur, auth);
      if (!managedByWebView && cur.managedByWebView) {
        cur.managedByWebView = false;
        await saveForwards();
      }
      return { record: cur, reused: true };
    }
    await stopForward(cur);
    for (let i = 0; i < 6 && (await listening(cur.port)); i++) await sleep(250);
  }

  let localPort = remotePort;
  const samePortRec = fw.list.find((r) => r.port === localPort);
  if (samePortRec && !(await alive(samePortRec))) {
    await end(samePortRec.sock, samePortRec.target);
    fw.list = fw.list.filter((r) => r !== samePortRec);
  }
  const samePortTaken = fw.list.some((r) => r.port === localPort) || (await listening(localPort));
  if (samePortTaken) {
    if (!allowRemap || auth) {
      const other = fw.list.find((r) => r.port === localPort);
      return {
        error: other
          ? `Port ${localPort} on this Mac already forwards to ${other.machine}. Stop that forward first.`
          : `Port ${localPort} is already in use on this Mac, so the link would reach that instead.`,
      };
    }
    const free = await pickFreeLocalPort(remotePort);
    if (!free) {
      return { error: `Port ${remotePort} is in use and no free local port was found.` };
    }
    localPort = free;
  }

  await fs.mkdir(sockDir(), { recursive: true });
  const sock = `${sockDir()}/${localPort}.sock`;
  if (sock.length > 84) return { error: `The folder for ssh's control socket is too deep: ${sockDir()}` };
  await end(sock, target);
  const errFile = `${sockDir()}/${localPort}.err`;
  const remote = host.includes(":") ? `[${host}]` : host;
  const binds = [
    `127.0.0.1:${localPort}:${remote}:${remotePort}`,
    ...(host === "::1" ? [`[::1]:${localPort}:${remote}:${remotePort}`] : []),
  ];
  const args = [
    "-f", "-T", "-M", "-S", sock,
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ControlPersist=no",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=30",
    ...binds.flatMap((b) => ["-L", b]),
    ...(auth ? [] : ["-N"]),
    "--", target,
    ...(auth ? ["sleep", String(m.AUTH_SECONDS)] : []),
  ];
  const now = Date.now();
  const record = {
    port: localPort,
    remotePort,
    machine,
    target,
    host,
    sock,
    started: now,
    until: auth ? now + m.AUTH_SECONDS * 1000 : null,
    pending: true,
    managedByWebView: Boolean(managedByWebView),
    ...(tab ? { tab } : {}),
  };
  fw.list = [...fw.list.filter((x) => x.port !== localPort), record];
  await saveForwards();
  const script = 'e=$1; shift; exec /usr/bin/ssh "$@" </dev/null >/dev/null 2>"$e"';
  const r = await exec("/bin/sh", ["-c", script, "sh", errFile, ...args], { timeout: 30_000 }).catch((e) => ({ code: -1, stderr: message(e) }));
  if (r.code !== 0) {
    fw.list = fw.list.filter((x) => x !== record);
    await saveForwards();
    let why = "";
    try {
      why = (await fs.readFile(errFile, "utf8")).trim().split("\n").filter(Boolean).pop() ?? "";
    } catch {
      why = r.stderr?.trim() ?? "";
    }
    return { error: `Couldn't forward port ${remotePort} from ${machine}${why ? `: ${why}` : "."}` };
  }
  const up = { ...record, pending: false };
  fw.list = fw.list.map((x) => (x === record ? up : x));
  if (!auth) used(up);
  await saveForwards();
  return { record: up };
}

// ---------------------------------------------------------------------------
// File transfers, cache management & native WebKit html-render compilation

const SIZE = 'if [ -d "$1" ]; then exit 4; fi; [ -f "$1" ] && [ -r "$1" ] || exit 3; exec wc -c <"$1"';
const HASH_SH = [
  'if [ "$sz" -le 52428800 ]; then',
  '  if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum <"$p"); h=${h%%[[:space:]]*};',
  '  elif command -v openssl >/dev/null 2>&1; then h=$(openssl dgst -sha256 -r "$p"); h=${h%%[[:space:]]*};',
  '  elif [ -x /sbin/md5 ]; then h=$(/sbin/md5 -q "$p");',
  '  elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 <"$p"); h=${h%%[[:space:]]*};',
  '  else h=$(cksum <"$p" | tr -s "[:space:]" "-"); fi;',
  'else',
  '  h=$(stat -f "%m-%z" "$p" 2>/dev/null || stat -c "%Y-%s" "$p" 2>/dev/null || echo "big-$sz");',
  'fi;',
].join(" ");

const PROBE = `p=$1; if [ -d "$p" ]; then exit 4; fi; [ -f "$p" ] && [ -r "$p" ] || exit 3; sz=$(wc -c <"$p" | tr -d "[:space:]"); ${HASH_SH} printf "%s %s\\n" "$sz" "$h"`;

const PROBE_BATCH = `i=0; for p do if [ -f "$p" ] && [ -r "$p" ]; then sz=$(wc -c <"$p" | tr -d "[:space:]"); ${HASH_SH} printf "%d\\t%s\\t%s\\n" "$i" "$sz" "$h"; fi; i=$((i + 1)); done`;
const BASE64 = 'exec base64 <"$1"';

function touchLater(path) {
  exec("/usr/bin/touch", ["-c", "--", path], { timeout: 2000 }).catch(() => {});
}

export async function probeFile(machine, path, timeoutMs = 15_000) {
  const base = m.baseName(path);
  const where = machine ? { on: machine } : {};
  const st = await exec("/bin/sh", ["-c", PROBE, "sh", path], { ...where, timeout: Math.min(15_000, timeoutMs) }).catch(() => null);
  if (st?.code === 4) {
    const err = new Error(`${base} is a folder${machine ? ` on ${machine}` : ""}, not a file.`);
    err.code = "EISDIR";
    throw err;
  }
  const probed = st?.code === 0 ? m.parseProbe(st.stdout) : null;
  if (!probed) {
    const err = new Error(`${base} not found${machine ? ` on ${machine}` : ""} (not created yet or moved).`);
    err.code = "ENOENT";
    throw err;
  }
  return probed;
}

export async function probeBatch(machine, paths, timeoutMs = 15_000) {
  if (!paths.length) return new Map();
  const where = machine ? { on: machine } : {};
  const st = await exec("/bin/sh", ["-c", PROBE_BATCH, "sh", ...paths], { ...where, timeout: Math.min(15_000, timeoutMs) }).catch(() => null);
  if (st?.code !== 0) return new Map();
  return m.parseProbeBatch(st.stdout);
}

async function quarantine(local) {
  const flag = `0081;${Math.floor(Date.now() / 1000).toString(16)};Herdr;`;
  await exec("/usr/bin/xattr", ["-w", "com.apple.quarantine", flag, local], { timeout: 5000 }).catch(() => null);
}

export async function isLocalDirectory(path) {
  if (!path) return false;
  const expanded = path.startsWith("~/") ? m.normalize(`${home()}/${path.slice(2)}`) : path;
  if (!expanded.startsWith("/")) return false;
  const r = await exec("/bin/test", ["-d", expanded], { timeout: 2500 }).catch(() => null);
  return r?.code === 0;
}

const PROBE_OR_FETCH = [
  'p=$1; if [ -d "$p" ]; then exit 4; fi;',
  '[ -f "$p" ] && [ -r "$p" ] || exit 3;',
  'sz=$(wc -c <"$p" | tr -d "[:space:]");',
  HASH_SH,
  'if [ -n "$2" ] && [ "$h" = "$2" ]; then printf "HIT %s %s\\n" "$sz" "$h"; exit 0; fi;',
  'if [ "$sz" -gt "$3" ]; then printf "BIG %s %s\\n" "$sz" "$h"; exit 0; fi;',
  'printf "MISS %s %s\\n" "$sz" "$h";',
  'exec base64 <"$p"',
].join(" ");

const imageDimCache = new Map();
async function readUtf8Fast(localPath, fallbackBytes = null) {
  try {
    return await fs.readFile(localPath, "utf8");
  } catch {
    const b = fallbackBytes ?? (await fs.readFile(localPath));
    return m.decodeUtf8(b);
  }
}

async function readHeadUtf8(localPath, maxBytes = 524_288) {
  const r = await exec("/usr/bin/head", ["-c", String(maxBytes), localPath], { timeout: 10_000 }).catch(() => null);
  if (r?.code === 0) return r.stdout ?? "";
  return (await readUtf8Fast(localPath)).slice(0, maxBytes);
}

const pathHashCache = new Map();
let pathIndexLoaded = false;
const pathIndexFile = () => `${cacheDir()}/path-index.json`;

async function loadPathIndex() {
  if (pathIndexLoaded) return;
  pathIndexLoaded = true;
  try {
    const raw = await fs.readFile(pathIndexFile(), "utf8");
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && v) pathHashCache.set(k, v);
      }
    }
  } catch {
    // fresh index
  }
}

function rememberPathHash(machine, path, digest) {
  const key = `${machine ?? ""}:${path}`;
  if (pathHashCache.get(key) === digest) return;
  pathHashCache.set(key, digest);
  if (pathHashCache.size > 500) {
    const firstKey = pathHashCache.keys().next().value;
    if (firstKey !== undefined) pathHashCache.delete(firstKey);
  }
  const obj = Object.fromEntries(pathHashCache.entries());
  fs.mkdir(cacheDir(), { recursive: true })
    .then(() => fs.writeFile(pathIndexFile(), JSON.stringify(obj)))
    .catch(() => {});
}

export async function fetchFile(machine, path, { maxBytes = m.MAX_FILE, sshDest, timeoutMs = 60_000, probe = null, needBytes = true } = {}) {
  const base = m.baseName(path);
  await fs.mkdir(byHashDir(), { recursive: true });
  const action = m.artifactAction(path);
  const suffix = action === "source" ? ".txt" : "";

  // Single-RTT remote path (1 round-trip for BOTH cache hit AND cache miss <= INLINE_MAX!)
  if (machine && !probe) {
    await loadPathIndex();
    const knownHash = pathHashCache.get(`${machine}:${path}`) ?? "";
    let verifiedKnown = "";
    if (knownHash) {
      const candidate = `${byHashDir()}/${m.hashCacheName(knownHash, path, suffix)}`;
      if (await fs.exists(candidate).catch(() => false)) verifiedKnown = knownHash;
    }
    const inlineCap = Math.min(m.INLINE_MAX, maxBytes);
    const r = await exec(
      "/bin/sh",
      ["-c", PROBE_OR_FETCH, "sh", path, verifiedKnown, String(inlineCap)],
      { on: machine, timeout: timeoutMs },
    ).catch((e) => ({ code: -1, stderr: message(e), stdout: "" }));
    if (r.code === 4) {
      const err = new Error(`${base} is a folder on ${machine}, not a file.`);
      err.code = "EISDIR";
      throw err;
    }
    if (r.code === 3) {
      const err = new Error(`${base} not found on ${machine} (not created yet or moved).`);
      err.code = "ENOENT";
      throw err;
    }
    if (r.code === 0 && r.stdout) {
      const nl = r.stdout.indexOf("\n");
      const header = (nl < 0 ? r.stdout : r.stdout.slice(0, nl)).trim();
      const parts = header.split(/\s+/);
      const tag = parts[0];
      const size = parseInt(parts[1], 10);
      const hash = parts[2];
      if ((tag === "HIT" || tag === "MISS" || tag === "BIG") && Number.isFinite(size) && hash) {
        if (size > maxBytes) {
          throw new Error(`${base} is ${Math.max(1, Math.round(size / 1048576))} MB, above the preview limit.`);
        }
        const name = m.hashCacheName(hash, path, suffix);
        const local = `${byHashDir()}/${name}`;
        const rel = `data/${MOD}/cache/by-hash/${name}`;
        rememberPathHash(machine, path, hash);

        if (tag === "HIT" || (tag === "BIG" && (await fs.exists(local).catch(() => false)))) {
          if (!needBytes) {
            touchLater(local);
            return { local, rel, bytes: null, hash, size, cached: true };
          }
          try {
            const cachedBytes = await fs.readFile(local);
            if (cachedBytes.length === size) {
              touchLater(local);
              return { local, rel, bytes: cachedBytes, hash, size, cached: true };
            }
          } catch {
            // fall through to re-fetch
          }
        }
        if (tag === "MISS") {
          const payload = nl < 0 ? "" : r.stdout.slice(nl + 1);
          const bytes = m.decodeBase64(payload);
          if (bytes.length !== size) throw new Error(`${base} changed while it was copied from ${machine}. Try again.`);
          const tmp = `${local}.tmp-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`;
          try {
            await fs.writeFile(tmp, bytes);
            await quarantine(tmp);
            const mv = await exec("/bin/mv", ["-f", "--", tmp, local], { timeout: 5000 }).catch(() => null);
            if (mv?.code !== 0) {
              await fs.writeFile(local, bytes);
              await quarantine(local);
              await fs.unlink(tmp).catch(() => {});
            }
          } catch (e) {
            await fs.unlink(tmp).catch(() => {});
            throw e;
          }
          return { local, rel, bytes, hash, size, cached: false };
        }
        probe = { size, hash };
      }
    }
  }

  const { size, hash } = probe ?? (await probeFile(machine, path, timeoutMs));
  if (size > maxBytes) {
    throw new Error(`${base} is ${Math.max(1, Math.round(size / 1048576))} MB, above the preview limit.`);
  }
  const name = m.hashCacheName(hash, path, suffix);
  const local = `${byHashDir()}/${name}`;
  const rel = `data/${MOD}/cache/by-hash/${name}`;
  if (machine) rememberPathHash(machine, path, hash);

  // Content-hash cache hit: zero network transfer!
  if (await fs.exists(local).catch(() => false)) {
    if (!needBytes) {
      touchLater(local);
      return { local, rel, bytes: null, hash, size, cached: true };
    }
    try {
      const cachedBytes = await fs.readFile(local);
      if (cachedBytes.length === size) {
        touchLater(local);
        return { local, rel, bytes: cachedBytes, hash, size, cached: true };
      }
    } catch {
      // fall through to re-fetch
    }
  }

  const tmp = `${local}.tmp-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`;
  const failed = (e) => ({ code: -1, stderr: message(e) });
  let bytes = null;
  let actualSize = size;
  try {
    if (machine && size <= m.INLINE_MAX) {
      const r = await exec("/bin/sh", ["-c", BASE64, "sh", path], { on: machine, timeout: timeoutMs }).catch(failed);
      if (r.code !== 0) throw new Error(`Couldn't copy ${base} from ${machine}.`);
      bytes = m.decodeBase64(r.stdout);
      if (bytes.length !== size) throw new Error(`${base} changed while it was copied from ${machine}. Try again.`);
      actualSize = bytes.length;
      await fs.writeFile(tmp, bytes);
    } else if (machine) {
      // Stream raw binary natively over `hc exec` (zero QuickJS base64/RAM overhead), falling back to `scp`.
      const hcBin = await findHcBin();
      const streamTimeout = Math.max(timeoutMs, 300_000);
      const streamSh = 'hc=$1; m=$2; p=$3; dst=$4; exec "$hc" exec --on "$m" -- /bin/cat -- "$p" >"$dst"';
      let copied = false;
      if (hcBin) {
        const sr = await exec("/bin/sh", ["-c", streamSh, "sh", hcBin, machine, path, tmp], { timeout: streamTimeout }).catch(failed);
        if (sr.code === 0) {
          const szOut = await exec("/bin/sh", ["-c", 'wc -c <"$1"', "sh", tmp], { timeout: 5000 }).catch(() => null);
          const gotSize = szOut?.code === 0 ? m.parseSize(szOut.stdout) : null;
          if (gotSize !== null && (gotSize === size || (size > 0 && gotSize > 0))) {
            actualSize = gotSize;
            copied = true;
          }
        }
      }
      if (!copied) {
        await fs.unlink(tmp).catch(() => {});
        let target = sshDest;
        if (target === undefined) target = await sshTarget(machine);
        if (!target) throw new Error(`Couldn't copy ${base} from ${machine} (and ${machine} has no direct ssh address).`);
        const r = await exec("/usr/bin/scp", ["-q", "-o", "BatchMode=yes", "--", `${target}:${path}`, tmp], { timeout: streamTimeout }).catch(failed);
        if (r.code !== 0) throw new Error(`Couldn't copy ${base} from ${machine}.`);
        const szOut = await exec("/bin/sh", ["-c", 'wc -c <"$1"', "sh", tmp], { timeout: 5000 }).catch(() => null);
        actualSize = szOut?.code === 0 ? (m.parseSize(szOut.stdout) ?? size) : size;
      }
      if (needBytes) {
        bytes = await fs.readFile(tmp);
        actualSize = bytes.length;
      }
    } else {
      const r = await exec("/bin/cp", ["--", path, tmp], { timeout: timeoutMs }).catch(failed);
      if (r.code !== 0) throw new Error(`Couldn't copy ${base}.`);
      if (needBytes) {
        bytes = await fs.readFile(tmp);
        actualSize = bytes.length;
      } else {
        const szOut = await exec("/bin/sh", ["-c", 'wc -c <"$1"', "sh", tmp], { timeout: 5000 }).catch(() => null);
        actualSize = szOut?.code === 0 ? (m.parseSize(szOut.stdout) ?? size) : size;
      }
    }
    if (actualSize > maxBytes) {
      throw new Error(`${base} exceeds the preview size limit.`);
    }
    if (machine) await quarantine(tmp);
    const mv = await exec("/bin/mv", ["-f", "--", tmp, local], { timeout: 5000 }).catch(() => null);
    if (mv?.code !== 0) {
      if (bytes) {
        await fs.writeFile(local, bytes);
      } else {
        const cp = await exec("/bin/cp", ["-f", "--", tmp, local], { timeout: 15_000 }).catch(() => null);
        if (cp?.code !== 0) throw new Error(`Couldn't cache ${base} locally.`);
      }
      if (machine) await quarantine(local);
      await fs.unlink(tmp).catch(() => {});
    }
    return { local, rel, bytes: needBytes ? bytes : null, hash, size: actualSize, cached: false };
  } catch (e) {
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
}

export async function sweepCache(days = 3) {
  const cutoff = Date.now() - days * 86_400_000;
  const names = await fs.readdir(cacheDir()).catch(() => []);
  for (const name of names) {
    if (
      name === "by-hash" ||
      name === "bundles" ||
      name === "remote-homes.json" ||
      name === "path-index.json" ||
      name.startsWith("ready-")
    ) {
      continue;
    }
    const ts = m.cacheTime(name);
    if (ts > 1_600_000_000_000 && ts < cutoff) {
      const target = `${cacheDir()}/${name}`;
      await exec("/bin/rm", ["-rf", "--", target], { timeout: 5000 }).catch(() => fs.unlink(target).catch(() => {}));
    }
  }
  // Clean up orphaned ready-*.flag files older than 1 hour.
  await exec("/usr/bin/find", [cacheDir(), "-maxdepth", "1", "-name", "ready-*.flag", "-mmin", "+60", "-delete"], { timeout: 5000 }).catch(() => {});
  // Evict hash-cached files & bundles untouched for `days` days (LRU via mtime touched on cache hit).
  const d = String(Math.max(1, Math.floor(days)));
  await exec("/usr/bin/find", [byHashDir(), "-type", "f", "-mtime", `+${d}`, "-delete"], { timeout: 10_000 }).catch(() => {});
  await exec("/usr/bin/find", [bundlesDir(), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-mtime", `+${d}`, "-exec", "/bin/rm", "-rf", "{}", "+"], { timeout: 10_000 }).catch(() => {});
}

const HTML_APP_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>html-render</string>
  <key>CFBundleIdentifier</key><string>dev.herdr.preview</string>
  <key>CFBundleName</key><string>Herdr Preview</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;

let compilePromise = null;
let verifiedHtmlBin = null;
let verifiedHtmlApp = null;
export async function ensureHtmlRenderBin() {
  const src = `${appHome()}/mods/${MOD}/html-render.swift`;
  const bin = `${binDir()}/html-render`;
  if (verifiedHtmlBin === bin) return bin;
  const check = await exec("/bin/sh", ["-c", '[ -x "$2" ] && [ ! "$1" -nt "$2" ]', "sh", src, bin], { timeout: 3000 }).catch(() => null);
  if (check?.code === 0) {
    verifiedHtmlBin = bin;
    return bin;
  }
  if (compilePromise) return compilePromise;
  compilePromise = (async () => {
    await fs.mkdir(binDir(), { recursive: true });
    const tmp = `${bin}.tmp-${Date.now().toString(36)}`;
    const r = await exec("/usr/bin/swiftc", ["-O", src, "-o", tmp], { timeout: 60_000 });
    if (r.code !== 0) {
      await fs.unlink(tmp).catch(() => {});
      throw new Error(`Couldn't compile html-render: ${(r.stderr || "").trim() || "swiftc failed"}`);
    }
    const mv = await exec("/bin/mv", ["-f", "--", tmp, bin], { timeout: 5000 });
    if (mv.code !== 0) {
      await fs.unlink(tmp).catch(() => {});
      throw new Error("Couldn't install html-render binary");
    }
    verifiedHtmlBin = bin;
    verifiedHtmlApp = null;
    return bin;
  })().finally(() => {
    compilePromise = null;
  });
  return compilePromise;
}

async function ensureHtmlRenderApp() {
  const appPath = `${binDir()}/HerdrPreview.app`;
  const appExec = `${appPath}/Contents/MacOS/html-render`;
  if (verifiedHtmlApp === appPath && (await fs.exists(appExec).catch(() => false))) return appPath;
  const bin = await ensureHtmlRenderBin();
  const plistPath = `${appPath}/Contents/Info.plist`;
  await fs.mkdir(`${appPath}/Contents/MacOS`, { recursive: true });
  if (!(await fs.exists(plistPath).catch(() => false))) {
    await fs.writeFile(plistPath, HTML_APP_PLIST).catch(() => {});
  }
  const sync = await exec(
    "/bin/sh",
    ["-c", '[ -x "$2" ] && [ ! "$1" -nt "$2" ] || { rm -f "$2" && cp "$1" "$2" && /usr/bin/codesign --force --sign - "$3" >/dev/null 2>&1; }', "sh", bin, appExec, appPath],
    { timeout: 8000 },
  ).catch(() => null);
  if (sync?.code !== 0) return null;
  verifiedHtmlApp = appPath;
  return appPath;
}

function bringHtmlAppToFront(appPath) {
  if (!appPath) return;
  // LaunchServices activation guarantees true foreground keyboard focus on macOS 14+ without Accessibility permission.
  exec("/usr/bin/open", ["-a", appPath], { timeout: 3000 }).catch(() => {});
}

let resolvedHcBin = null;
async function findHcBin() {
  if (resolvedHcBin) return resolvedHcBin;
  const localDefault = `${home()}/.local/bin/hc`;
  if (await fs.exists(localDefault).catch(() => false)) {
    resolvedHcBin = localDefault;
    return resolvedHcBin;
  }
  const r = await exec("/bin/sh", ["-c", 'command -v hc || printf "%s" "$HOME/.local/bin/hc"'], { timeout: 3000 }).catch(() => null);
  const p = (r?.stdout || "").trim();
  if (p) resolvedHcBin = p;
  return resolvedHcBin || localDefault;
}

const perfLines = [];
let perfLoaded = false;
function logPerf(entry) {
  try {
    const line = `${new Date().toISOString()} ${entry}`;
    const write = async () => {
      if (!perfLoaded) {
        perfLoaded = true;
        try {
          const prev = await fs.readFile(`${dataDir()}/perf.log`, "utf8");
          for (const l of prev.split("\n")) {
            if (l.trim()) perfLines.push(l.trim());
          }
        } catch {
          // fresh perf log
        }
      }
      perfLines.push(line);
      while (perfLines.length > 30) perfLines.shift();
      await fs.writeFile(`${dataDir()}/perf.log`, perfLines.join("\n") + "\n");
    };
    write().catch(() => {});
  } catch {
    // ignore perf logging failures
  }
}

let cachedCtrlPort = 0;
async function postHtmlControl(port, path, payload) {
  let sock = null;
  try {
    sock = await net.connect("127.0.0.1", port);
    const bodyBytes = m.encodeUtf8(payload).length;
    const req =
      `POST ${path} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${bodyBytes}\r\n` +
      `Connection: close\r\n\r\n` +
      payload;
    await sock.write(req);
    const resp = await sock.read(256);
    if (!resp || !resp.length) return false;
    const head = m.decodeUtf8(resp.subarray(0, Math.min(resp.length, 32)));
    return head.startsWith("HTTP/1.1 200") || head.startsWith("HTTP/1.0 200");
  } catch {
    return false;
  } finally {
    try { sock?.close(); } catch {}
  }
}

export const htmlDockStateFile = () => `${dataDir()}/html-dock.state`;

export async function readHtmlDockState() {
  try {
    return (await fs.readFile(htmlDockStateFile(), "utf8")).trim() || null;
  } catch {
    return null;
  }
}

export async function sendHtmlDock(obj) {
  const controlFile = `${dataDir()}/html-window.ctrl`;
  const payload = JSON.stringify({ ...obj, dockStateFile: htmlDockStateFile() });
  let port = cachedCtrlPort;
  if (!(port > 1024 && port < 65536)) {
    try {
      const txt = await fs.readFile(controlFile, "utf8");
      port = Number(txt.trim().split(/\s+/)[0]) || 0;
    } catch {
      port = 0;
    }
  }
  if (port > 1024 && port < 65536) {
    if (await postHtmlControl(port, "/__herdr_dock__", payload)) {
      cachedCtrlPort = port;
      return true;
    }
    cachedCtrlPort = 0;
    try {
      const txt = await fs.readFile(controlFile, "utf8");
      const fresh = Number(txt.trim().split(/\s+/)[0]) || 0;
      if (fresh > 1024 && fresh < 65536 && fresh !== port) {
        if (await postHtmlControl(fresh, "/__herdr_dock__", payload)) {
          cachedCtrlPort = fresh;
          return true;
        }
      }
    } catch {}
  }
  return false;
}

export async function runHtmlSnapshot(bin, args, timeoutMs = HTML_SNAPSHOT_TIMEOUT_MS) {
  const cleanExec = 'bin=$1; shift; exec /usr/bin/env -u __CFBundleIdentifier "$bin" "$@" </dev/null >/dev/null 2>&1';
  const r = await exec("/bin/sh", ["-c", cleanExec, "sh", bin, ...args], { timeout: timeoutMs }).catch(() => null);
  if (r?.code === 0) return r;
  const fallback = await hc(["exec", "--", "/usr/bin/env", "-u", "__CFBundleIdentifier", bin, ...args]).catch((e) => ({
    code: -1,
    stderr: message(e),
  }));
  return fallback;
}

export async function openHtmlInteractiveWindow(localHtml, title, baseDir, opts = {}) {
  const hcBin = opts.remoteMachine && opts.remoteRoot ? await findHcBin() : null;
  const controlFile = `${dataDir()}/html-window.ctrl`;
  const dockStateFile = htmlDockStateFile();
  const appPath = `${binDir()}/HerdrPreview.app`;
  const directUrl = typeof opts.url === "string" && opts.url ? opts.url : null;
  const directVideo = typeof opts.videoPath === "string" && opts.videoPath ? opts.videoPath : null;
  const isDocked = Boolean(opts.dock && opts.dock.width >= 120 && opts.dock.height >= 120);

  // Ultra-fast warm path via in-process TCP net.connect (< 2ms).
  const payload = JSON.stringify({
    htmlPath: localHtml || undefined,
    url: directUrl || undefined,
    videoPath: directVideo || undefined,
    title: title || undefined,
    baseDir: baseDir || undefined,
    remoteMachine: opts.remoteMachine || undefined,
    remoteRoot: opts.remoteRoot || undefined,
    hcBin: hcBin || undefined,
    dock: isDocked ? opts.dock : undefined,
    dockStateFile,
  });
  let ctrlPort = cachedCtrlPort;
  if (!(ctrlPort > 1024 && ctrlPort < 65536)) {
    try {
      const ctrlText = await fs.readFile(controlFile, "utf8");
      ctrlPort = Number(ctrlText.trim().split(/\s+/)[0]) || 0;
    } catch {
      ctrlPort = 0;
    }
  }
  if (ctrlPort > 1024 && ctrlPort < 65536) {
    if (await postHtmlControl(ctrlPort, "/__herdr_open__", payload)) {
      cachedCtrlPort = ctrlPort;
      if (!isDocked && (verifiedHtmlApp === appPath || (await fs.exists(`${appPath}/Contents/MacOS/html-render`).catch(() => false)))) {
        verifiedHtmlApp = appPath;
        bringHtmlAppToFront(appPath);
      }
      return true;
    }
    cachedCtrlPort = 0;
    // Re-read controlFile once in case a new daemon restarted on another port
    try {
      const ctrlText = await fs.readFile(controlFile, "utf8");
      const freshPort = Number(ctrlText.trim().split(/\s+/)[0]) || 0;
      if (freshPort > 1024 && freshPort < 65536 && freshPort !== ctrlPort) {
        if (await postHtmlControl(freshPort, "/__herdr_open__", payload)) {
          cachedCtrlPort = freshPort;
          if (!isDocked && (verifiedHtmlApp === appPath || (await fs.exists(`${appPath}/Contents/MacOS/html-render`).catch(() => false)))) {
            verifiedHtmlApp = appPath;
            bringHtmlAppToFront(appPath);
          }
          return true;
        }
      }
    } catch {
      // fall through to cold launch
    }
  }

  const readyApp = await ensureHtmlRenderApp();
  const bin = readyApp ? `${readyApp}/Contents/MacOS/html-render` : await ensureHtmlRenderBin();
  const args = directUrl
    ? ["--window", "--url", directUrl]
    : directVideo
      ? ["--window", "--video", directVideo]
      : ["--window", localHtml];
  if (title) args.push("--title", title);
  if (baseDir) args.push("--base-dir", baseDir);
  if (opts.remoteMachine && opts.remoteRoot && hcBin) {
    args.push("--remote-machine", opts.remoteMachine, "--remote-root", opts.remoteRoot, "--hc-bin", hcBin);
  }
  if (isDocked) {
    args.push(
      "--dock-width", String(Math.round(opts.dock.width)),
      "--dock-height", String(Math.round(opts.dock.height)),
      "--dock-right", String(Math.round(opts.dock.rightInset ?? 8)),
      "--dock-bottom", String(Math.round(opts.dock.bottomInset ?? 8)),
      "--dock-radius", String(Math.round(opts.dock.cornerRadius ?? 11)),
    );
  }
  const pidFile = `${dataDir()}/html-window.pid`;
  args.push("--pid-file", pidFile, "--control-file", controlFile, "--dock-state-file", dockStateFile);

  let readyFile = null;
  if (opts.waitReady) {
    await fs.mkdir(cacheDir(), { recursive: true });
    readyFile = `${cacheDir()}/ready-${makeJobId()}.flag`;
    args.push("--ready-file", readyFile);
  }

  let launched = false;
  if (readyApp) {
    const openArgs = isDocked ? ["-g", "-n", "-a", readyApp, "--args", ...args] : ["-n", "-a", readyApp, "--args", ...args];
    const rApp = await exec("/usr/bin/open", openArgs, { timeout: 5000 }).catch(() => null);
    launched = rApp?.code === 0;
  }
  if (!launched) {
    const detach = 'bin=$1; shift; /usr/bin/env -u __CFBundleIdentifier "$bin" "$@" </dev/null >/dev/null 2>&1 &';
    const r = await exec("/bin/sh", ["-c", detach, "sh", bin, ...args], { timeout: 5000 }).catch(() => null);
    if (r?.code !== 0) return false;
  }

  if (readyFile) {
    const deadline = Date.now() + 4500;
    const sleepFn = typeof opts.sleep === "function" ? opts.sleep : (ms) => exec("/bin/sleep", [String(ms / 1000)], { timeout: ms + 2000 }).catch(() => null);
    let ready = false;
    while (Date.now() < deadline) {
      if (opts.loadId && isCancelled(opts.loadId)) break;
      const ok = await fs.exists(readyFile).catch(() => false);
      if (ok) {
        ready = true;
        break;
      }
      await sleepFn(30);
    }
    await fs.unlink(readyFile).catch(() => {});
    try {
      const ctrlText = await fs.readFile(controlFile, "utf8");
      cachedCtrlPort = Number(ctrlText.trim().split(/\s+/)[0]) || 0;
    } catch {}
    if (ready && readyApp && !isDocked) bringHtmlAppToFront(readyApp);
    return ready;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Markdown image resolver & concurrent cache loader

const HOME_SH = 'printf "%s\\n" "$HOME"';
const remoteHomes = new Map();
let remoteHomesLoaded = false;
const remoteHomesFile = () => `${cacheDir()}/remote-homes.json`;

async function loadRemoteHomes() {
  if (remoteHomesLoaded) return;
  remoteHomesLoaded = true;
  try {
    const raw = await fs.readFile(remoteHomesFile(), "utf8");
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && v.startsWith("/")) remoteHomes.set(k, v);
      }
    }
  } catch {
    // fresh cache
  }
}

export async function expandHome(machine, path) {
  if (!path?.startsWith("~/")) return path;
  if (!machine) return m.normalize(`${home()}/${path.slice(2)}`);
  await loadRemoteHomes();
  const cached = remoteHomes.get(machine);
  if (cached) return m.normalize(`${cached}/${path.slice(2)}`);
  const r = await exec("/bin/sh", ["-c", HOME_SH, "sh"], { on: machine, timeout: 10_000 }).catch(() => null);
  const dir = r?.code === 0 ? r.stdout.trim() : "";
  if (!dir.startsWith("/") || m.hasControl(dir)) throw new Error(`Couldn't find your home folder on ${machine}.`);
  remoteHomes.set(machine, dir);
  fs.mkdir(cacheDir(), { recursive: true })
    .then(() => fs.writeFile(remoteHomesFile(), JSON.stringify(Object.fromEntries(remoteHomes.entries()))))
    .catch(() => {});
  return m.normalize(`${dir}/${path.slice(2)}`);
}

async function fetchImageAsset(resolved, machine, timeoutMs) {
  if (!resolved) throw new Error("Unsupported image URL");
  await fs.mkdir(cacheDir(), { recursive: true });

  if (resolved.kind === "data") {
    let bytes;
    if (resolved.isBase64) {
      bytes = m.decodeBase64(resolved.payload);
    } else {
      let text = resolved.payload;
      try {
        text = decodeURIComponent(text);
      } catch {
        // use raw payload
      }
      bytes = m.encodeUtf8(text);
    }
    if (!bytes.length) throw new Error("Empty data URI");
    const name = m.cacheName(null, `inline.${resolved.ext}`, Date.now());
    const local = `${cacheDir()}/${name}`;
    const rel = `data/${MOD}/cache/${name}`;
    await fs.writeFile(local, bytes);
    const size = m.imageSize(bytes);
    return { local, rel, size, resolvedPath: `inline.${resolved.ext}`, assetMachine: null };
  }

  if (resolved.kind === "http") {
    await fs.mkdir(byHashDir(), { recursive: true });
    const u = new URL(resolved.url);
    const extMatch = u.pathname.match(/\.(png|jpe?g|gif|webp|bmp|svg)$/i);
    const base = m.baseName(u.pathname) || "remote-image";
    const fileLabel = extMatch ? base : `${base}.png`;
    const name = m.hashCacheName(`url${m.hash(resolved.url)}`, fileLabel);
    const local = `${byHashDir()}/${name}`;
    const rel = `data/${MOD}/cache/by-hash/${name}`;
    if (await fs.exists(local).catch(() => false)) {
      try {
        const cachedBytes = await fs.readFile(local);
        if (cachedBytes.length > 0) {
          touchLater(local);
          return { local, rel, size: m.imageSize(cachedBytes), resolvedPath: resolved.url, assetMachine: null };
        }
      } catch {
        // re-fetch below
      }
    }
    const sec = Math.max(2, Math.ceil(timeoutMs / 1000));
    const r = await exec(
      "/usr/bin/curl",
      ["-fsSL", "--max-time", String(sec), "--max-filesize", "52428800", "-o", local, "--", resolved.url],
      { timeout: timeoutMs + 2000 },
    ).catch((e) => ({ code: -1, stderr: message(e) }));
    if (r.code !== 0) {
      await fs.unlink(local).catch(() => {});
      throw new Error(`HTTP download failed`);
    }
    const bytes = await fs.readFile(local);
    await quarantine(local);
    const size = m.imageSize(bytes);
    return { local, rel, size, resolvedPath: resolved.url, assetMachine: null };
  }

  if (resolved.kind === "file") {
    const primary = await expandHome(machine, resolved.path);
    let got;
    let actualPath = primary;
    try {
      got = await fetchFile(machine, primary, { maxBytes: 50 * 1024 * 1024, timeoutMs, probe: resolved.probe ?? null, needBytes: false });
    } catch (e) {
      if (e?.code === "ENOENT" && resolved.fallbackPath) {
        const fb = await expandHome(machine, resolved.fallbackPath);
        got = await fetchFile(machine, fb, { maxBytes: 50 * 1024 * 1024, timeoutMs, needBytes: false });
        actualPath = fb;
      } else {
        throw e;
      }
    }
    let size = imageDimCache.get(got.hash) ?? null;
    if (!size) {
      const bytes = got.bytes ?? (await fs.readFile(got.local));
      size = m.imageSize(bytes);
      if (size) imageDimCache.set(got.hash, size);
    }
    return { local: got.local, rel: got.rel, size, resolvedPath: actualPath, assetMachine: machine };
  }

  throw new Error("Unsupported image scheme");
}

async function prepareMarkdownSegments(text, machine, mdPath, loadId) {
  const segments = parseMarkdownSegments(text, mdPath);
  const imageSegs = segments.filter((s) => s.type === "image");
  if (!imageSegs.length) return { segments, docImages: [], totalImages: 0 };

  const uniqueSrcs = [];
  const seen = new Set();
  for (const seg of imageSegs) {
    if (!seen.has(seg.src) && uniqueSrcs.length < MAX_MD_IMAGES) {
      seen.add(seg.src);
      uniqueSrcs.push(seg.src);
    }
  }

  // Resolve targets first and batch-probe all remote file images in ONE single SSH round-trip!
  const resolvedTargets = new Map();
  const batchPaths = [];
  const batchSrcs = [];
  for (const src of uniqueSrcs) {
    const target = resolveMarkdownTarget(src, mdPath);
    resolvedTargets.set(src, target);
    if (machine && target?.kind === "file" && target.path && !target.path.startsWith("~/")) {
      batchPaths.push(target.path);
      batchSrcs.push(src);
    }
  }
  if (batchPaths.length > 1) {
    const probed = await probeBatch(machine, batchPaths, 10_000);
    throwIfCancelled(loadId);
    for (let i = 0; i < batchSrcs.length; i++) {
      const p = probed.get(i);
      if (p) resolvedTargets.set(batchSrcs[i], { ...resolvedTargets.get(batchSrcs[i]), probe: p });
    }
  }

  const results = new Map();
  const total = uniqueSrcs.length;
  let done = 0;
  const deadline = Date.now() + MD_TOTAL_TIMEOUT_MS;
  updateLoad(loadId, `Fetching images (0/${total})…`);

  await m.each(uniqueSrcs, MD_IMAGE_CONCURRENCY, async (src) => {
    throwIfCancelled(loadId);
    const remaining = deadline - Date.now();
    if (remaining <= 250) {
      results.set(src, { error: "Timed out fetching images" });
      return;
    }
    const perTimeout = Math.min(MD_IMAGE_TIMEOUT_MS, remaining);
    try {
      const target = resolvedTargets.get(src);
      const loaded = await fetchImageAsset(target, machine, perTimeout);
      results.set(src, loaded);
    } catch (e) {
      if (e?.cancelled) throw e;
      results.set(src, { error: message(e) });
    } finally {
      done++;
      updateLoad(loadId, `Fetching images (${done}/${total})…`);
    }
  });

  const docImages = [];
  const hydrated = [];
  let totalImages = 0;
  for (const seg of segments) {
    if (seg.type !== "image") {
      hydrated.push(seg);
      continue;
    }
    if (!seen.has(seg.src)) {
      if (!seg.fromLink) {
        totalImages++;
        hydrated.push({ ...seg, error: `Image limit (${MAX_MD_IMAGES}) exceeded` });
      }
      continue;
    }
    const res = results.get(seg.src);
    if (!res || res.error || !res.rel) {
      if (!seg.fromLink) {
        totalImages++;
        hydrated.push({ ...seg, error: res?.error || "Image unavailable" });
      }
      continue;
    }
    totalImages++;
    const idx = docImages.length;
    docImages.push({
      file: res.rel,
      local: res.local,
      name: seg.alt || m.baseName(res.resolvedPath || seg.src) || `image-${idx + 1}`,
      path: res.resolvedPath || seg.src,
      machine: res.assetMachine,
      w: res.size?.w ?? null,
      h: res.size?.h ?? null,
    });
    hydrated.push({
      ...seg,
      rel: res.rel,
      local: res.local,
      w: res.size?.w ?? null,
      h: res.size?.h ?? null,
      docImageIndex: idx,
    });
  }

  return { segments: hydrated, docImages, totalImages };
}

// ---------------------------------------------------------------------------
// HTML preparation: relative asset mirroring + Reader segments + WebKit snapshot

function ancestorDir(dir, levels) {
  let cur = dir || "/";
  for (let i = 0; i < levels; i++) {
    const next = dirOf(cur);
    if (!next || next === "/") break;
    cur = next;
  }
  return cur;
}

async function prepareHtmlFiles(machine, path, loadId) {
  // Local HTML fast path: zero copy, zero QuickJS file decode — serve directly from disk!
  if (!machine) {
    const baseDir = ancestorDir(dirOf(path), 2);
    return {
      text: null,
      title: null,
      localHtml: path,
      downloadSource: path,
      baseDir,
      remoteRoot: null,
      hash: null,
    };
  }

  // Fast single-RTT path for previously bundled remote HTML: probe entry + all known static assets
  // in ONE SSH round-trip! On hit: ZERO bytes transferred AND ZERO bytes decoded in QuickJS!
  const bundleRoot = `${bundlesDir()}/${m.hash(`${machine}:${path}`)}`;
  const manifestPath = `${bundleRoot}/.herdr-manifest.json`;
  try {
    const rawManifest = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(rawManifest);
    const meta = manifest?.__meta__;
    if (meta && meta.localHtml && meta.remoteRoot && meta.entryHash && Array.isArray(meta.assets)) {
      const remoteDir = dirOf(path);
      const allPaths = [path, ...meta.assets.map((rel) => m.normalize(`${remoteDir}/${rel}`))];
      const probed = await probeBatch(machine, allPaths, 10_000);
      throwIfCancelled(loadId);
      const entryProbe = probed.get(0);
      if (entryProbe && entryProbe.hash === meta.entryHash && (await fs.exists(meta.localHtml).catch(() => false))) {
        let allAssetsFresh = true;
        for (let i = 0; i < meta.assets.length; i++) {
          const relAsset = meta.assets[i];
          const ap = probed.get(i + 1);
          const expected = manifest[relAsset];
          if (!ap || !expected || ap.hash !== expected.hash || !(await fs.exists(expected.local).catch(() => false))) {
            allAssetsFresh = false;
            break;
          }
        }
        if (allAssetsFresh) {
          touchLater(bundleRoot);
          return {
            text: null,
            title: meta.title || null,
            localHtml: meta.localHtml,
            downloadSource: meta.downloadSource || meta.localHtml,
            baseDir: bundleRoot,
            remoteRoot: meta.remoteRoot,
            hash: meta.entryHash,
          };
        }
      }
    }
  } catch (e) {
    if (e?.cancelled) throw e;
    // fall through to normal sync
  }

  const got = await fetchFile(machine, path, { maxBytes: m.HTML_MAX, needBytes: false });
  throwIfCancelled(loadId);
  // For multi-MB single-file HTML bundles (e.g. inline base64 WebGL/GLB demos up to 50 MB),
  // scan only the first 512 KB for <title> and external assets so QuickJS never regex-scans a 50 MB string!
  const isLargeHtml = got.size > 2 * 1024 * 1024;
  const text = isLargeHtml ? null : await readUtf8Fast(got.local, got.bytes);
  const scanText = text ?? (await readHeadUtf8(got.local, 524_288));
  const pageTitle = extractHtmlTitle(scanText);
  const { assets, maxUp } = extractHtmlAssets(scanText);
  const upLevels = Math.max(maxUp, 2);

  const remoteDir = dirOf(path);
  const remoteRoot = ancestorDir(remoteDir, upLevels);
  const relDir =
    remoteRoot !== "/" && remoteDir.startsWith(`${remoteRoot}/`)
      ? remoteDir.slice(remoteRoot.length + 1)
      : remoteRoot === "/"
        ? remoteDir.replace(/^\/+/, "")
        : "";
  const anchorDir = relDir ? `${bundleRoot}/${relDir}` : bundleRoot;
  await fs.mkdir(anchorDir, { recursive: true });
  touchLater(bundleRoot);

  let manifest = {};
  try {
    const rawManifest = await fs.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(rawManifest);
    if (parsed && typeof parsed === "object") manifest = parsed;
  } catch {
    manifest = {};
  }

  const safeName = m.baseName(path).replace(/[^A-Za-z0-9._-]/g, "_") || "index.html";
  const localHtml = `${anchorDir}/${/\.html?$/i.test(safeName) ? safeName : `${safeName}.html`}`;
  const entryKey = `__entry__:${safeName}`;
  const entryHit = manifest[entryKey]?.hash === got.hash && (await fs.exists(localHtml).catch(() => false));
  if (!entryHit) {
    if (got.bytes) {
      await fs.writeFile(localHtml, got.bytes);
    } else {
      await exec("/bin/cp", ["-f", "--", got.local, localHtml], { timeout: 10_000 });
    }
    await quarantine(localHtml);
    manifest[entryKey] = { hash: got.hash, size: got.size };
  }
  const baseDir = bundleRoot;

  const trackedAssets = [];
  if (assets.length > 0) {
    const remoteAssetPaths = assets.map((relAsset) => m.normalize(`${remoteDir}/${relAsset}`));
    const probedMap = await probeBatch(machine, remoteAssetPaths, 10_000);
    throwIfCancelled(loadId);

    const toSync = [];
    for (let i = 0; i < assets.length; i++) {
      const relAsset = assets[i];
      const localAssetPath = m.normalize(`${anchorDir}/${relAsset}`);
      if (!localAssetPath.startsWith(`${bundleRoot}/`)) continue;
      const p = probedMap.get(i) ?? null;
      if (!p) continue;
      trackedAssets.push(relAsset);
      if (manifest[relAsset]?.hash === p.hash && (await fs.exists(localAssetPath).catch(() => false))) {
        if (!manifest[relAsset].local) manifest[relAsset].local = localAssetPath;
        continue;
      }
      toSync.push({ relAsset, remoteAssetPath: remoteAssetPaths[i], localAssetPath, probe: p });
    }

    if (toSync.length > 0) {
      let done = 0;
      const deadline = Date.now() + 12_000;
      updateLoad(loadId, `Fetching assets (0/${toSync.length})…`);
      await m.each(toSync, 4, async ({ relAsset, remoteAssetPath, localAssetPath, probe }) => {
        throwIfCancelled(loadId);
        const remaining = deadline - Date.now();
        if (remaining <= 250) return;
        try {
          const fetched = await fetchFile(machine, remoteAssetPath, {
            maxBytes: MAX_HTML_ASSET_BYTES,
            timeoutMs: Math.min(8000, remaining),
            probe,
            needBytes: false,
          });
          await fs.mkdir(dirOf(localAssetPath), { recursive: true });
          if (fetched.bytes) {
            await fs.writeFile(localAssetPath, fetched.bytes);
          } else {
            await exec("/bin/cp", ["-f", "--", fetched.local, localAssetPath], { timeout: 10_000 });
          }
          await quarantine(localAssetPath);
          manifest[relAsset] = { hash: fetched.hash, size: fetched.size, local: localAssetPath };
        } catch {
          // Non-fatal: dynamic/missing assets can also be fetched on demand by html-render
        } finally {
          done++;
          updateLoad(loadId, `Fetching assets (${done}/${toSync.length})…`);
        }
      });
    }
  }

  manifest.__meta__ = {
    localHtml,
    downloadSource: got.local,
    remoteRoot,
    entryHash: got.hash,
    title: pageTitle,
    assets: trackedAssets,
  };
  await fs.writeFile(manifestPath, JSON.stringify(manifest)).catch(() => {});

  return {
    text,
    title: pageTitle,
    localHtml,
    downloadSource: got.local,
    baseDir,
    remoteRoot,
    hash: got.hash,
  };
}

async function prepareHtmlFallback(machine, path, files, loadId) {
  const localHtml = files.localHtml;
  const baseDir = files.baseDir;
  const remoteRoot = files.remoteRoot;
  let text = files.text;
  if (text == null) {
    const szRes = await exec("/bin/sh", ["-c", 'wc -c <"$1"', "sh", localHtml], { timeout: 3000 }).catch(() => null);
    const localSize = szRes?.code === 0 ? (m.parseSize(szRes.stdout) ?? 0) : 0;
    text = localSize > 2 * 1024 * 1024 ? await readHeadUtf8(localHtml, 524_288) : await readUtf8Fast(localHtml);
  }
  const title = files.title ?? extractHtmlTitle(text);

  // Hydrate Reader segments (`<img>` and inline `<svg>`) into `data/herdr-preview/cache/` for GPUI `image()`
  const rawReader = parseHtmlReaderSegments(text);
  const readerImages = [];
  const readerSegments = [];
  let svgIdx = 0;
  for (const seg of rawReader) {
    if (seg.type === "svg") {
      try {
        await fs.mkdir(cacheDir(), { recursive: true });
        const name = m.cacheName(machine, `inline-svg-${++svgIdx}.svg`, Date.now());
        const svgLocal = `${cacheDir()}/${name}`;
        const svgRel = `data/${MOD}/cache/${name}`;
        await fs.writeFile(svgLocal, seg.svg);
        const size = m.svgSize(seg.svg);
        const idx = readerImages.length;
        readerImages.push({
          file: svgRel,
          local: svgLocal,
          name: `svg-${svgIdx}.svg`,
          path: svgLocal,
          machine: null,
          w: size.w,
          h: size.h,
        });
        readerSegments.push({
          type: "image",
          src: `inline-svg-${svgIdx}.svg`,
          alt: "Inline SVG",
          rel: svgRel,
          local: svgLocal,
          w: size.w,
          h: size.h,
          docImageIndex: idx,
        });
      } catch {
        // skip broken inline svg
      }
      continue;
    }
    if (seg.type === "image") {
      try {
        let target = resolveMarkdownTarget(seg.src, localHtml);
        let assetMachine = null;
        if (target?.kind === "file" && seg.src.startsWith("/") && machine) {
          target = { kind: "file", path: seg.src };
          assetMachine = machine;
        }
        const loaded = await fetchImageAsset(target, assetMachine, 5000);
        const idx = readerImages.length;
        readerImages.push({
          file: loaded.rel,
          local: loaded.local,
          name: seg.alt || m.baseName(seg.src) || `image-${idx + 1}`,
          path: loaded.resolvedPath || seg.src,
          machine: loaded.assetMachine,
          w: loaded.size?.w ?? null,
          h: loaded.size?.h ?? null,
        });
        readerSegments.push({
          ...seg,
          rel: loaded.rel,
          local: loaded.local,
          w: loaded.size?.w ?? null,
          h: loaded.size?.h ?? null,
          docImageIndex: idx,
        });
      } catch (e) {
        readerSegments.push({ ...seg, error: message(e) });
      }
      continue;
    }
    readerSegments.push(seg);
  }

  // Run WebKit snapshot (`html-render --snapshot`) with content-hash cache & rAF pump
  throwIfCancelled(loadId);
  updateLoad(loadId, "Rendering HTML…");
  let snapshot = null;
  let snapLocal = null;
  let snapW = null;
  let snapH = null;
  let snapshotNote = null;

  try {
    await fs.mkdir(byHashDir(), { recursive: true });
    const snapName = m.hashCacheName(files.hash || m.hash(`${machine ?? ""}:${path}`), path, ".snap.png");
    snapLocal = `${byHashDir()}/${snapName}`;
    const snapRel = `data/${MOD}/cache/by-hash/${snapName}`;
    if (await fs.exists(snapLocal).catch(() => false)) {
      const snapBytes = await fs.readFile(snapLocal).catch(() => null);
      const sz = snapBytes ? m.imageSize(snapBytes) : null;
      if (sz && sz.w > 0 && sz.h > 0) {
        touchLater(snapLocal);
        snapshot = snapRel;
        snapW = sz.w;
        snapH = sz.h;
      }
    }
    if (!snapshot) {
      const bin = await ensureHtmlRenderBin();
      throwIfCancelled(loadId);
      const snapArgs = ["--snapshot", localHtml, snapLocal, "--width", "960", "--max-height", "6000", "--base-dir", baseDir];
      if (machine && remoteRoot) {
        const hcBin = await findHcBin();
        snapArgs.push("--remote-machine", machine, "--remote-root", remoteRoot, "--hc-bin", hcBin);
      }
      const r = await runHtmlSnapshot(bin, snapArgs, HTML_SNAPSHOT_TIMEOUT_MS);
      if (r.code === 0) {
        const snapBytes = await fs.readFile(snapLocal);
        const sz = m.imageSize(snapBytes);
        if (sz && sz.w > 0 && sz.h > 0) {
          snapshot = snapRel;
          snapW = sz.w;
          snapH = sz.h;
        } else {
          snapshotNote = "WebKit snapshot returned empty image · showing Reader view";
        }
      } else {
        snapshotNote = "WebKit snapshot timed out or unavailable · showing Reader view";
      }
    }
  } catch {
    snapshotNote = "WebKit snapshot unavailable · showing Reader view";
  }

  return {
    ...files,
    text,
    title,
    snapshot,
    snapLocal,
    snapW,
    snapH,
    snapshotNote,
    readerSegments,
    readerImages,
  };
}

// ---------------------------------------------------------------------------
// Code file preloading & wrapped sandbox recovery

async function recoverTarget(repairTerminal, fragmentPath) {
  if (!repairTerminal || !fragmentPath) return null;
  try {
    const r = await hc(["read", "--json", "--lines", "120", "--", repairTerminal]);
    if (r.code === 0) {
      const text = JSON.parse(r.stdout)?.text ?? r.stdout;
      return m.recoverWrappedSandbox(text, fragmentPath);
    }
  } catch {
    // ignore recovery failure
  }
  return null;
}

export async function readLargeCodePreview(machine, actualPath) {
  const base = m.baseName(actualPath);
  const where = machine ? { on: machine } : {};
  const st = await exec("/bin/sh", ["-c", SIZE, "sh", actualPath], { ...where, timeout: 10_000 }).catch(() => null);
  if (st?.code === 4) {
    throw new Error(`${base} is a folder${machine ? ` on ${machine}` : ""}.`);
  }
  const size = st?.code === 0 ? m.parseSize(st.stdout) : null;
  if (size === null) {
    const err = new Error(`${base} not found${machine ? ` on ${machine}` : ""} (not created yet or moved).`);
    err.code = "ENOENT";
    throw err;
  }
  if (size > m.CODE_MAX) {
    throw new Error(`${base} is ${Math.max(1, Math.round(size / 1048576))} MB · exceeds the ${Math.round(m.CODE_MAX / 1048576)} MB text preview limit.`);
  }
  if (size <= 2 * 1024 * 1024) {
    const got = await fetchFile(machine, actualPath, { maxBytes: m.CODE_MAX, needBytes: false });
    return await readUtf8Fast(got.local, got.bytes);
  }
  // 2 MB < size <= 50 MB: stream only the first 512 KB directly so preview is instant with zero 50 MB QuickJS allocation.
  const headRes = await exec("/usr/bin/head", ["-c", "524288", actualPath], { ...where, timeout: 20_000 }).catch(() => null);
  if (headRes?.code !== 0) {
    throw new Error(`Couldn't read ${base}${machine ? ` from ${machine}` : ""}.`);
  }
  return `${headRes.stdout ?? ""}\n… (showing first 512 KB of ${Math.max(1, Math.round(size / 1048576))} MB file)`;
}

async function openCodeFile(machine, path, extra = {}, loadId = null, current = () => true) {
  let actualPath = path;
  let line = extra.line ?? null;
  let column = extra.column ?? null;

  let text = await readTextFile(actualPath, { on: machine }).catch(() => null);
  throwIfCancelled(loadId);

  if (text === null && extra.repairTerminal) {
    const recovered = await recoverTarget(extra.repairTerminal, actualPath);
    throwIfCancelled(loadId);
    if (recovered) {
      const retryText = await readTextFile(recovered.path, { on: machine }).catch(() => null);
      if (retryText !== null) {
        text = retryText;
        actualPath = recovered.path;
        line = recovered.line ?? line;
        column = recovered.column ?? column;
      }
    }
  }

  if (text === null) {
    text = await readLargeCodePreview(machine, actualPath);
  }

  if (!current()) return;
  throwIfCancelled(loadId);

  if (text.includes("\0")) {
    throw new Error(`${m.baseName(actualPath)} is a binary file · no text preview.`);
  }

  const reqId = makeJobId();
  const activeSpace = spaces().find((s) => s.active)?.id ?? extra.space ?? null;
  const here = shared("layout");

  putPreloadedCode({
    id: reqId,
    path: actualPath,
    on: machine ?? null,
    text,
    line,
    column,
  });

  finishLoad(loadId);

  if (!extra.forceWindow && here && activeSpace && hasFilesPanelInLayout()) {
    setShared(m.OPEN_CODE_KEY, {
      id: reqId,
      time: Date.now(),
      layout: here,
      space: activeSpace,
      path: actualPath,
      on: machine ?? null,
      line,
      column,
    });
    signalCodeReady();
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
    return;
  }

  openOverlay({
    mod: MOD,
    kind: "window",
    key: CODE_KEY,
    width: 840,
    height: 680,
    props: {
      view: "code",
      preloadId: reqId,
      text: text.slice(0, 400_000),
      truncated: text.length > 400_000,
      name: m.baseName(actualPath),
      path: actualPath,
      machine: machine ?? null,
      line,
      column,
    },
  });
}

export async function loadMarkdownViewProps(machine, path, loadId = null) {
  const got = await fetchFile(machine, path, { needBytes: false });
  const fetchDoneAt = Date.now();
  throwIfCancelled(loadId);
  if (got.size > m.MARKDOWN_MAX) {
    return { tooLarge: true, local: got.local, cached: got.cached, fetchDoneAt };
  }
  const text = await readUtf8Fast(got.local, got.bytes);
  const { segments, docImages, totalImages } = await prepareMarkdownSegments(text, machine, path, loadId);
  throwIfCancelled(loadId);
  return {
    tooLarge: false,
    text,
    segments,
    docImages,
    totalImages,
    local: got.local,
    cached: got.cached,
    fetchDoneAt,
  };
}

// ---------------------------------------------------------------------------
// Unified Load-Before-Show file & web opener

export async function openFile(machine, path, extra = {}, current = () => true, sleep = null) {
  const loadId = extra.loadId ?? null;
  const cat = m.fileCategory(path, { codex: Boolean(extra.codex) });
  throwIfCancelled(loadId);

  if (cat === "download") {
    const got = await fetchFile(machine, path, { needBytes: false });
    if (!current()) return;
    throwIfCancelled(loadId);
    const saved = await saveToDownloads(got.local, m.baseName(path));
    finishLoad(loadId);
    notify({ title: "Saved to Downloads", body: saved, level: "success" });
    return;
  }

  if (cat === "markdown") {
    const t0 = Date.now();
    const clickAge = extra.clickedAt ? t0 - extra.clickedAt : -1;
    const loaded = await loadMarkdownViewProps(machine, path, loadId);
    if (!current()) return;
    throwIfCancelled(loadId);
    if (loaded.tooLarge) {
      finishLoad(loadId);
      if (!(await openInApp(loaded.local))) throw new Error(`macOS couldn't open ${m.baseName(path)}.`);
      return;
    }
    finishLoad(loadId);
    logPerf(`md ${machine ?? "local"}:${m.baseName(path)} handoff=${clickAge}ms fetch=${loaded.fetchDoneAt - t0}ms imgs=${Date.now() - loaded.fetchDoneAt}ms total=${Date.now() - (extra.clickedAt || t0)}ms hit=${loaded.cached}`);
    openOverlay({
      mod: MOD,
      kind: "window",
      key: MARKDOWN_KEY,
      width: 820,
      height: 700,
      props: {
        ...extra,
        openedAt: Date.now(),
        view: "markdown",
        text: loaded.text,
        segments: loaded.segments,
        docImages: loaded.docImages,
        totalImages: loaded.totalImages,
        local: loaded.local,
        name: m.baseName(path),
        machine: machine ?? null,
        path,
      },
    });
    return;
  }

  if (cat === "html") {
    const t0 = Date.now();
    const clickAge = extra.clickedAt ? t0 - extra.clickedAt : -1;
    const files = await prepareHtmlFiles(machine, path, loadId);
    const tPrep = Date.now();
    if (!current()) return;
    throwIfCancelled(loadId);

    // Primary path on macOS: dock live interactive WKWebView into the right sidebar (like Codex!)
    // when the layout has a right Files panel, or open as a floating always-on-top window otherwise.
    if (!extra.preferOverlay) {
      const label = machine ? `${m.baseName(path)} · ${machine}` : m.baseName(path);
      const liveTitle = files.title && files.title !== m.baseName(path) ? `${files.title} — ${label}` : label;
      const here = shared("layout");
      const activeSpaceObj = spaces().find((s) => s.active) ?? null;
      const activeSpace = activeSpaceObj?.id ?? extra.space ?? null;
      const activeTab = extra.tab ?? focused()?.tab ?? activeSpaceObj?.tabs?.find((t) => t.active)?.id ?? activeSpace;
      if (!extra.forceWindow && here && hasFilesPanelInLayout()) {
        const reqId = makeJobId();
        const root = layout();
        const panelNode = findNode(root, "panel");
        const curPx = Number(panelNode?.size?.px) || 0;
        const wasHidden = Boolean(panelNode?.hidden);
        setShared(m.OPEN_WEB_KEY, {
          id: reqId,
          time: Date.now(),
          layout: here,
          space: activeSpace,
          tab: activeTab,
          autoOpenedPanel: wasHidden,
          name: m.baseName(path),
          title: liveTitle,
          path,
          localHtml: files.localHtml,
          baseDir: files.baseDir,
          remoteMachine: machine ?? null,
          remoteRoot: files.remoteRoot ?? null,
        });
        signalCodeReady();
        run("layout.select", { stack: "panel-body", child: "files" });
        run("layout.show", { id: "panel" });
        if (curPx > 0 && curPx < 480) {
          run("layout.resize", { id: "panel", px: 520 });
        }
        finishLoad(loadId);
        const tOpen = Date.now();
        logPerf(`html-dock ${machine ?? "local"}:${m.baseName(path)} handoff=${clickAge}ms prep=${tPrep - t0}ms open=${tOpen - tPrep}ms total=${tOpen - (extra.clickedAt || t0)}ms hit=${files.text === null}`);
        return;
      }

      const openedLive = await openHtmlInteractiveWindow(files.localHtml, liveTitle, files.baseDir, {
        remoteMachine: machine ?? null,
        remoteRoot: files.remoteRoot ?? null,
        waitReady: true,
        loadId,
        sleep,
      }).catch(() => false);
      const tOpen = Date.now();
      if (!current()) return;
      throwIfCancelled(loadId);
      if (openedLive) {
        finishLoad(loadId);
        logPerf(`html ${machine ?? "local"}:${m.baseName(path)} handoff=${clickAge}ms prep=${tPrep - t0}ms open=${tOpen - tPrep}ms total=${tOpen - (extra.clickedAt || t0)}ms hit=${files.text === null}`);
        return;
      }
    }

    // Fallback: Herdr GPUI floating overlay with WebKit snapshot (rAF-pumped) + Reader + Source.
    const bundle = await prepareHtmlFallback(machine, path, files, loadId);
    if (!current()) return;
    throwIfCancelled(loadId);
    finishLoad(loadId);
    openOverlay({
      mod: MOD,
      kind: "window",
      key: HTML_KEY,
      width: 920,
      height: 720,
      props: {
        ...extra,
        view: "html",
        name: m.baseName(path),
        pageTitle: bundle.title,
        machine: machine ?? null,
        path,
        text: bundle.text,
        local: bundle.localHtml,
        downloadSource: bundle.downloadSource,
        baseDir: bundle.baseDir,
        remoteRoot: bundle.remoteRoot,
        snapshot: bundle.snapshot,
        snapLocal: bundle.snapLocal,
        snapW: bundle.snapW,
        snapH: bundle.snapH,
        snapshotNote: bundle.snapshotNote,
        readerSegments: bundle.readerSegments,
        readerImages: bundle.readerImages,
        initialMode: bundle.snapshot ? "preview" : "reader",
      },
    });
    return;
  }

  if (cat === "video") {
    const t0 = Date.now();
    const clickAge = extra.clickedAt ? t0 - extra.clickedAt : -1;
    let localVideo = path;
    let hit = true;
    if (!machine) {
      const probed = await probeFile(null, path, 10_000);
      if (probed.size > m.VIDEO_MAX) {
        throw new Error(`${m.baseName(path)} is ${Math.max(1, Math.round(probed.size / 1048576))} MB, above the video preview limit.`);
      }
    } else {
      const got = await fetchFile(machine, path, { maxBytes: m.VIDEO_MAX, needBytes: false, timeoutMs: 180_000 });
      localVideo = got.local;
      hit = got.cached;
    }
    const tFetch = Date.now();
    if (!current()) return;
    throwIfCancelled(loadId);

    const base = m.baseName(path);
    const liveTitle = machine ? `${base} · 远端 · ${machine}` : `${base} · 本地`;
    const here = shared("layout");
    const activeSpaceObj = spaces().find((s) => s.active) ?? null;
    const activeSpace = activeSpaceObj?.id ?? extra.space ?? null;
    const activeTab = extra.tab ?? focused()?.tab ?? activeSpaceObj?.tabs?.find((t) => t.active)?.id ?? activeSpace;
    if (!extra.forceWindow && here && hasFilesPanelInLayout()) {
      const reqId = makeJobId();
      const root = layout();
      const panelNode = findNode(root, "panel");
      const curPx = Number(panelNode?.size?.px) || 0;
      const wasHidden = Boolean(panelNode?.hidden);
      setShared(m.OPEN_WEB_KEY, {
        id: reqId,
        time: Date.now(),
        layout: here,
        space: activeSpace,
        tab: activeTab,
        autoOpenedPanel: wasHidden,
        isVideo: true,
        localVideo,
        name: base,
        title: liveTitle,
        path,
        localHtml: null,
        baseDir: null,
        remoteMachine: machine ?? null,
        remoteRoot: null,
      });
      signalCodeReady();
      run("layout.select", { stack: "panel-body", child: "files" });
      run("layout.show", { id: "panel" });
      if (curPx > 0 && curPx < 500) {
        run("layout.resize", { id: "panel", px: 540 });
      }
      finishLoad(loadId);
      const tOpen = Date.now();
      logPerf(`video-dock ${machine ?? "local"}:${base} handoff=${clickAge}ms fetch=${tFetch - t0}ms open=${tOpen - tFetch}ms total=${tOpen - (extra.clickedAt || t0)}ms hit=${hit}`);
      return;
    }

    const openedLive = await openHtmlInteractiveWindow(null, liveTitle, null, {
      videoPath: localVideo,
      waitReady: true,
      loadId,
      sleep,
    }).catch(() => false);
    if (!current()) return;
    throwIfCancelled(loadId);
    finishLoad(loadId);
    logPerf(`video ${machine ?? "local"}:${base} handoff=${clickAge}ms fetch=${tFetch - t0}ms total=${Date.now() - (extra.clickedAt || t0)}ms hit=${hit}`);
    if (!openedLive) {
      if (!(await openInApp(localVideo))) throw new Error(`macOS couldn't open ${base}.`);
    }
    return;
  }

  if (cat === "image") {
    const t0 = Date.now();
    const clickAge = extra.clickedAt ? t0 - extra.clickedAt : -1;
    const got = await fetchFile(machine, path, { needBytes: false });
    const tFetch = Date.now();
    if (!current()) return;
    throwIfCancelled(loadId);
    let size = imageDimCache.get(got.hash) ?? null;
    if (!size) {
      const bytes = got.bytes ?? (await fs.readFile(got.local));
      size = m.imageSize(bytes);
      if (size) imageDimCache.set(got.hash, size);
    }
    if (size && (size.w > 16384 || size.h > 16384 || size.w * size.h > 64e6)) {
      finishLoad(loadId);
      if (!(await openInApp(got.local))) throw new Error(`macOS couldn't open ${m.baseName(path)}.`);
      return;
    }
    const { width, height } = m.viewerSize(size, BAR);
    finishLoad(loadId);
    logPerf(`img ${machine ?? "local"}:${m.baseName(path)} handoff=${clickAge}ms fetch=${tFetch - t0}ms total=${Date.now() - (extra.clickedAt || t0)}ms hit=${got.cached}`);
    openOverlay({
      mod: MOD,
      kind: "window",
      key: VIEWER_KEY,
      width,
      height,
      props: {
        ...extra,
        view: "image",
        file: got.rel,
        local: got.local,
        name: m.baseName(path),
        machine: machine ?? null,
        path,
        w: size?.w ?? null,
        h: size?.h ?? null,
      },
    });
    return;
  }

  if (cat === "document") {
    const local = machine ? (await fetchFile(machine, path, { needBytes: false })).local : path;
    if (!current()) return;
    throwIfCancelled(loadId);
    finishLoad(loadId);
    const r = await exec("/usr/bin/open", [local]).catch((e) => ({ code: -1, stderr: message(e) }));
    if (r.code !== 0) throw new Error(`macOS couldn't open ${m.baseName(path)}.`);
    return;
  }

  // Default: "code" / text file
  await openCodeFile(machine, path, extra, loadId, current);
}

// Entry point for remote `herdr-open` terminal labels (enforces `m.opensHere` safety gate,
// routing `.txt`/`.csv`/`.json`/`.log`/`.pdf` to external app or safe viewers, never running scripts).
export async function openRemoteRequestFile(machine, path, extra = {}) {
  if (!m.opensHere(path)) {
    throw new Error(`herdr-preview only auto-opens images, videos, Markdown, HTML, PDFs and text files from remote commands, not ${m.baseName(path)}.`);
  }
  const loadId = beginLoad({
    name: m.baseName(path),
    stage: `Loading ${m.baseName(path)}…`,
    machine,
  });
  try {
    await openFile(machine, path, { ...extra, loadId });
  } finally {
    finishLoad(loadId);
  }
}

export async function openWeb(machine, url, cx, loadId = null, extra = {}) {
  try {
    const lb = m.loopbackTarget(url);
    if (!lb) {
      finishLoad(loadId);
      await cx.open_url(url);
      return;
    }

    // OAuth sign-in callbacks (redirect_uri=http://localhost:...) MUST open in the real system browser.
    if (lb.auth) {
      if (!machine) {
        finishLoad(loadId);
        await cx.open_url(url);
        return;
      }
      updateLoad(loadId, `Forwarding :${lb.port}…`);
      const target = await sshTarget(machine);
      throwIfCancelled(loadId);
      if (!target) {
        finishLoad(loadId);
        notify({
          title: "Couldn't forward the link",
          body: `${machine} has no ssh address in Herdr, so port ${lb.port} can't come to this Mac. Opened it anyway.`,
          level: "error",
        });
        await cx.open_url(url);
        return;
      }
      const r = await ensureForward({ machine, target, port: lb.port, host: lb.host, auth: true, allowRemap: false, managedByWebView: false }, (ms) => cx.sleep(ms));
      throwIfCancelled(loadId);
      finishLoad(loadId);
      if (r.error) {
        notify({ title: "Couldn't open the link", body: r.error, level: "error" });
        return;
      }
      await cx.open_url(url);
      notify({
        title: "Sign-in opened here",
        body: `Port ${lb.port} on ${machine} comes to this Mac for ${m.AUTH_SECONDS / 60} minutes, so the sign-in can finish there.`,
        level: "info",
        timeout: 6000,
      });
      return;
    }

    // Direct localhost web app (BOTH local and remote): open in right-sidebar docked WebView scoped to this tab
    // (or floating foreground window when invoked from inside a floating overlay).
    const here = shared("layout");
    const canDock = Boolean(!extra.forceWindow && here && hasFilesPanelInLayout());
    const activeSpaceObj = spaces().find((s) => s.active) ?? null;
    const activeSpace = activeSpaceObj?.id ?? extra.space ?? null;
    const activeTab = extra.tab ?? focused()?.tab ?? activeSpaceObj?.tabs?.find((t) => t.active)?.id ?? activeSpace;

    let effectiveUrl = url;
    let localPort = lb.port;
    const remotePort = lb.port;
    let remapped = false;

    if (machine) {
      updateLoad(loadId, `Forwarding :${lb.port}…`);
      const target = await sshTarget(machine);
      throwIfCancelled(loadId);
      if (!target) {
        finishLoad(loadId);
        notify({
          title: "Couldn't forward the link",
          body: `${machine} has no ssh address in Herdr, so port ${lb.port} can't come to this Mac. Opened it anyway.`,
          level: "error",
        });
        await cx.open_url(url);
        return;
      }
      const r = await ensureForward(
        { machine, target, port: lb.port, host: lb.host, auth: false, allowRemap: true, managedByWebView: canDock, tab: activeTab },
        (ms) => cx.sleep(ms),
      );
      throwIfCancelled(loadId);
      if (r.error) {
        finishLoad(loadId);
        notify({ title: "Couldn't open the link", body: r.error, level: "error" });
        return;
      }
      localPort = r.record.port;
      remapped = localPort !== remotePort;
      if (remapped) effectiveUrl = m.rewriteLoopbackUrl(url, localPort);
    }

    let displayHost = `localhost:${remotePort}`;
    try {
      const parsed = new URL(url);
      const pathPart = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
      displayHost = `${parsed.hostname}:${remotePort}${pathPart}`;
    } catch {}

    const originBadge = machine ? `远端 · ${machine}` : "本地";
    const liveTitle = remapped
      ? `${displayHost} (→ :${localPort}) · ${originBadge}`
      : `${displayHost} · ${originBadge}`;

    if (canDock) {
      const reqId = makeJobId();
      const root = layout();
      const panelNode = findNode(root, "panel");
      const curPx = Number(panelNode?.size?.px) || 0;
      const wasHidden = Boolean(panelNode?.hidden);
      setShared(m.OPEN_WEB_KEY, {
        id: reqId,
        time: Date.now(),
        layout: here,
        space: activeSpace,
        tab: activeTab,
        autoOpenedPanel: wasHidden,
        isLiveUrl: true,
        url: effectiveUrl,
        originalUrl: url,
        name: displayHost,
        title: liveTitle,
        path: effectiveUrl,
        localHtml: null,
        baseDir: null,
        remoteMachine: machine ?? null,
        remoteRoot: null,
        remotePort,
        localPort,
        remapped,
      });
      signalCodeReady();
      run("layout.select", { stack: "panel-body", child: "files" });
      run("layout.show", { id: "panel" });
      if (curPx > 0 && curPx < 520) {
        run("layout.resize", { id: "panel", px: 560 });
      }
      finishLoad(loadId);
      return;
    }

    // Fallback when layout has no Files panel: open as floating always-on-top WebKit window
    const openedLive = await openHtmlInteractiveWindow(null, liveTitle, null, {
      url: effectiveUrl,
      waitReady: true,
      loadId,
      sleep: cx?.sleep ? (ms) => cx.sleep(ms) : null,
    }).catch(() => false);
    finishLoad(loadId);
    if (!openedLive) await cx.open_url(effectiveUrl);
  } catch (e) {
    finishLoad(loadId);
    if (!e?.cancelled) throw e;
  }
}

export async function openTarget(t, cx) {
  const name = targetName(t);
  const loadId =
    t.loadId ||
    beginLoad({
      name,
      stage: m.initialStage(t),
      machine: t.machine ?? null,
    });

  try {
    throwIfCancelled(loadId);
    if (t.kind === "web") return await openWeb(t.machine, t.url, cx, loadId, { tab: t.tab ?? null, space: t.space ?? null });

    const extra = {
      ...(t.terminal ? { terminal: t.terminal, cwd: t.cwd ?? null } : {}),
      ...(t.space ? { space: t.space } : {}),
      ...(t.tab ? { tab: t.tab } : {}),
      ...(t.line ? { line: t.line } : {}),
      ...(t.column ? { column: t.column } : {}),
      ...(t.repairTerminal ? { repairTerminal: t.repairTerminal } : {}),
      ...(t.codex ? { codex: true } : {}),
      ...(t.forceWindow ? { forceWindow: true } : {}),
      ...(t.set ? { set: t.set } : {}),
      ...(t.at ? { clickedAt: t.at } : {}),
      loadId,
    };
    const sleep = cx?.sleep ? (ms) => cx.sleep(ms) : null;

    if (t.path) {
      try {
        const expanded = await expandHome(t.machine, t.path);
        throwIfCancelled(loadId);
        return await openFile(t.machine, expanded, extra, () => true, sleep);
      } catch (e) {
        if (e?.cancelled) return;
        if (e?.code !== "ENOENT" || !t.raw || !t.terminal) throw e;
        const resolved = await resolveInTerminal(t.terminal, t.cwd ?? null, t.raw, sleep);
        throwIfCancelled(loadId);
        if (!resolved) throw e;
        return await openFile(t.machine, resolved, extra, () => true, sleep);
      }
    }

    if (t.raw && t.terminal) {
      const resolved = await resolveInTerminal(t.terminal, t.cwd ?? null, t.raw, sleep);
      throwIfCancelled(loadId);
      if (resolved) return await openFile(t.machine, resolved, extra, () => true, sleep);
    }

    throw new Error(`${name} isn't a file${t.machine ? ` on ${t.machine}` : ""} any more.`);
  } catch (e) {
    finishLoad(loadId);
    if (e?.cancelled) return;
    throw e;
  } finally {
    finishLoad(loadId);
  }
}

export const targetName = (t) => (t?.kind === "web" ? "the link" : m.baseName(t?.path || t?.raw || "file"));

export async function consumeCliOpenRequest(f = null) {
  const reqPath = `${dataDir()}/open.json`;
  let rawText = null;
  try {
    rawText = await fs.readFile(reqPath, "utf8");
  } catch {
    return null;
  }
  await fs.unlink(reqPath).catch(() => {});
  let req;
  try {
    req = JSON.parse(rawText);
  } catch {
    req = rawText.trim();
  }
  const arg = typeof req === "string" ? req : (req?.raw ?? req?.url ?? req?.path ?? "");
  if (!arg || typeof arg !== "string") return null;
  const explicitLocal = typeof req === "object" && req !== null && Object.prototype.hasOwnProperty.call(req, "machine");
  const machine = explicitLocal ? (req.machine || null) : (f?.terminal ? m.splitAddress(f.terminal).machine : null);
  const target = m.linkClick({
    link: /^(https?|file|sandbox):/i.test(arg) ? { kind: "url", raw: arg, url: arg } : { kind: "file", raw: arg, path: null },
    source: {
      terminal: explicitLocal && !machine ? null : (req?.terminal ?? f?.terminal ?? null),
      machine,
      cwd: req?.cwd ?? f?.cwd ?? null,
      space: req?.space ?? f?.space ?? null,
      tab: req?.tab ?? f?.tab ?? null,
    },
  });
  if (target && typeof req === "object" && req?.forceWindow) target.forceWindow = true;
  return target;
}

// ---------------------------------------------------------------------------
// Codex links

export async function codexLinks(address, cwd, term) {
  const { machine, id } = m.splitAddress(address);
  if (!/^t[a-z0-9]+$/i.test(id)) throw new Error("No terminal available.");
  let foreground = term?.foreground;
  if (!foreground?.cwd) {
    try {
      const current = await hc(["get", address, "--json"]);
      if (current.code === 0) foreground = JSON.parse(current.stdout).foreground ?? foreground;
    } catch {
      // fall back to pane cwd
    }
  }
  cwd = foreground?.cwd ?? cwd;
  if (!cwd?.startsWith("/") || m.hasControl(cwd)) throw new Error("No terminal folder available.");
  const argv = foreground?.argv ?? term?.argv;
  const resume = Array.isArray(argv) && argv.includes("resume") && argv.find((s) => /^[\da-f-]{36}$/i.test(s));
  const r = await exec("/usr/bin/env", ["python3", "-I", "-c", CODEX_LINKS, id, cwd, resume || ""], { on: machine, timeout: 8000 }).catch(() => null);
  if (r?.code !== 0) throw new Error(`Couldn't read Codex links on ${machine ?? "this Mac"}. Check Python 3, hc and Codex history.`);
  const links = JSON.parse(r.stdout);
  if (links === null) throw new Error("Several replies match. Scroll to show more of the reply.");
  const out = [];
  for (const [label, raw, directory = false] of links) {
    const path = m.codexPath(raw, cwd, directory === true);
    if (path && typeof label === "string" && label && !m.hasControl(label)) {
      out.push({ label, path, directory: directory === true });
    }
  }
  if (links.length && !out.length) throw new Error("Found Codex links, but none of these paths could be resolved.");
  return out;
}

// ---------------------------------------------------------------------------
// localStorage click queue (shared between link.js and watcher view)

const store = () => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};
const waiting = (st) => m.parseClicks(st.getItem(m.CLICKS));
const keep = (st, list) => (list.length ? st.setItem(m.CLICKS, JSON.stringify(list)) : st.removeItem(m.CLICKS));
let clicks = 0;

export function queueClick(target, { wake = true } = {}) {
  const st = store();
  if (!st) return null;
  const now = Date.now();
  const id = `${now.toString(36)}-${(clicks++).toString(36)}-${Math.floor(Math.random() * 0x1000000).toString(36)}`;
  try {
    keep(st, [...waiting(st).filter((j) => now - j.at < 60_000), { ...target, id, at: now }]);
    if (wake) setShared(m.WAKE_KEY, now);
    return waiting(st).some((j) => j.id === id) ? id : null;
  } catch {
    return null;
  }
}

export function clickWaiting(id) {
  const st = store();
  return Boolean(st) && waiting(st).some((j) => j.id === id);
}

export function dropClick(id) {
  const st = store();
  if (!st) return true;
  const list = waiting(st);
  if (!list.some((j) => j.id === id)) return false;
  keep(st, list.filter((j) => j.id !== id));
  return true;
}

const SHARED_JOBS_KEY = "herdr-preview.jobs";
const WATCHER_BEAT_KEY = "herdr-preview.watcher-beat";

export function touchWatcherBeat(now = Date.now()) {
  const prev = Number(shared(WATCHER_BEAT_KEY)) || 0;
  if (now - prev >= 1200) setShared(WATCHER_BEAT_KEY, now);
}

export function isWatcherAlive(now = Date.now()) {
  const beat = Number(shared(WATCHER_BEAT_KEY)) || 0;
  return now - beat < 4000;
}

export function enqueueWatcherJob(job, { wake = true } = {}) {
  const now = Date.now();
  const id = job.id || makeJobId();
  const raw = shared(SHARED_JOBS_KEY);
  const list = Array.isArray(raw) ? raw.filter((j) => j && now - (j.at ?? 0) < 60_000) : [];
  list.push({ ...job, id, at: job.at || now });
  setShared(SHARED_JOBS_KEY, list);
  if (wake) setShared(m.WAKE_KEY, now);
  return id;
}

export function sharedJobWaiting(id) {
  if (!id) return false;
  const raw = shared(SHARED_JOBS_KEY);
  return Array.isArray(raw) && raw.some((j) => j?.id === id);
}

export function dropSharedJob(id) {
  if (!id) return false;
  const raw = shared(SHARED_JOBS_KEY);
  if (!Array.isArray(raw) || !raw.some((j) => j?.id === id)) return false;
  const next = raw.filter((j) => j?.id !== id);
  setShared(SHARED_JOBS_KEY, next.length ? next : null);
  return true;
}

export function hasQueuedWatcherJobs() {
  const raw = shared(SHARED_JOBS_KEY);
  return Array.isArray(raw) && raw.length > 0;
}

function dropClickByLoadId(loadId) {
  if (!loadId) return;
  const rawShared = shared(SHARED_JOBS_KEY);
  if (Array.isArray(rawShared) && rawShared.some((j) => j?.loadId === loadId)) {
    const next = rawShared.filter((j) => j?.loadId !== loadId);
    setShared(SHARED_JOBS_KEY, next.length ? next : null);
  }
  const st = store();
  if (!st) return;
  try {
    const list = waiting(st);
    const filtered = list.filter((j) => j.loadId !== loadId);
    if (filtered.length !== list.length) keep(st, filtered);
  } catch {
    // ignore storage race
  }
}

export function takeClicks() {
  const out = [];
  const rawShared = shared(SHARED_JOBS_KEY);
  if (Array.isArray(rawShared) && rawShared.length) {
    setShared(SHARED_JOBS_KEY, null);
    out.push(...rawShared);
  }
  const st = store();
  if (st) {
    try {
      if (st.length > 0) {
        const raw = st.getItem(m.CLICKS);
        if (raw) {
          const list = m.parseClicks(raw);
          st.removeItem(m.CLICKS);
          out.push(...list);
        }
      }
    } catch {
      // ignore storage error
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Viewer buttons: clipboard copy, save to Downloads, open in external app

const COPY_IMAGE = `ObjC.import("AppKit");
function run(argv) {
  const img = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  if (!img || img.isNil()) return "no";
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  return pb.writeObjects($([img])) ? "ok" : "no";
}`;

export async function copyImage(local) {
  const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", COPY_IMAGE, local], { timeout: 10_000 }).catch(() => null);
  return r?.code === 0 && r.stdout.trim() === "ok";
}

export async function saveToDownloads(local, name) {
  const dir = `${home()}/Downloads`;
  const taken = async (n) => (await exec("/bin/test", ["-e", `${dir}/${n}`]).catch(() => ({ code: 0 }))).code === 0;
  const free = await m.freeName(name.replace(/[/\u0000-\u001f]/g, "_"), taken);
  if (!free) throw new Error("No free name in Downloads.");
  const r = await exec("/bin/cp", ["-n", "--", local, `${dir}/${free}`]).catch((e) => ({ code: -1, stderr: message(e) }));
  if (r.code !== 0) throw new Error("Couldn't save it to Downloads.");
  return free;
}

export async function saveTextToDownloads(text, name) {
  await fs.mkdir(cacheDir(), { recursive: true });
  const tmp = `${cacheDir()}/${m.cacheName(null, name || "file.txt", Date.now())}`;
  await fs.writeFile(tmp, text ?? "");
  try {
    return await saveToDownloads(tmp, name || "file.txt");
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

export async function openInApp(local) {
  if (!local) return false;
  const r = await exec("/usr/bin/open", [local]).catch(() => null);
  return r?.code === 0;
}

export async function openRemoteOrLocalInApp(machine, path) {
  const local = machine
    ? (await fetchFile(machine, path, { needBytes: false, maxBytes: m.isVideo(path) ? m.VIDEO_MAX : m.MAX_FILE })).local
    : path;
  return openInApp(local);
}

export async function revealInFolder(local, { machine = null, remotePath = null } = {}) {
  let target = null;
  if (!machine && remotePath) {
    target = await expandHome(null, remotePath);
  } else if (local && (await fs.exists(local).catch(() => false))) {
    target = local;
  } else if (machine && remotePath) {
    const expanded = await expandHome(machine, remotePath);
    const got = await fetchFile(machine, expanded, { needBytes: false });
    target = got.local;
  } else if (local) {
    target = local;
  }
  if (!target) return false;
  const r = await exec("/usr/bin/open", ["-R", target], { timeout: 5000 }).catch(() => null);
  if (r?.code === 0) return true;
  const folder = dirOf(target);
  if (!folder) return false;
  const r2 = await exec("/usr/bin/open", [folder], { timeout: 5000 }).catch(() => null);
  return r2?.code === 0;
}

// ---------------------------------------------------------------------------
// Terminal screen / scrollback file discovery & gallery thumbnails

const EXISTING = 'cwd=$1; shift; for f do case $f in "~/"*) f=$HOME/${f#"~/"} ;; /*) ;; *) f=$cwd/$f ;; esac; [ -f "$f" ] && printf "%s\\n" "$f"; done; exit 0';
const EXISTING_BATCH = 200;
const READ_SCREEN_MS = 4_000;
const READ_HISTORY_MS = 8_000;

async function raceTimeout(promise, ms, sleep) {
  if (!sleep) return promise;
  let done = false;
  const p = promise.finally(() => {
    done = true;
  });
  const deadline = (async () => {
    const until = Date.now() + ms;
    while (!done) {
      const left = until - Date.now();
      if (left <= 0) return null;
      const t0 = Date.now();
      try {
        await sleep(left);
      } catch {
        return null;
      }
      if (Date.now() - t0 < 5 && left > 50) return p;
    }
    return p;
  })();
  return Promise.race([p, deadline]);
}

async function readAttachedRows(address, lines, sleep, scan) {
  if (typeof terminalRows !== "function") return null;
  try {
    const head = terminalRows(address, 0, 1);
    if (!head || !Number.isFinite(head.total) || head.total <= 0) return null;
    const total = head.total;
    const pane = panes().find((p) => p.terminal === address);
    const screenLen = pane?.scroll?.len > 0 ? pane.scroll.len : 120;
    let start;
    let end;
    if (lines > 0) {
      const want = Math.min(total, lines);
      start = Math.max(0, total - want);
      end = total;
    } else if (pane?.scroll?.len > 0 && Number.isFinite(pane.scroll.offset) && pane.scroll.from_bottom > 0) {
      start = Math.max(0, pane.scroll.offset - 30);
      end = Math.min(total, pane.scroll.offset + pane.scroll.len);
    } else {
      const want = Math.min(total, screenLen);
      start = Math.max(0, total - want);
      end = total;
    }
    const chunks = [];
    let cursor = end;
    while (cursor > start) {
      if (scan?.cancelled?.()) return null;
      const from = Math.max(start, cursor - 128);
      const chunk = terminalRows(address, from, cursor - from);
      if (!chunk?.rows?.length) break;
      chunks.push(m.joinTerminalRows(chunk.rows));
      if (chunk.rows.length < cursor - from) break;
      cursor = from;
      if (sleep && cursor > start && chunks.length % 4 === 0) await sleep(1);
    }
    if (!chunks.length) return null;
    return { text: chunks.reverse().join(""), total, screenLen, incomplete: cursor > start };
  } catch {
    return null;
  }
}

async function readHc(address, lines, sleep) {
  const p = hc(["read", address, "--lines", String(lines)]).catch(() => null);
  const r = await raceTimeout(p, lines > 0 ? READ_HISTORY_MS : READ_SCREEN_MS, sleep);
  return r && r.code === 0 ? r.stdout : null;
}

async function readTerminal(address, lines = 0, sleep = null, scan = null) {
  const attached = await readAttachedRows(address, lines, sleep, scan);
  if (scan?.cancelled?.()) return null;
  if (attached && !attached.incomplete && !(lines > 0 && attached.total <= attached.screenLen)) return attached.text;
  const older = await readHc(address, lines, sleep);
  if (older === null) scan?.problem?.(lines ? "History unavailable" : "Screen unavailable");
  if (!attached) return older;
  return older ? `${older}\n${attached.text}` : attached.text;
}

async function existingFiles(machine, cwd, candidates, max, sleep = null, scan = null) {
  const clean = candidates.filter((p) => typeof p === "string" && p.length > 0 && p.length <= 4096 && !m.hasControl(p));
  const out = [];
  const seen = new Set();
  const deadline = Date.now() + 10_000;
  for (let i = 0; i < clean.length && out.length < max; ) {
    if (scan?.cancelled?.()) break;
    const batch = [];
    let length = 0;
    while (i < clean.length && batch.length < EXISTING_BATCH && length < 32_000) {
      length += clean[i].length + 1;
      batch.push(clean[i++]);
    }
    const timeout = deadline - Date.now();
    const e =
      timeout <= 0
        ? null
        : await raceTimeout(
            exec("/bin/sh", ["-c", EXISTING, "sh", cwd || "/", ...batch], machine ? { on: machine, timeout } : { timeout }).catch(() => null),
            timeout,
            sleep,
          );
    if (!e || e.code !== 0) {
      scan?.problem?.("File check incomplete");
      break;
    }
    for (const line of e.stdout.split("\n")) {
      if (!line.startsWith("/")) continue;
      const p = m.normalize(line);
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
      if (out.length >= max) break;
    }
    if (i < clean.length && out.length && out.length < max) scan?.progress?.(out);
  }
  return out;
}

export async function resolveInTerminal(address, cwd, raw, sleep = null) {
  if (!address) return null;
  const { machine } = m.splitAddress(address);
  for (const lines of [0, 500]) {
    const text = await readTerminal(address, lines, sleep);
    if (!text) continue;
    const candidates = m.contextualCandidates(text, raw);
    if (!candidates.length) continue;
    const found = await existingFiles(machine, cwd, candidates, 1, sleep);
    if (found.length) return found[0];
  }
  return null;
}

export async function terminalFiles(address, cwd, max = 5, lines = 0, sleep = null, scan = null) {
  if (!address) return [];
  const { machine } = m.splitAddress(address);
  const text = await readTerminal(address, lines, sleep, scan);
  if (!text || scan?.cancelled?.()) return [];
  const budget = lines > 0 && max === m.GALLERY_MAX ? m.HISTORY_LINES : Math.max(64, max * 6);
  const found = m.filePaths(text, budget + 1);
  if (!found.length) return [];
  const truncated = found.length > budget;
  if (truncated) found.pop();
  const files = await existingFiles(machine, cwd, found, max, sleep, scan);
  if (truncated && files.length < max) scan?.problem?.("Candidate limit reached · some older files may be missing");
  return files;
}

export function openGallery(address, cwd, directory) {
  openOverlay({
    mod: MOD,
    kind: "window",
    key: GALLERY_KEY,
    width: 884,
    height: 620,
    props: { view: "gallery", terminal: address, cwd: cwd ?? null, ...(directory ? { directory } : {}) },
  });
}

export async function directoryFiles(address, directory, scan) {
  const { machine } = m.splitAddress(address);
  const args = [
    "python3",
    "-I",
    "-c",
    CODEX_FOLDER,
    directory,
    String(m.GALLERY_MAX),
    ...m.IMAGE_EXTS,
    ...m.VIDEO_EXTS,
    ...m.MARKDOWN_EXTS,
    ...m.HTML_EXTS,
  ];
  const r = await exec("/usr/bin/env", args, { on: machine, timeout: 8000 });
  if (r.code !== 0) throw new Error("Folder unavailable");
  const names = JSON.parse(r.stdout);
  if (names.length > m.GALLERY_MAX) scan.problem("Folder has more files than the gallery can display");
  return names
    .slice(0, m.GALLERY_MAX)
    .filter((name) => typeof name === "string" && !name.startsWith(".") && !name.includes("/") && !m.hasControl(name) && m.isViewable(name))
    .map((name) => `${directory}/${name}`);
}

export async function thumbnail(machine, path) {
  if (m.isVideo(path)) return { rel: null, size: null };
  const base = m.baseName(path);
  await fs.mkdir(byHashDir(), { recursive: true });

  // Probe content hash first — if thumbnail already exists in by-hash/, zero download and zero sips!
  const probe = await probeFile(machine, path, 15_000);
  const isSvg = /\.svg$/i.test(path);

  if (m.isHtml(path)) {
    const thumbName = m.hashCacheName(probe.hash, path, ".thumb.png");
    const thumbLocal = `${byHashDir()}/${thumbName}`;
    const thumbRel = `data/${MOD}/cache/by-hash/${thumbName}`;
    if (await fs.exists(thumbLocal).catch(() => false)) {
      const bytes = await fs.readFile(thumbLocal).catch(() => null);
      if (bytes?.length) {
        touchLater(thumbLocal);
        return { rel: thumbRel, size: m.imageSize(bytes) };
      }
    }
    const full = machine ? await fetchFile(machine, path, { maxBytes: m.HTML_MAX, probe, needBytes: false }) : null;
    const snapTmp = `${cacheDir()}/${m.cacheName(machine, path, Date.now())}.rawsnap.png`;
    try {
      const bin = await ensureHtmlRenderBin();
      const localHtml = full ? full.local : path;
      const baseDir = full ? byHashDir() : dirOf(path);
      const sr = await runHtmlSnapshot(bin, ["--snapshot", localHtml, snapTmp, "--width", "960", "--max-height", "1200", "--base-dir", baseDir], 6000);
      if (sr?.code !== 0) return { rel: null, size: null };
      const tr = await exec("/usr/bin/sips", ["-Z", String(m.THUMB_PX), "-s", "format", "png", snapTmp, "--out", thumbLocal], { timeout: 15_000 }).catch(() => null);
      if (tr?.code !== 0) return { rel: null, size: null };
      return { rel: thumbRel, size: m.imageSize(await fs.readFile(thumbLocal)) };
    } finally {
      await fs.unlink(snapTmp).catch(() => {});
    }
  }

  if (isSvg) {
    const full = await fetchFile(machine, path, { probe });
    return { rel: full.rel, size: m.imageSize(full.bytes) };
  }

  const thumbName = m.hashCacheName(probe.hash, path, ".thumb.png");
  const thumbLocal = `${byHashDir()}/${thumbName}`;
  const thumbRel = `data/${MOD}/cache/by-hash/${thumbName}`;
  if (await fs.exists(thumbLocal).catch(() => false)) {
    const bytes = await fs.readFile(thumbLocal).catch(() => null);
    if (bytes?.length) {
      touchLater(thumbLocal);
      return { rel: thumbRel, size: m.imageSize(bytes) };
    }
  }

  // Keep full image cached in by-hash/ so clicking the gallery tile opens instantly without re-downloading!
  const full = machine ? await fetchFile(machine, path, { probe, needBytes: false }) : null;
  const r = await exec(
    "/usr/bin/sips",
    ["-Z", String(m.THUMB_PX), "-s", "format", "png", full?.local ?? path, "--out", thumbLocal],
    { timeout: 30_000 },
  ).catch((e) => ({ code: -1, stderr: message(e) }));
  if (r.code !== 0) throw new Error(`Couldn't make a preview of ${base}.`);
  if (full) await quarantine(thumbLocal);
  return { rel: thumbRel, size: m.imageSize(await fs.readFile(thumbLocal)) };
}
