// Combined and extended from jeffarese/herdr-remote-open (MIT), hpeng526/herdr-file-jump (Apache-2.0),
// and herdrdev/herdr-app mods/files (Apache-2.0). See NOTICE.
//
// Unified Herdr Preview mod (`herdr-preview`), multiplexed by `props()`:
//   (none)              floating bottom-center watcher: zero-latency Loading Pill + SSH Forwards Chip,
//                       remote `herdr-open` label watcher, and immediate Cmd+Click queue runner
//   { view: "files" }   Files sidebar browser + Load-Before-Show code editor
//   { tab: "pane" }     Terminal right-click menu (recent viewable files + Codex links + All files + pane items)
//   { view: "codex" }   Codex visible file links dialog
//   { view: "image" }   Floating image viewer (1:1/Fit, ←/→ & mouse side buttons, copy, save, external app)
//   { view: "markdown" } Floating Markdown viewer (segmented Markdown + native images + Preview/Source)
//   { view: "html" }    Floating HTML viewer (WebKit Preview | Reader | Source + Interactive WKWebView + Browser)
//   { view: "code" }    Floating read-only code viewer (when layout has no Files panel or popped out)
//   { view: "gallery" } Gallery of images, Markdown, and HTML files printed in the terminal
//   { view: "forwards" } (or `mod.open`) Active SSH port forwards list

import { View, div } from "gpui-kit";
import {
  props,
  run,
  closeOverlay,
  openOverlay,
  terminals,
  panes,
  keys,
  notify,
  checking,
  nextCommand,
  focused,
  placement,
  shared,
  settings,
  window as appWindow,
} from "herdr";
import * as m from "./model.js";
import * as host from "./host.js";
import * as views from "./views.js";
import { FilesController, createEditorState } from "./files.js";
import { resolveMarkdownTarget } from "./markdown.js";

const S = {
  owner: null,
  beat: 0,
  inbox: [],
  seen: new Map(),
  keys: new Map(),
  me: null,
  lastUse: 0,
  wasActive: false,
  shown: null,
};
export const _state = S;

const WATCH_MS = 120;
const OWNER_MS = 2000;
const OVERLAY_CONTEXT = "HerdrPreviewOverlay";
const CLOSE_ACTION = "herdr_preview::close";
let overlayKeysBound = false;

function isMacPlatform() {
  const plat = appWindow()?.platform;
  return plat !== "linux" && plat !== "windows";
}

function closeShortcutHint() {
  return isMacPlatform() ? "Esc / ⌘W" : "Esc / Ctrl+W";
}

function isCloseKeyEvent(e) {
  if (!e) return false;
  if (e.key === "escape" || e.keystroke === "escape") return true;
  if (isMacPlatform()) {
    return e.keystroke === "cmd-w" || (Boolean(e.modifiers?.platform) && String(e.key ?? "").toLowerCase() === "w");
  }
  return (
    e.keystroke === "ctrl-w" ||
    e.keystroke === "cmd-w" ||
    ((Boolean(e.modifiers?.control) || Boolean(e.modifiers?.platform)) && String(e.key ?? "").toLowerCase() === "w")
  );
}

function ensureOverlayKeyBindings(cx) {
  if (overlayKeysBound || checking() || typeof cx?.bind_keys !== "function") return;
  overlayKeysBound = true;
  const bindings = isMacPlatform()
    ? [
        { keystroke: "escape", action: CLOSE_ACTION, context: OVERLAY_CONTEXT },
        { keystroke: "cmd-w", action: CLOSE_ACTION, context: OVERLAY_CONTEXT },
      ]
    : [
        { keystroke: "escape", action: CLOSE_ACTION, context: OVERLAY_CONTEXT },
        { keystroke: "ctrl-w", action: CLOSE_ACTION, context: OVERLAY_CONTEXT },
        { keystroke: "cmd-w", action: CLOSE_ACTION, context: OVERLAY_CONTEXT },
      ];
  try {
    cx.bind_keys(bindings);
  } catch {
    overlayKeysBound = false;
  }
}

class TransferTimeout extends Error {}
async function withDeadline(cx, ms, work) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = cx.timer.after(ms, () => reject(new TransferTimeout("Transfer timed out")));
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    timer.cancel();
  }
}

const roleOf = (p) => {
  if (p?.view === "files") return "files";
  if (p?.view === "image") return "viewer";
  if (p?.view === "markdown") return "markdown";
  if (p?.view === "html") return "html";
  if (p?.view === "code") return "code";
  if (p?.view === "gallery") return "gallery";
  if (p?.view === "codex") return "codex";
  if (p?.view === "forwards") return "forwards";
  if (p?.tab === "pane") return "menu";
  if (p?.tab) return "other-menu";
  return p?.overlay ? "forwards" : "watcher";
};

function shortcut(name, args) {
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

const fail = (title, e) => notify({ title, body: host.message(e), level: "error" });
const cwdOf = (term) => term?.foreground?.cwd ?? term?.cwd ?? null;

function showCodex(address, cwd) {
  openOverlay({
    mod: host.MOD,
    kind: "dialog",
    width: 500,
    height: 370,
    props: { view: "codex", target: { terminal: address }, cwd },
  });
}

export default class HerdrPreview extends View {
  dismissOverlay() {
    const id = this.overlayId ?? props()?.overlay;
    if (id) closeOverlay(id);
  }

  init(_props, cx) {
    const initialProps = props() ?? _props ?? {};
    this.overlayId = initialProps.overlay ?? null;
    this.role = roleOf(initialProps);
    if (this.role === "files") {
      this.files = new FilesController();
      this.files.init(cx);
      return;
    }
    if (this.role === "watcher") return this.initWatcher(cx);

    this.handle = cx.focus_handle();
    this.handle.focus();
    ensureOverlayKeyBindings(cx);
    if (!checking()) {
      // Re-assert keyboard focus after mount so popped-up overlays immediately accept Esc and Cmd+W / Ctrl+W.
      cx.spawn(async (cx) => {
        await cx.sleep(16);
        this.handle?.focus();
      });
    }

    if (this.role === "viewer" || this.role === "markdown" || this.role === "html" || this.role === "code") {
      const p = props() ?? {};
      this.closed = false;
      this.fit = true;
      this.zoom = null;
      this.lastFile = p.file ?? null;
      this.wrap = false;
      this.body = null;
      this.note = null;
      this.sourceEditor = null;
      this.codeEditor = null;
      this.mdOverride = null;
      this.reloadingMd = false;
      this.mdWatchToken = 0;
      this.lastMdOpenedAt = p.openedAt ?? null;

      if (this.role === "viewer") {
        S.shown = { machine: p.machine ?? null, path: p.path ?? null };
      } else if (this.role === "markdown") {
        this.mode = "preview";
        if (!checking()) this.scheduleMdMissingImageWatch(cx);
      } else if (this.role === "html") {
        this.mode = p.initialMode ?? (p.snapshot ? "preview" : "reader");
      } else if (this.role === "code") {
        const pre = host.getPreloadedCode(p.preloadId);
        const text = pre?.text ?? p.text ?? "";
        this.rawCodeText = text;
        this.codeEditor = createEditorState(p.path || p.name || "txt", text, p.line, p.column, { wrap: false });
      }

      if (!checking()) {
        cx.spawn(async (cx) => {
          for (;;) {
            const c = await nextCommand();
            if (c === "close") this.dismissOverlay();
            else if (c === "fit" && (this.role === "viewer" || this.role === "html")) {
              this.fit = !this.fit;
              cx.notify();
            }
          }
        });
      }
    } else if (this.role === "codex") {
      this.at = 0;
      this.links = [];
      this.note = "Finding visible Codex links…";
      const { address, cwd, term } = this.menuTarget();
      this.heading = `Codex links · ${m.splitAddress(address).machine ?? "this Mac"}`;
      if (checking()) return;
      cx.spawn(async () => {
        for (;;) if ((await nextCommand()) === "close-codex") this.dismissOverlay();
      });
      cx.spawn(async (cx) => {
        try {
          this.links = await host.codexLinks(address, cwd, term);
          this.note = this.links.length ? null : "No file links found. Scroll to the Codex reply and try again.";
        } catch (e) {
          this.note = host.message(e);
        }
        cx.notify();
      });
    } else if (this.role === "menu") {
      this.at = 0;
      this.filesList = [];
      this.count = 0;
      this.busy = null;
      const { address, cwd } = this.menuTarget();
      if (address && !checking()) {
        cx.spawn(async (cx) => {
          const found = await host.terminalFiles(address, cwd, m.GALLERY_MAX, 0, (ms) => cx.sleep(ms)).catch(() => []);
          this.filesList = found.slice(0, m.MENU_FILES);
          this.count = found.length;
          cx.notify();
        });
      }
    } else if (this.role === "gallery") {
      this.initGallery(cx);
    } else if (this.role === "other-menu") {
      this.dismissOverlay();
    } else if (this.role === "forwards") {
      if (!checking()) {
        cx.spawn(async (cx) => {
          const cliTarget = await host.consumeCliOpenRequest(focused());
          if (cliTarget) {
            const name = host.targetName(cliTarget);
            const id = host.makeJobId();
            const job = { ...cliTarget, loadId: id, at: Date.now() };
            host.beginLoad({
              id,
              name,
              stage: m.initialStage(cliTarget),
              machine: cliTarget.machine ?? null,
            });
            if (Date.now() - S.beat < OWNER_MS || host.isWatcherAlive()) {
              host.enqueueWatcherJob(job);
              this.dismissOverlay();
              return;
            }
            await host.openTarget(job, cx).catch((e) => fail(`Couldn't open ${name}`, e));
            this.dismissOverlay();
            return;
          }
          await host.checkForwards();
          cx.notify();
        });
      }
      cx.timer.every(10_000, (cx) => cx.notify());
    }
  }

  close() {
    this.closed = true;
    this.mdWatchToken = (this.mdWatchToken ?? 0) + 1;
    if (this.role === "files") this.files?.close();
    if (this.role === "gallery") this.gen++;
    this.sourceEditor?.release();
    this.sourceEditor = null;
    this.codeEditor?.release();
    this.codeEditor = null;
  }

  // -------------------------------------------------------------------------
  // Floating Watcher (Loading Pill + SSH Port Forwards + remote-open.* labels + instant queue drain)

  initWatcher(cx) {
    this.token = Symbol("watcher");
    this.armed = false;
    this.shown = -1;
    this.minute = 0;
    this.swept = 0;
    this.checked = Date.now();
    this.lastWake = 0;
    this.drainPending = false;
    if (checking()) return;

    cx.spawn(async (cx) => {
      const me = await host.myName();
      S.me ??= me;
      this.scan(cx, false);
      this.armed = true;
      this.claimWatch();
      this.drainClicks(cx);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      await host.loadForwards();
      cx.notify();
    });
    host.sweepCache().catch(() => {});
    cx.timer.every(WATCH_MS, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (S.owner === this.token) this.command(c, cx);
      }
    });
  }

  claimWatch() {
    const now = Date.now();
    if (!this.armed) return false;
    if (S.owner !== this.token && now - S.beat < OWNER_MS) return false;
    S.owner = this.token;
    S.beat = now;
    host.touchWatcherBeat(now);
    return true;
  }

  drainClicks(cx) {
    if (!this.claimWatch()) return;
    const now = Date.now();
    S.inbox.push(...host.takeClicks());
    while (S.inbox.length) {
      const job = S.inbox.shift();
      if (job.loadId && host.isCancelled(job.loadId)) {
        host.finishLoad(job.loadId);
        continue;
      }
      if (now - job.at < 20_000) {
        cx.spawn((cx) =>
          host.openTarget(job, cx).catch((e) => {
            host.finishLoad(job.loadId);
            if (!job.loadId || !host.isCancelled(job.loadId)) {
              fail(`Couldn't open ${host.targetName(job)}`, e);
            }
          }),
        );
      } else if (job.loadId) {
        host.finishLoad(job.loadId);
      }
    }
  }

  command(c, cx) {
    const [name, arg] = String(c).split(/:(.+)/);
    if (name === "open") {
      if (!cx) return;
      const f = focused();
      cx.spawn(async (cx) => {
        let target = null;
        if (arg) {
          const machine = f?.terminal ? m.splitAddress(f.terminal).machine : null;
          target = m.linkClick({
            link: /^(https?|file|sandbox):/i.test(arg) ? { kind: "url", raw: arg, url: arg } : { kind: "file", raw: arg, path: null },
            source: {
              terminal: f?.terminal ?? null,
              machine,
              cwd: f?.cwd ?? null,
              space: f?.space ?? null,
            },
          });
        } else {
          target = await host.consumeCliOpenRequest(f);
        }
        if (target) {
          await host.openTarget(target, cx).catch((e) => fail(`Couldn't open ${host.targetName(target)}`, e));
        }
      });
      return;
    }
    const address = arg;
    if (name !== "gallery" && name !== "codex") return;
    const f = focused();
    const target = address || f?.shown || f?.terminal;
    const term = target && terminals().find((t) => t.address === target);
    const pane = target && panes().find((p) => p.terminal === target);
    if (!target || (address && !term && !pane)) {
      notify({
        title: name === "codex" ? "No terminal for Codex links" : "No terminal for the gallery",
        body: address ? `There's no terminal ${address}.` : "Focus a terminal first.",
        level: "error",
        timeout: 4000,
      });
      return;
    }
    const cwd = cwdOf(term) ?? pane?.cwd ?? (!address ? f?.cwd : null);
    if (name === "codex") showCodex(target, cwd);
    else host.openGallery(target, cwd);
  }

  tick(cx) {
    this.redraw(cx);
    if (!this.claimWatch()) return;
    const now = Date.now();
    const active = appWindow()?.active === true;
    if (S.wasActive && !active) S.lastUse = now;
    S.wasActive = active;
    this.scan(cx, true);
    this.drainClicks(cx);
    if (now - this.swept > 5000) {
      this.swept = now;
      this.sweepLabels(cx);
    }
    if (now - this.checked > m.CHECK_MS) {
      this.checked = now;
      cx.spawn(() => host.checkForwards().catch(() => {}));
    }
  }

  redraw(cx) {
    const now = Date.now();
    const minute = Math.floor(now / 30_000);
    const rawLoads = shared(m.LOADING_KEY);
    const hasExpiredLoad = Array.isArray(rawLoads) && rawLoads.length !== m.activeLoads(rawLoads, now).length;
    if (
      hasExpiredLoad ||
      host.expire() ||
      host.forwardsVersion() !== this.shown ||
      (minute !== this.minute && host.forwards().some((r) => r.until))
    ) {
      this.shown = host.forwardsVersion();
      this.minute = minute;
      cx.notify();
    }
  }

  scan(cx, act) {
    const now = Date.now();
    for (const t of terminals()) {
      for (const req of m.requestsIn(t.labels)) {
        const seen = S.seen.get(req.id);
        S.seen.set(req.id, { first: seen?.first ?? now, last: now });
        if (!seen && act) cx.spawn((cx) => this.take(t.address, req, now, cx));
      }
    }
    for (const [id, at] of S.seen) if (now - at.last > 600_000) S.seen.delete(id);
  }

  sweepLabels(cx) {
    const now = Date.now();
    const live = new Set();
    for (const t of terminals()) {
      const stale = [];
      for (const key of Object.keys(t.labels ?? {})) {
        if (!key.startsWith(m.PREFIX)) continue;
        const k = `${t.address} ${key}`;
        live.add(k);
        if (!S.keys.has(k)) S.keys.set(k, now);
        else if (now - S.keys.get(k) > m.STALE_MS) stale.push(`${key}=`);
      }
      if (stale.length) cx.spawn(() => host.setLabels(t.address, stale));
    }
    for (const k of S.keys.keys()) if (!live.has(k)) S.keys.delete(k);
  }

  async lastUse() {
    if (appWindow()?.active) S.lastUse = Math.max(S.lastUse, Date.now() - (await host.idleMs()));
    return S.lastUse;
  }

  async take(address, req, seenAt, cx) {
    const target = m.classify(req.arg, req.cwd);
    if (!target || (target.kind === "file" && !m.opensHere(target.path))) return;
    const me = S.me;
    if (!me) return;
    const use = await this.lastUse();
    const inUse = appWindow()?.active === true && Date.now() - use < 30_000;
    const bid = m.bidKey(req.id, me);
    if (!(await host.setLabels(address, [`${bid}=${use}`]))) return;
    let won = false;
    try {
      await cx.sleep(inUse ? 150 : 800);
      let labels = await host.labelsNow(address);
      if (!labels?.[m.reqKey(req.id)] || m.ackOf(labels, req.id)) return;
      if (m.winner(m.bidsFor(labels, req.id)) !== me) return;
      if (Date.now() - seenAt > m.TAKE_WITHIN) return;
      if (!(await host.setLabels(address, [`${m.ackKey(req.id)}=${me}`]))) return;
      await cx.sleep(300);
      labels = await host.labelsNow(address);
      won = m.ackOf(labels, req.id) === me;
    } finally {
      host.setLabels(address, [`${bid}=`]);
    }
    if (!won) return;
    cx.spawn(async (cx) => {
      await cx.sleep(5000);
      await host.setLabels(address, [`${m.ackKey(req.id)}=`]);
    });
    const { machine } = m.splitAddress(address);
    try {
      if (target.kind === "web") {
        const loadId = host.beginLoad({ name: "link", stage: m.initialStage({ kind: "web", url: target.url }), machine });
        await host.openWeb(machine, target.url, cx, loadId);
      } else {
        await host.openRemoteRequestFile(machine, target.path, { terminal: address, cwd: req.cwd ?? null });
      }
    } catch (e) {
      fail(target.kind === "web" ? "Couldn't open the link" : `Couldn't open ${m.baseName(target.path)}`, e);
    }
  }

  // -------------------------------------------------------------------------
  // Terminal Right-Click Menu & Codex Links Dialog

  menuTarget() {
    const tg = props()?.target ?? {};
    const pane = tg.pane ? panes().find((p) => p.pane === tg.pane) : null;
    const address = tg.terminal || pane?.terminal || null;
    const term = address ? (terminals().find((t) => t.address === address) ?? null) : null;
    const cwd =
      props()?.cwd ??
      cwdOf(term) ??
      (pane?.terminal === address ? pane.cwd : panes().find((p) => p.terminal === address)?.cwd) ??
      null;
    return { tg, term, address, cwd };
  }

  items() {
    const { tg, term, address, cwd } = this.menuTarget();
    const { machine } = m.splitAddress(address ?? "");
    if (this.role === "codex") {
      return this.links.map(({ label, path, directory }) => {
        const detail = cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
        if (directory) return { label, detail, tip: path, hint: "Gallery", file: "gallery", gallery: true, directory: path };
        const cat = m.fileCategory(path, { codex: true });
        const ext = path.split(".").pop().toUpperCase();
        const hint =
          cat === "html"
            ? "Preview HTML"
            : cat === "markdown"
              ? "Preview MD"
              : cat === "image"
                ? "Preview Image"
                : cat === "video"
                  ? "Play Video"
                  : cat === "download"
                    ? `Save ${ext}`
                    : cat === "code"
                      ? "View code"
                      : ext;
        const fileIcon =
          cat === "download"
            ? "download"
            : cat === "image"
              ? "image"
              : cat === "video"
                ? "video"
                : cat === "markdown"
                  ? "markdown"
                  : cat === "html"
                    ? "html"
                    : cat === "code"
                      ? "code"
                      : "external";
        return {
          label,
          hint,
          file: fileIcon,
          detail,
          tip: path,
          job: { kind: "file", codex: true, machine, path, terminal: address, cwd },
          busy: this.busy === path,
        };
      });
    }

    const parent = term?.parent && terminals().find((t) => t.address === term.parent);
    const toProgram = term?.labels?.["herdr.right-click"] === "program";
    const inTab = panes().some((pane) => pane.pane === tg.pane);
    const files = this.filesList.map((path) => ({
      label: `Open ${m.baseName(path)}`,
      tip: machine ? `${machine}: ${path}` : path,
      file: m.isMarkdown(path) ? "markdown" : m.isHtml(path) ? "html" : m.isVideo(path) ? "video" : "image",
      job: { kind: "file", machine, path, terminal: address, cwd },
      busy: this.busy === path,
    }));

    if (
      term?.program?.key === "codex" ||
      term?.report?.app === "codex" ||
      panes().some((p) => p.terminal === address && p.app === "codex")
    ) {
      files.unshift({
        label: "Codex links…",
        file: "external",
        codex: true,
        tip: "Find visible file links in this project's recent Codex replies",
      });
    }
    if (address) {
      files.push({
        label: "All files…",
        tip: "Every image, video, Markdown and HTML file this terminal printed",
        file: "gallery",
        gallery: true,
        hint: this.count ? String(this.count) : "",
      });
    }
    const paneItems = [
      ...(inTab
        ? [
            { label: "Split right", icon: "panel-right", cmd: "pane.split", args: { direction: "right", pane: tg.pane } },
            { label: "Split down", icon: "panel-right", cmd: "pane.split", args: { direction: "down", pane: tg.pane } },
            { label: "Zoom", icon: "square", cmd: "pane.zoom", args: { pane: tg.pane } },
          ]
        : []),
      ...(term
        ? [
            toProgram
              ? { label: "Use Herdr right-click menu", icon: "terminal", cmd: "terminal.right_click", args: { terminal: term.address, to: "menu" } }
              : { label: "Send right-clicks to pane", icon: "terminal", cmd: "terminal.right_click", args: { terminal: term.address, to: "program" } },
          ]
        : []),
      ...(parent
        ? [{ label: `Send back to ${parent.name || parent.address}`, icon: "terminal", cmd: "terminal.park", args: { terminal: term.address } }]
        : []),
      ...(inTab ? [{ label: "Close pane", icon: "x", cmd: "pane.close", args: { pane: tg.pane }, sep: true }] : []),
    ];
    if (files.length && paneItems.length) paneItems[0] = { ...paneItems[0], sep: true };
    return [...files, ...paneItems].map((it) => ({ ...it, hint: it.cmd ? shortcut(it.cmd, it.args) : (it.hint ?? "") }));
  }

  choose(i, cx) {
    const it = this.items()[i];
    if (!it || this.busy) return;
    if (it.gallery || it.codex) {
      const { address, cwd } = this.menuTarget();
      this.dismissOverlay();
      if (address) {
        if (it.codex) showCodex(address, cwd);
        else host.openGallery(address, cwd, it.directory);
      }
      return;
    }
    if (it.job) {
      const name = host.targetName(it.job);
      const loadId = host.beginLoad({
        name,
        stage: m.initialStage(it.job),
        machine: it.job.machine ?? null,
      });
      const jobWithLoad = { ...it.job, loadId, at: Date.now() };
      if (Date.now() - S.beat < OWNER_MS || host.isWatcherAlive()) {
        host.enqueueWatcherJob(jobWithLoad);
        this.dismissOverlay();
        return;
      }
      this.busy = it.job.path;
      cx.notify();
      cx.spawn(async (cx) => {
        await host.openTarget(jobWithLoad, cx).catch((e) => fail(`Couldn't open ${name}`, e));
        this.dismissOverlay();
      });
      return;
    }
    this.dismissOverlay();
    run(it.cmd, it.args);
  }

  menuKey(e, cx) {
    if (isCloseKeyEvent(e)) {
      cx.stop_propagation();
      return this.dismissOverlay();
    }
    const n = this.items().length || 1;
    if (e.key === "down") this.at = (this.at + 1) % n;
    else if (e.key === "up") this.at = (this.at + n - 1) % n;
    else if (e.key === "enter") return this.choose(this.at, cx);
    else return;
    cx.notify();
  }

  // -------------------------------------------------------------------------
  // Gallery window

  initGallery(cx) {
    this.tiles = [];
    this.phase = "screen";
    this.busy = null;
    this.gen = 0;
    if (checking()) return;
    cx.spawn(async () => {
      for (;;) if ((await nextCommand()) === "close-gallery") this.dismissOverlay();
    });
    this.loadGallery(cx);
  }

  loadGallery(cx) {
    const gen = ++this.gen;
    const p = props() ?? {};
    const cwd = cwdOf(terminals().find((t) => t.address === p.terminal)) ?? p.cwd ?? null;
    const previous = this.tiles.filter((t) => t.state === "ready");
    this.tiles = [];
    this.phase = "screen";
    this.previews = { queue: [], active: 0, lastDraw: 0 };
    this.problem = null;
    this.openError = null;
    this.busy = null;
    if (!p.terminal) {
      this.phase = "done";
      this.problem = "Terminal unavailable";
      cx.notify();
      return;
    }
    cx.notify();
    cx.spawn(async (cx) => {
      const sleep = (ms) => cx.sleep(ms);
      const cancelled = () => gen !== this.gen;
      const progress = (paths) => {
        if (cancelled()) return;
        this.place(paths, gen, cx);
        cx.notify();
      };
      const scan = {
        cancelled,
        progress,
        problem: (reason) => {
          if (!cancelled()) this.problem = reason;
        },
      };
      try {
        if (p.directory) {
          const paths = await host.directoryFiles(p.terminal, p.directory, scan);
          if (!cancelled()) this.place(paths.reverse(), gen, cx);
          return;
        }
        const screen = await host.terminalFiles(p.terminal, cwd, m.GALLERY_MAX, 0, sleep, scan);
        if (cancelled()) return;
        this.phase = "history";
        progress(screen);
        const all = await host.terminalFiles(p.terminal, cwd, m.GALLERY_MAX, m.HISTORY_LINES, sleep, scan);
        if (cancelled()) return;
        this.place(all, gen, cx);
      } catch {
        scan.problem(p.directory ? "Folder unavailable" : "Scan interrupted");
      } finally {
        if (!cancelled()) {
          if (this.problem && !this.tiles.length && previous.length) {
            this.tiles = previous;
            this.problem += " · showing previous results";
          }
          this.phase = "done";
          cx.notify();
        }
      }
    });
  }

  place(newestFirst, gen, cx) {
    const have = new Map(this.tiles.map((t) => [t.path, t]));
    const fresh = [];
    const tiles = [...newestFirst].reverse().map((path) => {
      if (have.has(path)) return have.get(path);
      const kind = m.isMarkdown(path) ? "markdown" : m.isHtml(path) ? "html" : m.isVideo(path) ? "video" : "image";
      const needsThumb = kind === "image" || kind === "html";
      const tile = { path, name: m.baseName(path), kind, state: needsThumb ? "wait" : "ready", thumb: null, w: 0, h: 0 };
      fresh.push(tile);
      return tile;
    });
    const included = new Set(tiles);
    for (const t of this.tiles) if (!included.has(t)) tiles.push(t);
    this.tiles = tiles;
    const previews = this.previews;
    previews.queue.push(...fresh.filter((t) => t.kind === "image" || t.kind === "html"));
    const { machine } = m.splitAddress(props()?.terminal ?? "");

    while (previews.active < 4 && previews.active < previews.queue.length) {
      previews.active++;
      cx.spawn(async (cx) => {
        try {
          while (gen === this.gen && previews.queue.length) {
            const t = previews.queue.shift();
            try {
              const got = await withDeadline(cx, 30_000, host.thumbnail(machine, t.path));
              if (got?.rel) {
                Object.assign(t, { thumb: got.rel, w: got.size?.w ?? 0, h: got.size?.h ?? 0, state: "ready" });
              } else {
                // HTML card fallback when WebKit snapshot isn't generated
                Object.assign(t, { state: "ready" });
              }
            } catch (e) {
              if (t.kind === "html") {
                Object.assign(t, { state: "ready" });
              } else {
                Object.assign(t, { state: "failed", why: host.message(e) });
                if (e instanceof TransferTimeout) {
                  for (const waiting of previews.queue.splice(0)) {
                    Object.assign(waiting, { state: "failed", why: "Preview paused after timeout" });
                  }
                }
              }
            }
            if (gen === this.gen && Date.now() - previews.lastDraw >= 80) {
              previews.lastDraw = Date.now();
              cx.notify();
            }
          }
        } finally {
          if (--previews.active === 0 && gen === this.gen) cx.notify();
        }
      });
    }
  }

  stepTile(d, cx) {
    const images = this.tiles.filter((t) => t.kind === "image");
    const { machine } = m.splitAddress(props()?.terminal ?? "");
    const cur = S.shown && S.shown.machine === machine ? images.findIndex((t) => t.path === S.shown.path) : -1;
    const next = cur < 0 ? (d > 0 ? images[0] : images.at(-1)) : images[cur + d];
    if (next) this.openTile(this.tiles.indexOf(next), cx);
  }

  openTile(i, cx) {
    const t = this.tiles[i];
    if (!t || this.busy) return;
    const p = props() ?? {};
    const { machine } = m.splitAddress(p.terminal ?? "");
    const cwd = cwdOf(terminals().find((x) => x.address === p.terminal)) ?? p.cwd ?? null;
    const images = this.tiles.filter((x) => x.kind === "image").map((x) => x.path);
    const loadId = host.beginLoad({
      name: t.name,
      stage: `Loading ${t.name}…`,
      machine,
    });
    const extra = {
      loadId,
      ...(p.terminal ? { terminal: p.terminal, cwd } : {}),
      ...(p.directory ? { directory: p.directory } : {}),
      ...(t.kind === "image" ? { set: { paths: images, at: images.indexOf(t.path) } } : {}),
    };
    const gen = this.gen;
    let expired = false;
    const current = () => !expired && gen === this.gen;
    this.openError = null;
    this.busy = t.path;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await withDeadline(cx, 60_000, host.openFile(machine, t.path, extra, current));
      } catch (e) {
        if (current() && !host.isCancelled(loadId)) this.openError = host.message(e);
      } finally {
        host.finishLoad(loadId);
        expired = true;
        if (gen === this.gen) {
          this.busy = null;
          cx.notify();
        }
      }
    });
  }

  galleryUi() {
    const p = props() ?? {};
    const term = terminals().find((t) => t.address === p.terminal);
    const { machine } = m.splitAddress(p.terminal ?? "");
    const from = [p.directory ? m.baseName(p.directory) : term?.title || term?.name || p.terminal, machine].filter(Boolean).join(" · ");
    const count = m.galleryCount(this.tiles);
    const failed = this.tiles.filter((t) => t.state === "failed").length;
    const pending = this.tiles.filter((t) => t.state === "wait").length;
    const status =
      this.phase === "screen"
        ? `${from} · looking…`
        : this.phase === "history"
          ? `${from}${count ? ` · ${count}` : ""} · looking further back…`
          : `${from} · ${count || (this.problem ? "incomplete" : "none")}${pending ? ` · ${pending} previews left` : ""}`;
    return {
      tiles: this.tiles.map((t) => ({ ...t, busy: this.busy === t.path })),
      from: p.directory ?? p.terminal ?? "",
      status,
      problem:
        this.openError ||
        this.problem ||
        (failed ? `${failed} preview${failed === 1 ? "" : "s"} unavailable · Click a file to open it or press R to retry` : null),
      empty:
        this.phase !== "done"
          ? ""
          : this.problem
            ? "Check the connection and press R to retry."
            : p.directory
              ? "No images, videos, Markdown or HTML files in this folder."
              : "This terminal hasn't printed the path of an image, video, Markdown or HTML file that's still there.",
      handle: this.handle,
      barHeight: host.BAR,
      closeHint: closeShortcutHint(),
      act: {
        open: (path, cx) => this.openTile(this.tiles.findIndex((t) => t.path === path), cx),
        step: (d, cx) => this.stepTile(d, cx),
        reload: (cx) => this.loadGallery(cx),
        close: () => this.dismissOverlay(),
        key: (e, cx) => {
          if (isCloseKeyEvent(e)) {
            cx.stop_propagation();
            this.dismissOverlay();
          } else if (e.key === "r") this.loadGallery(cx);
          else if (e.key === "left" || e.key === "right") this.stepTile(e.key === "left" ? -1 : 1, cx);
        },
      },
    };
  }

  // -------------------------------------------------------------------------
  // Floating Viewers (Image, Markdown, HTML, Code)

  flash(note, cx, durationMs = 2500) {
    this.note = note;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(durationMs);
      if (this.note === note) {
        this.note = null;
        cx.notify();
      }
    });
  }

  activeViewerProps() {
    const raw = props() ?? {};
    if (this.role === "markdown" && this.mdOverride) {
      return { ...raw, ...this.mdOverride };
    }
    return raw;
  }

  hasMissingMdImages(p = this.activeViewerProps()) {
    return Array.isArray(p.segments) && p.segments.some((s) => s.type === "image" && !s.rel);
  }

  async reloadMarkdown(cx, { silent = false } = {}) {
    if (this.role !== "markdown" || this.reloadingMd || this.closed) return false;
    const p = this.activeViewerProps();
    if (!p.path) return false;
    const prevText = p.text ?? "";
    const prevLoaded = Array.isArray(p.docImages) ? p.docImages.length : 0;
    this.reloadingMd = true;
    if (!silent) {
      this.note = "Reloading…";
      cx.notify();
    }
    try {
      const fresh = await host.loadMarkdownViewProps(p.machine ?? null, p.path, null);
      if (this.closed || fresh.tooLarge) return false;
      const changed = prevLoaded !== fresh.docImages.length || prevText !== fresh.text;
      this.mdOverride = {
        text: fresh.text,
        segments: fresh.segments,
        docImages: fresh.docImages,
        totalImages: fresh.totalImages,
        local: fresh.local,
      };
      if (this.sourceEditor && prevText !== fresh.text) {
        this.sourceEditor.release();
        this.sourceEditor = createEditorState("markdown", fresh.text ?? "", null, null, { wrap: true });
      }
      if (!silent) {
        const n = fresh.docImages.length;
        this.flash(n ? `Reloaded (${n} image${n === 1 ? "" : "s"})` : "Reloaded", cx);
      } else if (changed) {
        this.note = null;
        cx.notify();
      }
      return changed;
    } catch (e) {
      if (!silent) this.flash(host.message(e), cx, 3500);
      return false;
    } finally {
      this.reloadingMd = false;
      if (!silent && this.note === "Reloading…") {
        this.note = null;
        cx.notify();
      }
    }
  }

  scheduleMdMissingImageWatch(cx) {
    if (this.role !== "markdown" || this.closed || !this.hasMissingMdImages()) return;
    const token = ++this.mdWatchToken;
    const delays = [3000, 4000, 6000, 8000, 10000, 12000, 15000, 20000];
    cx.spawn(async (cx) => {
      for (const delay of delays) {
        await cx.sleep(delay);
        if (this.closed || token !== this.mdWatchToken || !this.hasMissingMdImages()) break;
        await this.reloadMarkdown(cx, { silent: true });
      }
    });
  }

  ensureSourceEditor(lang) {
    if (!this.sourceEditor) {
      const p = this.activeViewerProps();
      this.sourceEditor = createEditorState(lang, p.text ?? "", null, null, { wrap: lang === "markdown" });
    }
    return this.sourceEditor;
  }

  openRelativeOrWebLink(url, cx) {
    if (!url || typeof url !== "string") return;
    const p = this.activeViewerProps();
    const fromFloatingOverlay = this.role === "markdown" || this.role === "html" || this.role === "code" || this.role === "viewer";

    if (/^https?:\/\//i.test(url)) {
      const lb = m.loopbackTarget(url);
      if (lb && (p.machine || !lb.auth)) {
        const opening = `Opening ${url}…`;
        this.note = opening;
        cx.notify();
        cx.spawn(async (cx) => {
          const loadId = host.beginLoad({ name: "link", stage: m.initialStage({ kind: "web", machine: p.machine ?? null, url }), machine: p.machine ?? null });
          try {
            await host.openWeb(p.machine ?? null, url, cx, loadId, { forceWindow: fromFloatingOverlay });
            if (this.note === opening) {
              this.note = null;
              cx.notify();
            }
          } catch (e) {
            this.flash(host.message(e), cx, 4000);
            fail("Couldn't open link", e);
          }
        });
      } else {
        cx.open_url(url);
      }
      return;
    }

    const resolved = resolveMarkdownTarget(url, p.path || "/", { preserveCoords: true });
    if (!resolved || resolved.kind === "anchor") return;
    if (resolved.kind === "http") {
      cx.open_url(resolved.url);
      return;
    }
    if (resolved.kind === "file") {
      const base = m.baseName(resolved.path);
      const opening = `Opening ${base}…`;
      this.note = opening;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          await host.openTarget(
            {
              kind: "file",
              machine: p.machine ?? null,
              path: resolved.path,
              line: resolved.line,
              column: resolved.column,
              terminal: p.terminal ?? null,
              cwd: p.cwd ?? null,
              ...(fromFloatingOverlay ? { forceWindow: true } : {}),
            },
            cx,
          );
          if (this.note === opening) {
            this.note = null;
            cx.notify();
          }
        } catch (e) {
          const msg = e?.code === "ENOENT" ? `Not created yet: ${base}` : host.message(e);
          this.flash(msg, cx, 4000);
          fail(`Couldn't open ${base}`, e);
        }
      });
    }
  }

  imageBaseSize(p = props() ?? {}) {
    if (p.w > 0 && p.h > 0) return { w: p.w, h: p.h };
    if (this.body && this.body.width > 32 && this.body.height > 32) {
      return { w: Math.round(this.body.width - 16), h: Math.round(this.body.height - 16) };
    }
    return null;
  }

  fitImageScale(p = props() ?? {}) {
    const base = this.imageBaseSize(p);
    if (!base || !this.body) return 1;
    const availW = Math.max(40, this.body.width - 16);
    const availH = Math.max(40, this.body.height - 16);
    const room = m.fit(base.w, base.h, availW, availH);
    return room && base.w > 0 ? room.w / base.w : 1;
  }

  currentImageScale(p = props() ?? {}) {
    if (typeof this.zoom === "number" && Number.isFinite(this.zoom)) return this.zoom;
    return this.fit ? this.fitImageScale(p) : 1;
  }

  setImageZoom(next, cx) {
    const clamped = Math.max(0.1, Math.min(8.0, next));
    this.zoom = clamped;
    this.fit = false;
    cx.notify();
  }

  viewerActs() {
    const p = this.activeViewerProps();
    return {
      size: (size, cx) => {
        if (!this.body || this.body.width !== size.width || this.body.height !== size.height) {
          this.body = size;
          cx.notify();
        }
      },
      toggleFit: (cx) => {
        if (this.role === "viewer") {
          const fitScale = this.fitImageScale(p);
          if (this.fit) {
            // If image is already at ~100% in Fit mode, jump to 200% so clicking 1:1/zoom visibly enlarges;
            // otherwise jump to true 1:1 (100% natural pixel size).
            this.zoom = fitScale >= 0.95 ? 2.0 : 1.0;
            this.fit = false;
          } else {
            this.zoom = null;
            this.fit = true;
          }
          cx.notify();
          return;
        }
        this.fit = !this.fit;
        cx.notify();
      },
      fitToWindow: (cx) => {
        this.zoom = null;
        this.fit = true;
        cx.notify();
      },
      zoomBy: (factor, cx) => {
        if (this.role !== "viewer") return;
        this.setImageZoom(this.currentImageScale(p) * factor, cx);
      },
      setZoom: (scale, cx) => {
        if (this.role !== "viewer") return;
        this.setImageZoom(scale, cx);
      },
      pinch: (e, cx) => {
        if (this.role !== "viewer") return;
        if (!Number.isFinite(e?.delta) || e.delta === 0) return;
        cx.stop_propagation();
        const cur = this.currentImageScale(p);
        this.setImageZoom(cur * Math.exp(e.delta * 1.35), cx);
      },
      wheel: (e, cx) => {
        if (this.role !== "viewer") return;
        if (!e?.modifiers?.platform && !e?.modifiers?.control) return;
        const dy = Number(e?.delta?.y) || 0;
        if (!dy) return;
        cx.stop_propagation();
        const cur = this.currentImageScale(p);
        this.setImageZoom(cur * Math.exp(-dy * 0.004), cx);
      },
      toggleWrap: (cx) => {
        this.wrap = !this.wrap;
        this.codeEditor?.set_soft_wrap(this.wrap);
        cx.notify();
      },
      setMode: (nextMode, cx) => {
        if (nextMode === "source") {
          this.ensureSourceEditor(this.role === "html" ? "html" : "markdown");
        }
        this.mode = nextMode;
        cx.notify();
      },
      openDocImage: (idx) => {
        const items = this.role === "html" ? p.readerImages : p.docImages;
        if (!Array.isArray(items) || !items[idx]) return;
        const it = items[idx];
        const sz = it.w > 0 && it.h > 0 ? { w: it.w, h: it.h } : null;
        const { width, height } = m.viewerSize(sz, host.BAR);
        openOverlay({
          mod: host.MOD,
          kind: "window",
          key: host.VIEWER_KEY,
          width,
          height,
          props: {
            view: "image",
            file: it.file,
            local: it.local,
            name: it.name,
            machine: it.machine ?? p.machine ?? null,
            path: it.path,
            w: it.w,
            h: it.h,
            terminal: p.terminal ?? null,
            cwd: p.cwd ?? null,
            set: { items, at: idx },
          },
        });
      },
      openInteractive: (cx) =>
        cx.spawn(async (cx) => {
          try {
            const ok = await host.openHtmlInteractiveWindow(p.local, p.pageTitle || p.name, p.baseDir, {
              remoteMachine: p.machine ?? null,
              remoteRoot: p.remoteRoot ?? null,
            });
            if (!ok) this.flash("Couldn't start interactive WebKit window", cx);
          } catch (e) {
            this.flash(host.message(e), cx);
          }
        }),
      copy: (cx) =>
        cx.spawn(async (cx) => {
          this.flash((await host.copyImage(p.local)) ? "Copied to clipboard" : "Couldn't copy image", cx);
        }),
      save: (cx) =>
        cx.spawn(async (cx) => {
          try {
            const src = p.downloadSource || p.local;
            const saved = src
              ? await host.saveToDownloads(src, p.name)
              : await host.saveTextToDownloads(this.rawCodeText ?? p.text ?? "", p.name);
            this.flash(`Saved to Downloads as ${saved}`, cx);
          } catch (e) {
            this.flash(host.message(e), cx);
          }
        }),
      copyText: (cx) => {
        const content = this.role === "code" ? (this.rawCodeText ?? p.text ?? "") : (p.text ?? "");
        cx.write_to_clipboard(content);
        this.flash(this.role === "html" ? "Copied HTML" : this.role === "code" ? "Copied code" : "Copied Markdown", cx);
      },
      openApp: (cx) =>
        cx.spawn(async (cx) => {
          try {
            const ok = p.local ? await host.openInApp(p.local) : await host.openRemoteOrLocalInApp(p.machine, p.path);
            if (!ok) this.flash("macOS couldn't open it", cx);
          } catch (e) {
            this.flash(host.message(e), cx);
          }
        }),
      revealFolder: (cx) =>
        cx.spawn(async (cx) => {
          try {
            const ok = await host.revealInFolder(p.local, { machine: p.machine ?? null, remotePath: p.path ?? null });
            this.flash(
              ok
                ? p.machine
                  ? "Opened cached folder in Finder"
                  : "Opened in Finder"
                : "Couldn't open containing folder",
              cx,
            );
          } catch (e) {
            this.flash(host.message(e), cx);
          }
        }),
      step: (d, cx) => {
        const set = p.set;
        if (this.role !== "viewer" || this.stepping || !set) return;
        const at = (set.at ?? -1) + d;
        // Pre-cached items from Markdown / HTML reader
        if (Array.isArray(set.items)) {
          if (at < 0 || at >= set.items.length) return;
          const it = set.items[at];
          const sz = it.w > 0 && it.h > 0 ? { w: it.w, h: it.h } : null;
          const { width, height } = m.viewerSize(sz, host.BAR);
          openOverlay({
            mod: host.MOD,
            kind: "window",
            key: host.VIEWER_KEY,
            width,
            height,
            props: {
              ...p,
              view: "image",
              file: it.file,
              local: it.local,
              name: it.name,
              machine: it.machine ?? p.machine ?? null,
              path: it.path,
              w: it.w,
              h: it.h,
              set: { ...set, at },
            },
          });
          return;
        }
        // Path list from Gallery
        if (!Array.isArray(set.paths) || at < 0 || at >= set.paths.length) return;
        this.stepping = true;
        cx.spawn(async (cx) => {
          const nextPath = set.paths[at];
          const loadId = host.beginLoad({
            name: m.baseName(nextPath),
            stage: `Loading ${m.baseName(nextPath)}…`,
            machine: p.machine ?? null,
          });
          try {
            const extra = {
              loadId,
              ...(p.terminal ? { terminal: p.terminal, cwd: p.cwd ?? null } : {}),
              ...(p.directory ? { directory: p.directory } : {}),
              set: { ...set, at },
            };
            await host.openFile(p.machine ?? null, nextPath, extra);
          } catch (e) {
            if (!host.isCancelled(loadId)) this.flash(host.message(e), cx);
          } finally {
            host.finishLoad(loadId);
            this.stepping = false;
          }
        });
      },
      gallery: () => {
        if (!p.terminal) return;
        const cwd = cwdOf(terminals().find((t) => t.address === p.terminal)) ?? p.cwd ?? null;
        host.openGallery(p.terminal, cwd, p.directory);
      },
      reload: (cx) => {
        if (this.role === "markdown") cx.spawn((cx) => this.reloadMarkdown(cx));
      },
      link: (url, cx) => this.openRelativeOrWebLink(url, cx),
      close: () => this.dismissOverlay(),
      key: (e, cx) => {
        if (isCloseKeyEvent(e)) {
          cx.stop_propagation();
          this.dismissOverlay();
        } else if (
          this.role === "markdown" &&
          (e.keystroke === "cmd-r" ||
            e.keystroke === "ctrl-r" ||
            (this.mode === "preview" && e.key === "r" && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.platform && !e.modifiers?.control))
        ) {
          cx.stop_propagation();
          cx.spawn((cx) => this.reloadMarkdown(cx));
        } else if (this.role === "viewer" && (e.key === "left" || e.key === "right")) {
          this.viewerActs().step(e.key === "left" ? -1 : 1, cx);
        } else if (this.role === "viewer" && (e.key === "=" || e.key === "+" || e.keystroke === "cmd-=" || e.keystroke === "cmd-+")) {
          cx.stop_propagation();
          this.viewerActs().zoomBy(1.25, cx);
        } else if (this.role === "viewer" && (e.key === "-" || e.keystroke === "cmd--")) {
          cx.stop_propagation();
          this.viewerActs().zoomBy(0.8, cx);
        } else if (this.role === "viewer" && (e.key === "0" || e.keystroke === "cmd-0")) {
          cx.stop_propagation();
          this.viewerActs().fitToWindow(cx);
        } else if (this.role === "viewer" && e.key === "1") {
          cx.stop_propagation();
          this.viewerActs().setZoom(1.0, cx);
        } else if (this.role === "viewer" && e.key === "2") {
          cx.stop_propagation();
          this.viewerActs().setZoom(2.0, cx);
        } else if (this.role === "viewer" && (e.key === "space" || e.key === "f")) {
          cx.stop_propagation();
          this.viewerActs().toggleFit(cx);
        } else if (this.role === "html" && this.mode === "preview" && (e.key === "space" || e.key === "f")) {
          this.fit = !this.fit;
          cx.notify();
        }
      },
    };
  }

  // -------------------------------------------------------------------------

  render(cx) {
    if (this.role === "files") return this.files.render(cx);

    if (this.role === "watcher") {
      const loads = m.activeLoads(shared(m.LOADING_KEY));
      const wake = shared(m.WAKE_KEY);
      const hasJobs = host.hasQueuedWatcherJobs();
      if (!checking() && this.armed && !this.drainPending && ((wake && wake !== this.lastWake) || hasJobs)) {
        if (wake) this.lastWake = wake;
        this.drainPending = true;
        cx.spawn((cx) => {
          this.drainPending = false;
          this.drainClicks(cx);
        });
      }
      const visibleForwards = host.forwards().filter((r) => !r.managedByWebView);
      return views.floatingBar({
        loads,
        forwards: visibleForwards,
        vertical: Boolean(placement()?.vertical),
        act: {
          cancelLoad: (id) => host.cancelLoad(id),
          list: () => this.openList(),
        },
      });
    }

    const st = settings();
    const fontFamily = st.font_family;
    const fontSize = st.font_size;

    const closeHint = closeShortcutHint();

    if (this.role === "viewer") {
      const p = props() ?? {};
      if (p.file && p.file !== this.lastFile) {
        this.lastFile = p.file;
        this.zoom = null;
        this.fit = true;
      }
      return views.viewer({
        props: p,
        fit: this.fit,
        scale: this.currentImageScale(p),
        fitScale: this.fitImageScale(p),
        body: this.body,
        note: this.note,
        handle: this.handle,
        barHeight: host.BAR,
        closeHint,
        act: this.viewerActs(),
      });
    }

    if (this.role === "markdown") {
      const rawProps = props() ?? {};
      if ((rawProps.openedAt ?? null) !== this.lastMdOpenedAt) {
        this.lastMdOpenedAt = rawProps.openedAt ?? null;
        this.mdOverride = null;
        this.sourceEditor?.release();
        this.sourceEditor = null;
        if (!checking()) this.scheduleMdMissingImageWatch(cx);
      }
      return views.markdownViewer({
        props: this.activeViewerProps(),
        mode: this.mode,
        reloading: Boolean(this.reloadingMd),
        sourceEditor: this.sourceEditor,
        fontFamily,
        fontSize,
        body: this.body,
        note: this.note,
        handle: this.handle,
        barHeight: host.BAR,
        closeHint,
        act: this.viewerActs(),
      });
    }

    if (this.role === "html") {
      return views.htmlViewer({
        props: props() ?? {},
        mode: this.mode,
        fit: this.fit,
        sourceEditor: this.sourceEditor,
        fontFamily,
        fontSize,
        body: this.body,
        note: this.note,
        handle: this.handle,
        barHeight: host.BAR,
        closeHint,
        act: this.viewerActs(),
      });
    }

    if (this.role === "code") {
      return views.codeViewer({
        props: props() ?? {},
        wrap: this.wrap,
        codeEditor: this.codeEditor,
        fontFamily,
        fontSize,
        note: this.note,
        handle: this.handle,
        barHeight: host.BAR,
        closeHint,
        act: this.viewerActs(),
      });
    }

    if (this.role === "gallery") return views.gallery(this.galleryUi());

    if (this.role === "menu" || this.role === "codex") {
      return views.menu({
        items: this.items(),
        heading: this.heading,
        note: this.note,
        at: this.at,
        handle: this.handle,
        act: {
          choose: (i, cx) => this.choose(i, cx),
          close: () => this.dismissOverlay(),
          key: (e, cx) => this.menuKey(e, cx),
        },
      });
    }

    if (this.role === "forwards") {
      const localHostPrefix = ["http:", "", "localhost:"].join("/");
      return views.forwardsList({
        forwards: host.forwards().map((r) => ({ ...r, ...host.usage(r) })),
        now: Date.now(),
        handle: this.handle,
        act: {
          open: (r, cx) => cx.open_url(`${localHostPrefix}${r.port}/`),
          stop: (r, cx) =>
            cx.spawn(async (cx) => {
              await host.stopForward(r);
              cx.notify();
            }),
          stopAll: (cx) =>
            cx.spawn(async (cx) => {
              await host.stopAll();
              this.dismissOverlay();
              cx.notify();
            }),
          gallery: () => {
            this.dismissOverlay();
            this.command("gallery");
          },
          codex: () => {
            this.dismissOverlay();
            this.command("codex");
          },
          close: () => this.dismissOverlay(),
          key: (e, cx) => {
            if (isCloseKeyEvent(e)) {
              cx.stop_propagation();
              this.dismissOverlay();
            }
          },
        },
      });
    }

    return div();
  }

  openList() {
    openOverlay({
      mod: host.MOD,
      kind: "popup",
      width: 320,
      height: views.forwardsHeight(host.forwards().length),
      props: { view: "forwards" },
    });
  }
}
