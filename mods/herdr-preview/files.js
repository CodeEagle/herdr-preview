// Modified from herdrdev/herdr-app mods/files (Apache-2.0) and hpeng526/herdr-file-jump (Apache-2.0). See NOTICE.
// Lazy directory browser with Git status badges, local folder watching, terminal path drag-and-drop,
// unified floating preview routing for Images/Markdown/HTML/PDFs, and Load-Before-Show code previews.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  readTextFile,
  watchFolder,
  theme,
  settings,
  layout,
  run,
  window as appWindow,
  checking,
  shared,
  setShared,
  props,
  notify,
  openOverlay,
} from "herdr";
import * as m from "./model.js";
import * as host from "./host.js";

const scans = (globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map());

export const LANG = {
  ts: "js",
  tsx: "js",
  mts: "js",
  cts: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  toml: "yaml",
  yml: "yaml",
  jsonc: "json",
  svelte: "html",
  vue: "html",
  htm: "html",
  markdown: "markdown",
  md: "markdown",
  sh: "bash",
  zsh: "bash",
  command: "bash",
};

export function createEditorState(pathOrLang, rawText, line = null, column = null, { wrap = false } = {}) {
  const t = theme();
  const str = String(pathOrLang ?? "txt");
  const ext = str.includes(".") ? str.split(".").pop().toLowerCase() : str.toLowerCase();
  const language = LANG[ext] ?? ext;
  const full = String(rawText ?? "");
  const slice = full.slice(0, 400_000);
  const value = full.length > slice.length ? `${slice}\n… (file truncated)` : slice;
  const state = EditorState.new({
    language,
    readonly: true,
    soft_wrap: wrap,
    value,
    syntax: {
      keyword: t.ansi5,
      string: t.ansi2,
      comment: t.dim,
      function: t.ansi4,
      type: t.ansi3,
      number: t.ansi1,
      constant: t.ansi6,
      heading: t.ansi4,
      strong: t.foreground,
      code: t.ansi2,
      quote: t.dim,
      list: t.ansi5,
      link: t.accent,
    },
  });
  const sel = m.selectionAt(slice, line, column);
  if (sel) state.set_selected_range(sel);
  return state;
}

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]);
  const now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable =
      scan?.status?.code === 0 &&
      Date.now() < scan.pollAt &&
      (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && appWindow()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async (cx) => {
        await cx.sleep(25);
        if (!allowInactive && appWindow()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec(
            "git",
            ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
            { cwd: root, on },
          );
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now();
          const duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60_000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10_000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue;
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : (space?.machine ?? null);
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const locKey = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : `${root}/`}${path}`;
const PER_FOLDER = 500;
const TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    const r = await exec(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" +
          path.replace(/['‘’‚‛]/g, "$&$&") +
          "'",
      ],
      { on },
    );
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && appWindow()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script =
    'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try {
    r = await exec("sh", ["-c", script, "files", path], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

const icon = (name) => `mods/herdr-preview/${name}.svg`;

function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

function panelDockMetrics() {
  const root = layout();
  const panel = findLayoutNode(root, "panel");
  const body = findLayoutNode(root, "panel-body");
  const visible = Boolean(panel && !panel.hidden && body?.active === "files" && appWindow()?.visible !== false);
  const zoom = Number(settings()?.zoom) || 1;
  const rightMargin = findLayoutNode(root, "sheet-right-margin");
  const bottomMargin = findLayoutNode(root, "work-bottom");
  const panelPadBottom = Array.isArray(panel?.padding) ? Number(panel.padding[0]) || 0 : Number(panel?.padding) || 0;
  const rightInset = (rightMargin && !rightMargin.hidden ? Number(rightMargin.size?.px) || 0 : 0) * zoom;
  const bottomInset = ((bottomMargin && !bottomMargin.hidden ? Number(bottomMargin.size?.px) || 0 : 0) + panelPadBottom) * zoom;
  const sheet = findLayoutNode(root, "sheet");
  const cornerRadius = Array.isArray(sheet?.corners?.radii) ? Number(sheet.corners.radii[2]) || 11 : 11;
  return { visible, rightInset, bottomInset, cornerRadius: cornerRadius * zoom };
}

function activeTabId() {
  const f = focused();
  if (f?.tab) return f.tab;
  const space = spaces().find((s) => s.active);
  return space?.tabs?.find((t) => t.active)?.id ?? space?.id ?? null;
}

function allLiveTabIds() {
  const set = new Set();
  for (const s of spaces()) {
    if (s.id) set.add(s.id);
    for (const t of s.tabs ?? []) {
      if (t.id) set.add(t.id);
    }
  }
  const f = focused();
  if (f?.tab) set.add(f.tab);
  return set;
}

export class FilesController {
  get web() {
    const tab = activeTabId();
    return tab ? (this.websByTab?.get(tab) ?? null) : null;
  }

  set web(value) {
    const tab = value?.tab || activeTabId();
    if (!tab || !this.websByTab) return;
    if (value) this.websByTab.set(tab, { ...value, tab });
    else this.websByTab.delete(tab);
  }

  init(cx) {
    this.saved = new Map();
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.marks = {};
    this.file = null;
    this.rawText = null;
    this.code = null;
    this.fileError = null;
    this.fileTarget = null;
    this.lastRequest = null;
    this.pendingReqTask = null;
    this.websByTab = new Map();
    this.autoOpenedTabs = new Set();
    this.lastActiveTab = activeTabId();
    this.webSlot = null;
    this.webLaunchedId = null;
    this.webLaunching = false;
    this.lastDockPayloadKey = null;
    this.lastWebRequest = null;
    this.pendingWebTask = null;
    this.lastFloatedWeb = null;

    if (checking()) return;
    this.refresh(cx);
    this.consumeRequestedFile();
    this.consumeRequestedWeb(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
    cx.timer.every(120, (cx) => {
      this.handleTabSwitch(cx);
      if (this.web) this.syncDockedWeb(cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        await host.waitCodeSignal();
        const c1 = this.consumeRequestedFile(cx);
        const c2 = this.consumeRequestedWeb(cx);
        if (c1 || c2) cx.notify();
      }
    });
  }

  close() {
    this.context?.watch?.pending?.cancel();
    this.code?.release();
    this.code = null;
    if (this.websByTab?.size) {
      for (const w of this.websByTab.values()) {
        this.releaseForwardIfUnused(w, null);
      }
      this.websByTab.clear();
      this.autoOpenedTabs.clear();
      host.sendHtmlDock({ action: "hide" }).catch(() => {});
    }
  }

  releaseForwardIfUnused(closedWeb, excludeTab = null) {
    if (!closedWeb?.isLiveUrl || !closedWeb.remoteMachine || !closedWeb.localPort || closedWeb.browserDetached) return;
    for (const [tabId, other] of this.websByTab.entries()) {
      if (tabId === excludeTab || other === closedWeb) continue;
      if (other?.isLiveUrl && other.localPort === closedWeb.localPort && other.remoteMachine === closedWeb.remoteMachine) {
        return; // another tab still uses this tunnel
      }
    }
    host.stopForwardByPort(closedWeb.localPort).catch(() => {});
  }

  pruneClosedTabs() {
    if (!this.websByTab?.size) return;
    const live = allLiveTabIds();
    if (!live.size) return;
    for (const [tabId, w] of [...this.websByTab.entries()]) {
      if (!live.has(tabId)) {
        this.websByTab.delete(tabId);
        this.autoOpenedTabs.delete(tabId);
        this.releaseForwardIfUnused(w, tabId);
        if (this.webLaunchedId === w.id) {
          this.webLaunchedId = null;
          this.lastDockPayloadKey = null;
          host.sendHtmlDock({ action: "hide" }).catch(() => {});
        }
      }
    }
  }

  handleTabSwitch(cx = null, { inRender = false } = {}) {
    const curTab = activeTabId();
    if (!curTab || curTab === this.lastActiveTab) return false;
    const prevTab = this.lastActiveTab;
    this.lastActiveTab = curTab;

    const nextWeb = this.websByTab.get(curTab) ?? null;
    const applyLayout = (taskCx) => {
      if (nextWeb) {
        this.lastDockPayloadKey = null;
        run("layout.select", { stack: "panel-body", child: "files" });
        run("layout.show", { id: "panel" });
        if (taskCx && this.webSlot) this.syncDockedWeb(taskCx, { open: this.webLaunchedId !== nextWeb.id });
      } else {
        if (this.lastDockPayloadKey !== "hidden") {
          this.lastDockPayloadKey = "hidden";
          host.sendHtmlDock({ visible: false }).catch(() => {});
        }
        if (prevTab && this.autoOpenedTabs.has(prevTab)) {
          run("layout.hide", { id: "panel" });
        }
      }
    };

    if (inRender && cx) {
      cx.spawn((taskCx) => {
        applyLayout(taskCx);
        taskCx.notify();
      });
    } else {
      applyLayout(cx);
      cx?.notify();
    }
    return true;
  }

  refreshIfDue(cx) {
    this.pruneClosedTabs();
    this.handleTabSwitch(cx);
    const curWeb = this.web;
    if (curWeb) {
      this.syncDockedWeb(cx);
      if (this.webLaunchedId === curWeb.id) {
        const expectedId = curWeb.id;
        const expectedTab = curWeb.tab;
        cx.spawn(async (cx) => {
          const st = await host.readHtmlDockState();
          const still = expectedTab ? this.websByTab.get(expectedTab) : null;
          if (still?.id === expectedId && (st === "closed" || st === "floating")) {
            if (st === "floating") {
              this.lastFloatedWeb = still;
            } else {
              this.releaseForwardIfUnused(still, expectedTab);
            }
            const shouldHidePanel = st === "closed" && this.autoOpenedTabs.has(expectedTab);
            this.websByTab.delete(expectedTab);
            this.autoOpenedTabs.delete(expectedTab);
            this.webLaunchedId = null;
            this.lastDockPayloadKey = null;
            if (shouldHidePanel && activeTabId() === expectedTab) run("layout.hide", { id: "panel" });
            cx.notify();
          }
        });
      }
    } else if (this.lastFloatedWeb) {
      const candidate = this.lastFloatedWeb;
      cx.spawn(async (cx) => {
        const st = await host.readHtmlDockState();
        if (!this.web && this.lastFloatedWeb === candidate && st === "docked") {
          const targetTab = activeTabId() || candidate.tab;
          this.lastFloatedWeb = null;
          this.clearFile();
          this.websByTab.set(targetTab, { ...candidate, tab: targetTab });
          this.webLaunchedId = candidate.id;
          this.lastDockPayloadKey = null;
          run("layout.select", { stack: "panel-body", child: "files" });
          run("layout.show", { id: "panel" });
          cx.notify();
        }
      });
    }
    const active = appWindow()?.active !== false;
    const context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && locKey() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(
      path,
      entries
        .slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)),
    );
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on, space } = location();
    const next = locKey();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, {
          folders: this.folders,
          file: this.file,
          rawText: this.rawText,
          target: this.fileTarget,
        });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, space, dirtyAt: 0 };
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.marks = {};
      this.clearFile();
      this.error = null;
      this.limited = false;
      this.loading = false;
      if (saved?.file && saved?.rawText != null) {
        this.applyLoadedCode(saved.file, saved.rawText, saved.target);
      } else if (saved?.file && cx) {
        this.openSidebarCode(saved.file, cx, saved.target);
      }
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10_000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10_000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async (cx) => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) {
            for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
              const xy = entry.slice(0, 2);
              marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
            }
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks;
        this.error = null;
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) {
        if (folder === path || folder.startsWith(`${path}/`)) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try {
            await this.loadFolder(path, context);
          } catch (e) {
            if (this.current(context)) this.error = String(e);
          } finally {
            if (this.context === context) this.pending.delete(path);
            cx.notify();
          }
        });
      }
    }
    cx.notify();
  }

  linkLabel(target) {
    const root = this.root?.replace(/\/+$/, "");
    return this.on === target.on && root && target.path.startsWith(`${root}/`)
      ? target.path.slice(root.length + 1)
      : target.path;
  }

  clearFile() {
    this.code?.release();
    this.code = null;
    this.file = null;
    this.rawText = null;
    this.fileError = null;
    this.fileTarget = null;
    this.fileRead = {};
  }

  applyLoadedCode(displayPath, text, target = null) {
    if (this.web) this.closeWeb();
    this.code?.release();
    this.file = displayPath;
    this.rawText = text;
    this.fileError = null;
    this.fileTarget = target;
    this.code = createEditorState(displayPath, text, target?.line, target?.column);
  }

  closeWeb(cx = null, { hidePanel = false } = {}) {
    const tab = activeTabId();
    const cur = tab ? this.websByTab.get(tab) : null;
    if (!cur) return;
    this.websByTab.delete(tab);
    this.autoOpenedTabs.delete(tab);
    this.releaseForwardIfUnused(cur, tab);
    if (this.webLaunchedId === cur.id) this.webLaunchedId = null;
    this.lastDockPayloadKey = null;
    host.sendHtmlDock({ action: "hide" }).catch(() => {});
    if (hidePanel) run("layout.hide", { id: "panel" });
    cx?.notify();
  }

  floatWeb(cx) {
    const tab = activeTabId();
    const w = tab ? this.websByTab.get(tab) : null;
    if (!w) return;
    this.lastFloatedWeb = w;
    this.websByTab.delete(tab);
    this.autoOpenedTabs.delete(tab);
    this.webLaunchedId = null;
    this.lastDockPayloadKey = null;
    cx?.notify();
    cx.spawn(async () => {
      const ok = await host.sendHtmlDock({ action: "float" });
      if (!ok) {
        await host.openHtmlInteractiveWindow(w.localHtml, w.title || w.name, w.baseDir, {
          url: w.url || undefined,
          videoPath: w.localVideo || undefined,
          remoteMachine: w.remoteMachine ?? null,
          remoteRoot: w.remoteRoot ?? null,
        });
      }
    });
  }

  webAction(action, cx) {
    const tab = activeTabId();
    const w = tab ? this.websByTab.get(tab) : null;
    if (!w) return;
    if (action === "toggleSource") {
      this.websByTab.set(tab, { ...w, source: !w.source });
      cx?.notify();
    } else if (action === "toggleFit") {
      this.websByTab.set(tab, { ...w, fit: w.fit === false });
      cx?.notify();
    } else if (action === "browser" && w.isLiveUrl && w.remoteMachine && w.localPort) {
      this.websByTab.set(tab, { ...w, browserDetached: true });
      host.detachForwardForBrowser(w.localPort).catch(() => {});
    }
    host.sendHtmlDock({ action }).catch(() => {});
  }

  syncDockedWeb(cx, { open = false } = {}) {
    const w = this.web;
    if (!w) return;
    const mtr = panelDockMetrics();
    if (!mtr.visible) {
      const key = "hidden";
      if (this.lastDockPayloadKey !== key && this.webLaunchedId) {
        this.lastDockPayloadKey = key;
        host.sendHtmlDock({ visible: false }).catch(() => {});
      }
      return;
    }
    const slot = this.webSlot;
    if (!slot || slot.width < 120 || slot.height < 120) return;

    const dock = {
      width: Math.round(slot.width),
      height: Math.round(slot.height),
      rightInset: Math.round(mtr.rightInset),
      bottomInset: Math.round(mtr.bottomInset),
      cornerRadius: Math.round(mtr.cornerRadius),
      visible: true,
    };
    const key = `${w.id}:${dock.width}x${dock.height}:${dock.rightInset},${dock.bottomInset}:${dock.cornerRadius}`;

    if (open || this.webLaunchedId !== w.id) {
      if (this.webLaunching) return;
      this.webLaunching = true;
      const targetId = w.id;
      this.lastDockPayloadKey = key;
      cx.spawn(async (cx) => {
        try {
          const ok = await host.openHtmlInteractiveWindow(w.localHtml, w.title || w.name, w.baseDir, {
            url: w.url || undefined,
            videoPath: w.localVideo || undefined,
            remoteMachine: w.remoteMachine ?? null,
            remoteRoot: w.remoteRoot ?? null,
            dock,
            waitReady: true,
            sleep: (ms) => cx.sleep(ms),
          });
          if (this.web?.id === targetId && ok) {
            this.webLaunchedId = targetId;
          }
        } finally {
          this.webLaunching = false;
        }
      });
      return;
    }

    if (this.lastDockPayloadKey === key) return;
    this.lastDockPayloadKey = key;
    const expectedId = w.id;
    host.sendHtmlDock(dock).then((ok) => {
      if (!ok && this.web?.id === expectedId && this.webLaunchedId === expectedId) {
        this.webLaunchedId = null;
        this.lastDockPayloadKey = null;
      }
    }).catch(() => {});
  }

  consumeRequestedWeb(cx = null) {
    const request = shared(m.OPEN_WEB_KEY);
    if (!request || typeof request !== "object") return false;
    if (request.layout !== shared("layout") || request.id === this.lastWebRequest) return false;
    this.lastWebRequest = request.id;
    setShared(m.OPEN_WEB_KEY, null);
    if (Date.now() - (request.time ?? 0) > m.REQUEST_TTL) return false;

    const targetTab = request.tab || activeTabId();
    const prev = targetTab ? this.websByTab.get(targetTab) : null;
    if (prev && prev.localPort !== request.localPort) {
      this.releaseForwardIfUnused(prev, targetTab);
    }
    this.clearFile();
    if (targetTab) {
      this.websByTab.set(targetTab, { ...request, tab: targetTab, source: false, fit: true });
      if (request.autoOpenedPanel) this.autoOpenedTabs.add(targetTab);
      this.lastActiveTab = targetTab;
    }
    this.webLaunchedId = null;
    this.lastDockPayloadKey = null;
    if (cx && this.webSlot) this.syncDockedWeb(cx, { open: true });
    return true;
  }

  // Consumes a preloaded `herdr-preview.open-code` request synchronously in `init` or a host task (never in `render`).
  consumeRequestedFile(cx = null) {
    const request = shared(m.OPEN_CODE_KEY);
    if (!request || typeof request !== "object") return false;
    const activeSpace = this.context?.space ?? spaces().find((s) => s.active)?.id;
    if (request.layout !== shared("layout") || (activeSpace && request.space !== activeSpace) || request.id === this.lastRequest) {
      return false;
    }
    this.lastRequest = request.id;
    setShared(m.OPEN_CODE_KEY, null);
    if (Date.now() - (request.time ?? 0) > m.REQUEST_TTL) return false;

    const pre = host.getPreloadedCode(request.id);
    const label = this.linkLabel(request);
    if (pre && typeof pre.text === "string") {
      this.applyLoadedCode(label, pre.text, request);
      return true;
    }
    if (cx) {
      this.openSidebarCode(label, cx, request);
      return true;
    }
    return false;
  }

  // Load-Before-Show when clicking a file inside the Files sidebar tree!
  onFileRowClick(relPath, cx) {
    if (!this.root) return;
    const absPath = under(this.root, relPath);
    const cat = m.fileCategory(absPath);

    // Images, Videos, Markdown, HTML, PDFs, Archives -> unified preview / external opener with Loading Pill!
    if (cat !== "code") {
      cx.spawn(async (cx) => {
        try {
          await host.openTarget(
            {
              kind: "file",
              machine: this.on ?? null,
              path: absPath,
              cwd: this.root,
              space: this.context?.space ?? null,
              tab: activeTabId(),
            },
            cx,
          );
        } catch (e) {
          notify({ title: `Couldn't open ${m.baseName(absPath)}`, body: host.message(e), level: "error" });
        }
      });
      return;
    }

    // Code/text file -> show Loading Pill first, read asynchronously, only switch to Editor once ready!
    this.openSidebarCode(relPath, cx, { path: absPath, on: this.on ?? null });
  }

  openSidebarCode(displayPath, cx, target = null) {
    const readToken = (this.fileRead = {});
    const context = this.context;
    const root = this.root;
    const on = target?.on ?? this.on ?? null;
    const absPath = target?.path ?? under(root, displayPath);
    const base = m.baseName(absPath);
    const loadId = host.beginLoad({
      name: base,
      stage: `Loading ${base}…`,
      machine: on,
    });
    const current = () => readToken === this.fileRead && (!context || this.current(context));

    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(absPath, { on });
        if (!current() || host.isCancelled(loadId)) return;
        if (text === null) {
          notify({ title: `Couldn't open ${base}`, body: "This file is no longer available or exceeds 1 MB.", level: "error" });
          return;
        }
        if (text.includes("\0")) {
          notify({ title: `Binary file: ${base}`, body: "No text preview available.", level: "warning" });
          return;
        }
        host.finishLoad(loadId);
        this.applyLoadedCode(displayPath, text, { ...target, path: absPath, on });
        cx.notify();
      } catch (e) {
        if (current() && !host.isCancelled(loadId)) {
          notify({ title: `Couldn't preview ${base}`, body: host.message(e), level: "error" });
        }
      } finally {
        host.finishLoad(loadId);
      }
    });
  }

  popOutCurrentFile() {
    if (!this.file || this.rawText == null) return;
    const absPath = this.fileTarget?.path ?? (this.root ? under(this.root, this.file) : this.file);
    const on = this.fileTarget?.on ?? this.on ?? null;
    const reqId = host.makeJobId();
    host.putPreloadedCode({
      id: reqId,
      path: absPath,
      on,
      text: this.rawText,
      line: this.fileTarget?.line ?? null,
      column: this.fileTarget?.column ?? null,
    });
    openOverlay({
      mod: host.MOD,
      kind: "window",
      key: host.CODE_KEY,
      width: 840,
      height: 680,
      props: {
        view: "code",
        preloadId: reqId,
        text: this.rawText.slice(0, 400_000),
        name: m.baseName(absPath),
        path: absPath,
        machine: on,
        line: this.fileTarget?.line ?? null,
        column: this.fileTarget?.column ?? null,
      },
    });
  }

  openCurrentExternally(cx) {
    if (!this.file) return;
    const absPath = this.fileTarget?.path ?? (this.root ? under(this.root, this.file) : this.file);
    const on = this.fileTarget?.on ?? this.on ?? null;
    cx.spawn(async () => {
      try {
        if (!(await host.openRemoteOrLocalInApp(on, absPath))) {
          notify({ title: `Couldn't open ${m.baseName(absPath)}`, body: "macOS couldn't open this file.", level: "error" });
        }
      } catch (e) {
        notify({ title: `Couldn't open ${m.baseName(absPath)}`, body: host.message(e), level: "error" });
      }
    });
  }

  revealCurrentFolder(cx) {
    const absPath = this.file
      ? (this.fileTarget?.path ?? (this.root ? under(this.root, this.file) : this.file))
      : this.root;
    if (!absPath) return;
    const on = this.file ? (this.fileTarget?.on ?? this.on ?? null) : (this.on ?? null);
    cx.spawn(async () => {
      try {
        if (!this.file && !on) {
          const ok = await host.openInApp(absPath);
          if (!ok) notify({ title: "Couldn't open folder", body: absPath, level: "error" });
          return;
        }
        const ok = await host.revealInFolder(null, { machine: on, remotePath: absPath });
        if (!ok) notify({ title: "Couldn't open containing folder", body: absPath, level: "error" });
      } catch (e) {
        notify({ title: "Couldn't open containing folder", body: host.message(e), level: "error" });
      }
    });
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absPath = this.root ? under(this.root, path) : null;
      const open = this.folders.has(path);
      const mark = absPath ? this.marks[absPath] : null;
      const fileIcon = entry.dir
        ? "folder"
        : m.isImage(entry.name)
          ? "image"
          : m.isVideo(entry.name)
            ? "video"
            : m.isMarkdown(entry.name)
              ? "markdown"
              : m.isHtml(entry.name)
                ? "html"
                : "file";

      let row = h_flex()
        .id(`file-${path}`)
        .h(28)
        .flex_none()
        .pl(8 + depth * 18)
        .pr(8)
        .gap(7)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => (entry.dir ? this.toggle(path, cx) : this.onFileRowClick(path, cx)));

      if (absPath && !m.hasControl(absPath)) {
        row = row.drag_paths([absPath], this.on ? { on: this.on } : undefined);
      }

      out.push(
        row
          .child(
            entry.dir
              ? svg(icon(`chevron-${open ? "down" : "right"}`)).size(12).flex_none().text_color(t.dim)
              : div().w(12).flex_none(),
          )
          .child(svg(icon(fileIcon)).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(entry.name))
          .when(Boolean(mark), (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked)
                .child(mark),
            ),
          ),
      );
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (!checking()) {
      this.handleTabSwitch(cx, { inRender: true });
      if (locKey() !== this.context?.key) this.refresh(cx);
      else this.refreshIfDue(cx);
      const pendingReq = shared(m.OPEN_CODE_KEY);
      if (pendingReq && pendingReq.id !== this.lastRequest && this.pendingReqTask !== pendingReq.id) {
        this.pendingReqTask = pendingReq.id;
        cx.spawn(async (cx) => {
          if (this.consumeRequestedFile(cx)) cx.notify();
        });
      }
      const pendingWeb = shared(m.OPEN_WEB_KEY);
      if (pendingWeb && pendingWeb.id !== this.lastWebRequest && this.pendingWebTask !== pendingWeb.id) {
        this.pendingWebTask = pendingWeb.id;
        cx.spawn(async (cx) => {
          if (this.consumeRequestedWeb(cx)) cx.notify();
        });
      }
    }

    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;

    if (this.web) {
      const w = this.web;
      const isLive = Boolean(w.isLiveUrl && w.url);
      const isVideo = Boolean(w.isVideo && w.localVideo);
      const isRemote = Boolean(w.remoteMachine);
      const originText = isRemote ? `远端 · ${w.remoteMachine}` : "本地";
      const portMapNote = isLive && w.remapped ? `→:${w.localPort}` : null;
      const urlTooltip = isLive
        ? `${w.originalUrl || w.url}${w.remapped ? `\nLocal tunnel: ${w.url}` : ""}`
        : (w.path || w.name);
      const kindIcon = isVideo ? "video" : isLive ? "forward" : "html";

      const hdrBtn = (id, ic, tip, onClick, active = false) =>
        h_flex()
          .id(id)
          .size(22)
          .rounded(5)
          .items_center()
          .justify_center()
          .flex_none()
          .cursor_pointer()
          .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!active, (el) => el.text_color(t.muted))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(tip)
          .accessibility_label(tip)
          .on_click((_e, cx) => onClick(cx))
          .child(svg(icon(ic)).size(13));

      return v_flex()
        .id("files")
        .size_full()
        .min_h(0)
        .overflow_hidden()
        .text_color(t.foreground)
        .text_size(13)
        .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
        .child(
          h_flex()
            .h(bare ? 32 : 42)
            .flex_none()
            .px(8)
            .gap(4)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .child(
              div()
                .id("web-back-files")
                .w(22)
                .h(22)
                .rounded(5)
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Back to Files")
                .on_click((_e, cx) => this.closeWeb(cx))
                .child("←"),
            )
            .child(svg(icon(kindIcon)).size(13.5).flex_none().text_color(isRemote ? t.accent : t.ansi2))
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(5)
                .items_center()
                .child(
                  div()
                    .flex_none()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .text_size(10.5)
                    .font_medium()
                    .text_color(isRemote ? t.accent : t.ansi2)
                    .whitespace_nowrap()
                    .tooltip(isRemote ? `Remote machine: ${w.remoteMachine}` : "Local (this Mac)")
                    .child(originText),
                )
                .child(
                  div()
                    .min_w(0)
                    .truncate()
                    .font_medium()
                    .text_size(12)
                    .tooltip(urlTooltip)
                    .child(w.name),
                )
                .when(Boolean(portMapNote), (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .whitespace_nowrap()
                      .tooltip(`Local tunnel port: ${w.localPort}`)
                      .child(portMapNote),
                  ),
                ),
            )
            .when(isLive, (el) =>
              el
                .child(hdrBtn("web-nav-back", "prev", "Back", (cx) => this.webAction("back", cx)))
                .child(hdrBtn("web-nav-fwd", "next", "Forward", (cx) => this.webAction("forward", cx))),
            )
            .child(hdrBtn("web-reload", "refresh", isVideo ? "Restart video" : "Reload page", (cx) => this.webAction("reload", cx)))
            .when(!isVideo, (el) =>
              el.child(
                hdrBtn(
                  "web-fit",
                  "fit",
                  w.fit !== false ? "Aspect-fit scaling ON (click for 1:1)" : "1:1 scale (click for Aspect-fit)",
                  (cx) => this.webAction("toggleFit", cx),
                  w.fit !== false,
                ),
              ),
            )
            .when(!isLive && !isVideo, (el) =>
              el.child(
                hdrBtn(
                  "web-source",
                  w.source ? "eye" : "code",
                  w.source ? "Show rendered preview" : "View HTML source",
                  (cx) => this.webAction("toggleSource", cx),
                  w.source,
                ),
              ),
            )
            .when(!isLive, (el) =>
              el.child(
                hdrBtn(
                  "web-folder",
                  "folder",
                  w.remoteMachine ? "Open cached folder in Finder" : "Open containing folder in Finder",
                  (cx) => this.webAction("folder", cx),
                ),
              ),
            )
            .child(hdrBtn("web-float", "window", "Pop out to floating window", (cx) => this.floatWeb(cx)))
            .child(
              hdrBtn(
                "web-browser",
                "external",
                isVideo ? "Open in default video app" : "Open in system browser",
                (cx) => this.webAction("browser", cx),
              ),
            )
            .child(hdrBtn("web-close", "x", isVideo ? "Close video preview" : "Close web preview", (cx) => this.closeWeb(cx, { hidePanel: true }))),
        )
        .child(
          v_flex()
            .id("hp-web-slot")
            .flex_1()
            .min_h(0)
            .w_full()
            .bg(t.background)
            .items_center()
            .justify_center()
            .gap(8)
            .on_size_change((size, cx) => {
              if (!this.webSlot || Math.abs(this.webSlot.width - size.width) > 0.5 || Math.abs(this.webSlot.height - size.height) > 0.5) {
                this.webSlot = size;
              }
              this.syncDockedWeb(cx, { open: this.webLaunchedId !== this.web?.id });
            })
            .child(div().text_size(12).text_color(t.dim).child(`${isVideo ? "Video Player" : "Live WebView"} · ${w.name}`))
            .child(
              h_flex()
                .id("hp-web-float-fallback")
                .px(10)
                .h(26)
                .gap(5)
                .rounded(6)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .items_center()
                .cursor_pointer()
                .text_size(11.5)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.floatWeb(cx))
                .child(svg(icon("window")).size(12.5))
                .child(div().child("Pop out window")),
            ),
        );
    }

    return v_flex()
      .id("files")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(
        h_flex()
          .h(bare ? 32 : 42)
          .flex_none()
          .px(12)
          .gap(6)
          .items_center()
          .when(bare, (el) => el.text_size(12.5))
          .when(!bare, (el) => el.border_b(1).border_color(t.border))
          .when(Boolean(this.file), (el) =>
            el.child(
              div()
                .id("files-back")
                .w(22)
                .h(22)
                .rounded(5)
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Back to file tree")
                .on_click((_e, cx) => {
                  this.clearFile();
                  cx.notify();
                })
                .child("←"),
            ),
          )
          .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_right()
              .text_size(bare ? 12 : 12)
              .text_color(t.dim)
              .tooltip(this.file ?? this.root ?? "")
              .child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""),
          )
          .when(!this.file && !this.on && Boolean(this.root), (el) =>
            el.child(
              h_flex()
                .id("files-open-root")
                .size(22)
                .rounded(5)
                .items_center()
                .justify_center()
                .flex_none()
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Open folder in Finder")
                .accessibility_label("Open folder in Finder")
                .on_click((_e, cx) => this.revealCurrentFolder(cx))
                .child(svg(icon("folder")).size(13)),
            ),
          )
          .when(Boolean(this.file), (el) =>
            el
              .child(
                h_flex()
                  .id("files-popout")
                  .size(22)
                  .rounded(5)
                  .items_center()
                  .justify_center()
                  .flex_none()
                  .cursor_pointer()
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Open in floating window")
                  .accessibility_label("Open in floating window")
                  .on_click(() => this.popOutCurrentFile())
                  .child(svg(icon("window")).size(13)),
              )
              .child(
                h_flex()
                  .id("files-reveal")
                  .size(22)
                  .rounded(5)
                  .items_center()
                  .justify_center()
                  .flex_none()
                  .cursor_pointer()
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip((this.fileTarget?.on ?? this.on) ? "Open cached folder in Finder" : "Open containing folder in Finder")
                  .accessibility_label("Open containing folder in Finder")
                  .on_click((_e, cx) => this.revealCurrentFolder(cx))
                  .child(svg(icon("folder")).size(13)),
              )
              .child(
                h_flex()
                  .id("files-open-ext")
                  .size(22)
                  .rounded(5)
                  .items_center()
                  .justify_center()
                  .flex_none()
                  .cursor_pointer()
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Open in default app")
                  .accessibility_label("Open in default app")
                  .on_click((_e, cx) => this.openCurrentExternally(cx))
                  .child(svg(icon("external")).size(13)),
              ),
          ),
      )
      .when(!this.file, (el) =>
        el.child(
          v_flex()
            .id("files-tree")
            .flex_1()
            .min_h(0)
            .overflow_y_scrollbar()
            .p(6)
            .children(this.rows("", 0, [], t))
            .when(Boolean(this.error) || !this.entries.get("")?.length, (tree) =>
              tree.child(
                div()
                  .p(8)
                  .text_size(12)
                  .text_color(t.dim)
                  .child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder")),
              ),
            )
            .when(this.limited, (tree) =>
              tree.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")),
            ),
        ),
      )
      .when(Boolean(this.file), (el) =>
        el.child(
          this.code
            ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
            : div().p(12).text_color(t.dim).child(this.fileError || "Unable to preview file"),
        ),
      );
  }
}
