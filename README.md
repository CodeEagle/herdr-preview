# Herdr Preview

A unified, fast, **Load-Before-Show** file and web preview mod for the [Herdr](https://herdr.dev) desktop app — consolidating and extending [herdr-remote-open](https://github.com/jeffarese/herdr-remote-open), [herdr-file-jump](https://github.com/hpeng526/herdr-file-jump), and Herdr's built-in `files` panel into a single mod that handles **both local and remote terminals**.

![Herdr Preview](preview.png)

## Features

- **Unified Local & Remote `Cmd+Click`**: Intercepts file paths (`path`, `path:line:col`, `path#L5-L12`, `~/...`, `file://`, `sandbox:/`) and both local & remote `localhost` / `127.0.0.1` / `[::1]` dev-server URLs directly in the right-sidebar WebView (with clear **Local / Remote** badges and automatic SSH port forwarding + collision-free port remapping for remote services; OAuth sign-in callbacks open in your system browser).
- **Zero-Latency Loading Pill**: Shows a bottom-center floating spinner pill with stage progress, machine badge, and one-click cancel (`×`) immediately on click, opening the preview only once content and assets are ready.
- **SHA-256 Content-Hash Cache & Native Binary Streaming**: Probes remote files and relative assets in a single SSH round-trip (`openssl`/`sha256sum`), serves unchanged files directly from `cache/by-hash/` and `cache/bundles/`, and streams large remote media/files natively over `hc exec` (with `scp` fallback) with zero QuickJS Base64/RAM overhead.
- **Native Video Preview (Local & Remote)**: Streams `.mp4`, `.mov`, `.webm`, `.m4v`, `.ogv`, and `.mkv` (up to 250 MB) in the docked right-sidebar player or floating always-on-top window via HTTP `206 Partial Content` Range streaming — zero-copy for local files, hash-cached for remote files, with keyboard playback/seek/speed/loop controls (`Space`, `←/→`, `J/L`, `M`, `[/]`, `0–9`), Finder reveal, and one-click `Open App ↗` fallback for exotic codecs.
- **Markdown with Inline Images & Interactive Image Zoom**: Splits Markdown into selectable `TextView.markdown` blocks and native GPUI image cards supporting `![alt](src)`, `<img ...>`, ````carousel` blocks, and **regular image links** (`[shot.png](file:///...)`, `sandbox:/...`, `<a href="...png">`, relative paths, `~/`, `http(s)://`, `data:` URIs) rendered right below their paragraph, bullet item, or table in a responsive 1- or 2-column grid without breaking prose or tables; includes `Preview | Source` toggle and an image viewer with trackpad pinch-to-zoom, `⌘/Ctrl+Scroll` zoom, `1:1` / `Fit`, and double-click zoom.
- **Docked Right-Sidebar & Floating HTML WebView (macOS)**: Compiles a zero-dependency native Swift `WKWebView` helper (`HerdrPreview.app`) with an ephemeral `127.0.0.1` HTTP server (supporting HTTP `206` Range requests and on-demand remote asset proxying) so CSS, ES modules, JS, Canvas/WebGL, and WASM work natively. Scoped per Tab, docks directly into Herdr's right sidebar (Codex-style, with automatic aspect-fit scaling and live window tracking), and switches seamlessly between **Docked** and **Floating Always-on-Top** modes with zero page reload. Includes a 3-mode (`Preview | Reader | Source`) GPUI overlay fallback.
- **Reveal Containing Folder (`Folder` / `⇧⌘R`)**: Open the file's containing folder in Finder from every viewer (HTML window, Image, Markdown, Code, and Files sidebar — reveals the source file for local paths and the cached bundle/file for remote paths).
- **Files Sidebar, Gallery, Right-Click Menu, Codex Links & SSH Forwards**: Full directory browser with Git status marks and drag-and-drop, terminal file gallery, terminal right-click recent files menu, Codex reply link picker, `remote-open.*` label compatibility, and automatic SSH port forwarding.

## Quick Install

### Option 1: Ask your agent in Herdr (recommended)

```text
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/CodeEagle/herdr-preview
```

### Option 2: Run the install script (macOS)

```sh
git clone https://github.com/CodeEagle/herdr-preview.git
cd herdr-preview
./install.sh
```

`install.sh` will:
1. Copy `mods/herdr-preview` into `~/.config/herdr-app/mods/herdr-preview`
2. Pre-compile `html-render.swift` into `~/.config/herdr-app/data/herdr-preview/bin/html-render` (if `swiftc` is available)
3. Run unit tests and `herdr-app check`
4. Print the layout snippet (or wire your personal layout with `--layout <name>`)

### Manual Layout Wiring

In a **personal cloned layout** under `~/.config/herdr-app/layouts/<your-layout>.json` (see [examples/layout-wiring.json](examples/layout-wiring.json)):

1. Point the `files` block inside `panel-body` to `herdr-preview`:
   ```json
   { "id": "files", "type": "block", "content": { "mod": "herdr-preview", "props": { "bare": true, "view": "files" } } }
   ```
2. Add the bottom-center floating watcher block to root `floating`:
   ```json
   { "id": "herdr-preview", "edge": "bottom", "align": "center", "margin": 12, "content": { "mod": "herdr-preview" } }
   ```
3. Set root `"terminal_menu": "herdr-preview"` and `"link_handlers": ["herdr-preview"]`.

## Development & Verification

```sh
npm test
herdr-app check mods/herdr-preview
```

## Requirements

- [Herdr Desktop App](https://herdr.dev) (v0.1.20+) and `herdr-core` (`hc`)
- macOS with Xcode Command Line Tools (`swiftc`) for live `WKWebView` HTML rendering (gracefully falls back to Reader/Source modes without `swiftc`)
- Node.js 20+ (only for running unit tests)

## License & Attribution

Licensed under the **Apache License 2.0** (see [LICENSE](LICENSE)).

Integrates and builds upon open-source work from `herdrdev/herdr-app` (Apache-2.0), `hpeng526/herdr-file-jump` (Apache-2.0), `jeffarese/herdr-remote-open` (MIT), and Lucide Icons (ISC/MIT). See [NOTICE](NOTICE) for full attributions and license texts.
