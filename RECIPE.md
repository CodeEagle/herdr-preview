# Herdr Preview

Cmd-click any local or remote file path, line coordinate, `file://`, `sandbox:/`, or remote `localhost` URL in a Herdr terminal to preview it with an immediate bottom-center loading pill, SHA-256 content-hash caching, inline Markdown images, live interactive macOS WebKit HTML windows, a unified Files sidebar, terminal gallery, Codex link picker, and Finder folder reveal.

![Herdr Preview](preview.png)

## What you see

- **Bottom-center floating bar (`herdr-preview`, no props):** invisible (`hp-idle`) when idle. While loading a file or forwarding a port, shows a 26 px pill (`hp-loading-pill`) with an accent 13 px spinning ring (`spinner.svg`, `.spin(750)`), a truncated 11.5 px stage label (`Loading index.html…`, `Fetching images (2/4)…`), an optional 10.5 px machine badge on `surface`, a `+N` counter when multiple loads overlap, and an 18×18 cancel `×` button. Active SSH port forwards appear beside it as a 26 px chip (`:5173 devbox` or `N forwards`) with `forward.svg` in `accent`.
- **Floating Image viewer (`view: "image"`):** 36 px title bar with `image.svg`, filename, dimmed metadata (`machine · W×H · i of N`), optional `←`/`→` buttons for multi-image sets, `1:1`/Fit toggle, Copy, Save to Downloads, Gallery shortcut, Reveal in Finder (`folder.svg`), Open in default app (`external.svg`), and Close (`×`), over a `canvas` body that scales to fit or scrolls at 1:1.
- **Floating Markdown viewer (`view: "markdown"`):** 820×700 window with a 36 px bar containing `Preview | Source` segmented mode switcher, Copy Markdown, Save, Gallery, Reveal in Finder, Open externally, and Close. Preview renders selectable `TextView.markdown` sections interleaved with native GPUI `image()` cards (each showing alt/filename, dimensions, optional link badge, and click-to-inspect in the Image viewer). Source switches to a read-only syntax-highlighted `Editor`.
- **Docked Right-Sidebar & Floating HTML WebView (`html-render --window`) + fallback overlay (`view: "html"`):** when the layout includes a right `panel`, HTML opens docked flush inside Herdr's right sidebar beneath a native 32 px Herdr header (`← Files`, filename, `↻`, `Source`, `Folder`, `Float ↗`, `Browser ↗`, `×`), tracking Herdr window movement/resize via `CGWindowListCopyWindowInfo` and z-ordering directly above Herdr (`order(.above, relativeTo:)`). Clicking `Float ↗` (or opening without a Files panel) re-parents the same live `WKWebView` with zero reload into a 1120×760 floating (`NSWindow.Level.floating`) window with toolbar (`←`, `→`, `↻`, title, `− 100% +`, `Dock ⇤`, `Pin`, `Source`, `Folder`, `Browser ↗`). Fallback overlay opens a 920×720 GPUI window with `Preview | Reader | Source` tabs.
- **Files sidebar (`view: "files"`) & floating Code viewer (`view: "code"`):** integrates Herdr's directory tree (`bare: true` 32 px header or 42 px card header), 28 px file rows with Git status marks (`A`/`M`/`D`/`U`), terminal path drag-and-drop, inline read-only code preview with line/column selection, pop-out floating code window (840×680), and Finder folder reveal.
- **Terminal right-click menu (`tab: "pane"`), Codex links (`view: "codex"`), Gallery (`view: "gallery"`), and Forwards popup (`view: "forwards"`):** right-click lists up to 5 recently printed viewable files (images, Markdown, HTML), `Codex links…`, `All files…`, and standard pane actions; Gallery shows an 884×620 thumbnail grid with lazy 4-lane preview generation; Forwards popup lists and stops active SSH tunnels.

## How it behaves

- **Load-Before-Show Cmd+Click (local and remote):** clicking a file path (`path`, `path:line`, `path:line:col`, `path#L5-L12`, `file://`, `sandbox:/`, or `~/...`) immediately raises the bottom-center loading pill via `shared()` (`herdr-preview.loading` + `herdr-preview.wake`) and hands the job over to the persistent floating watcher via `herdr-preview.jobs` (< 16 ms handoff; falls back directly in `link.js` if no watcher is mounted). Cancel `×` aborts in-flight work before any viewer opens. Local directory clicks return `"pass"` so Herdr opens them natively.
- **SHA-256 content-hash caching:** remote files and assets are probed in a single round-trip (`PROBE_OR_FETCH` / `PROBE_BATCH`) using `sha256sum`, `openssl dgst -sha256 -r`, `/sbin/md5`, or `shasum`. Unchanged files hit `data/herdr-preview/cache/by-hash/` and `cache/bundles/<pathHash>/.herdr-manifest.json` with zero re-download and zero QuickJS UTF-8 decoding; changed files download atomically and update the manifest. Unused entries expire after 3 days via mtime LRU sweep.
- **Markdown images:** fenced code blocks and inline backticks are skipped; standard Markdown images, HTML `<img>`, linked images, reference definitions, relative paths, `~/`, `file://`, `http(s)://`, and `data:` URIs are fetched concurrently (up to 4 lanes, max 24 images, 15 s total budget) and rendered as clickable native image cards.
- **Warm interactive HTML daemon:** `html-render` stays warm in the background for 10 minutes after closing (`Esc` / `⌘W` hides instead of tearing down WebKit, guarded against macOS App Nap via `ProcessInfo.beginActivity`). Subsequent HTML opens send a local TCP `POST /__herdr_open__` over `net.connect("127.0.0.1", port)` in < 5 ms. Uncached relative assets for remote HTML are fetched on demand through `hc exec --on <machine>`.
- **Reveal containing folder:** clicking `Folder` (or pressing `⇧⌘R` in the HTML window) opens Finder selecting the source file for local files, or the local cached copy / bundle directory for remote files.
- **Remote `herdr-open` compatibility & SSH port forwarding:** watches `remote-open.req.*` terminal labels so remote scripts running `herdr-open` open seamlessly on the active Mac, and forwards remote `localhost` / `127.0.0.1` / `::1` web links (including OAuth redirect callbacks) over SSH control sockets with automatic 5-minute idle cleanup.
- **Keyboard shortcuts inside overlays:** every popped-up overlay takes keyboard focus immediately and binds `HerdrPreviewOverlay` context actions so `Esc` and `⌘W` (macOS) / `Ctrl+W` (Windows & Linux) close the overlay without closing the underlying Herdr tab; `←`/`→` or mouse back/forward buttons step through images in Image viewer and Gallery; `Space`/`F` toggles Fit/1:1; `R` refreshes Gallery; `⌘+`/`⌘-`/`⌘0`/`⌘R`/`⇧⌘R`/`⌘W`/`Esc` control zoom, reload, Finder reveal, and close in `html-render`.

## Built from

- `mods/herdr-preview/` contains:
  - `mod.json`: `place: "none"`, link handler rules for all file paths and remote loopback / `file:` / `sandbox:` URLs, and 3 palette commands (`mod.open` for forwards, `herdr-preview.gallery`, `herdr-preview.codex`).
  - `main.js`: default-exported `View` multiplexed by `props()` across `watcher`, `files`, `viewer` (image), `markdown`, `html`, `code`, `gallery`, `codex`, `menu`, and `forwards`.
  - `link.js`: `handleLink(click)` handler for both local (`machine === null`) and remote (`machine !== null`) terminals; enqueues jobs into `shared("herdr-preview.jobs")` when the watcher is alive (`herdr-preview.watcher-beat`).
  - `host.js`: SHA-256 single-RTT remote probe/fetch, hash & bundle cache management, persisted remote `$HOME` cache, concurrent Markdown image hydration, `swiftc` on-demand compilation and in-process `net.connect` control for `html-render`, SSH control-socket port forwarding, Finder reveal (`open -R`), terminal scan, and `perf.log` telemetry.
  - `model.js`, `markdown.js`, `html.js`, `codex.js`: pure parsing, routing, URI/coordinate extraction, wrapped `sandbox:/` recovery, Markdown segmentation, HTML asset/Reader extraction, and Codex reply link scripts.
  - `views.js` & `files.js`: GPUI view builders (`gpui-kit`, `gpui-base`) and Files sidebar controller (`watchFolder`, `drag_paths`, `EditorState`, `TextView.markdown`, `TextView.html`, `image`, `svg`).
  - `html-render.swift`: zero-dependency macOS Cocoa + `WKWebView` + ephemeral `127.0.0.1` HTTP server binary supporting `--window` (warm reusable live viewer) and `--snapshot` (rAF-pumped PNG capture).
  - `*.svg` (20 Lucide/custom monochrome icons) and `tests/{model,markdown,html}.test.mjs`.
- **Herdr APIs & host programs used:** `exec`, `hc`, `readTextFile`, `watchFolder`, `openOverlay`, `closeOverlay`, `notify`, `run`, `shared`/`setShared`, `terminals`, `panes`, `spaces`, `focused`, `layout`, `settings`, `theme`, `keys`, `placement`, `window`, `terminalRows`, `fs/promises`, `net`. Runs `/usr/bin/swiftc` (first-time HTML helper build), `/usr/bin/open`, `/usr/bin/ssh`, `/usr/bin/scp`, `/usr/bin/curl`, `/usr/bin/sips`, `/usr/bin/xattr`, `/usr/bin/osascript`, `/usr/sbin/netstat`, `/usr/sbin/ioreg`, `git`, `python3` (Codex links/folder scan), and remote `/bin/sh` (`wc`, `openssl`/`sha256sum`/`shasum`, `base64`).

## Watch out

- **Personal layout wiring (no `layouts/` folder in this mod package):** copy `mods/herdr-preview/` into `~/.config/herdr-app/mods/herdr-preview/`. In a **personal cloned layout** (never edit shipped `main.json` directly), wire:
  - `panel-body` → `files` block: `"content": { "mod": "herdr-preview", "props": { "bare": true, "view": "files" } }`
  - root `floating`: `{ "id": "herdr-preview", "edge": "bottom", "align": "center", "margin": 12, "content": { "mod": "herdr-preview" } }`
  - root `"terminal_menu": "herdr-preview"`
  - root `"link_handlers": ["herdr-preview"]`
  See `examples/layout-wiring.json` or run `./install.sh`.
- **Cross-isolate handoff uses `shared()`, not `localStorage`:** Herdr runs `link.js` in a separate isolate from `main.js` and does not live-sync `localStorage` across them. Always queue clicks through `shared("herdr-preview.jobs")`; `localStorage` is kept only as a legacy fallback.
- **QuickJS performance & Herdr `fs/promises`:** Herdr runs mods in QuickJS without a JIT and exposes `fs.exists` (not `fs.stat`). Never decode megabyte files in a JS loop — use native `fs.readFile(path, "utf8")` or `needBytes: false` on cache hits.
- **macOS requirement for HTML live preview:** `html-render.swift` compiles via `/usr/bin/swiftc` (Xcode Command Line Tools) on macOS. If `swiftc` is unavailable, HTML preview gracefully falls back to the built-in Reader and Source modes.
- **Limits:** max file transfer 100 MB (5 MB inline over `hc`, larger via `scp`), Markdown max 2 MB with up to 24 inline images, HTML max 4 MB, code preview up to 400,000 chars (2 MB max read), file tree capped at 500 entries/folder and 5,000 total, gallery capped at 500 items across 10,000 history lines.

## Done when

- `node --test mods/herdr-preview/tests/*.test.mjs` passes all 12 unit tests.
- `herdr-app check ~/.config/herdr-app/mods/herdr-preview` exits 0 (`check passed`).
- Cmd-clicking a local or remote Markdown file shows the bottom-center loading pill immediately and opens the floating Markdown viewer with inline images rendered as clickable cards.
- Cmd-clicking a local or remote HTML file opens the interactive `WKWebView` window with working Canvas/JS/CSS, closes cleanly with `Esc`/`⌘W`, reopens in < 200 ms on remote SHA-256 cache hit, and reveals the containing folder via `Folder` (`⇧⌘R`).
- Cmd-clicking a `path:line:col` or `sandbox:/...#L10` link opens the file in the Files sidebar (or floating Code viewer) scrolled to the target line.
- Cmd-clicking a remote `http://localhost:<port>` link forwards the port over SSH, displays the forwards chip in the floating bar, and opens the URL in the browser.
