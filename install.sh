#!/usr/bin/env bash
set -euo pipefail

HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_MOD="$SCRIPT_DIR/mods/herdr-preview"
DST_MOD="$HERDR_HOME/mods/herdr-preview"
DATA_DIR="$HERDR_HOME/data/herdr-preview"

LAYOUT_NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --layout)
      LAYOUT_NAME="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: ./install.sh [--layout <personal-layout-name>]"
      echo ""
      echo "Installs mods/herdr-preview into \$HERDR_APP_HOME (default ~/.config/herdr-app),"
      echo "compiles the native macOS html-render helper, and runs herdr-app check."
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

echo "Installing herdr-preview into $DST_MOD ..."
mkdir -p "$DST_MOD/tests" "$DATA_DIR/bin"

for f in mod.json main.js link.js host.js model.js views.js files.js markdown.js html.js codex.js html-render.swift LICENSE NOTICE; do
  cp "$SRC_MOD/$f" "$DST_MOD/$f"
done
cp "$SRC_MOD/"*.svg "$DST_MOD/"
cp "$SRC_MOD/tests/"*.test.mjs "$DST_MOD/tests/"

if [[ "$(uname -s)" == "Darwin" ]] && command -v swiftc >/dev/null 2>&1; then
  echo "Compiling native WebKit helper (html-render & HerdrPreview.app)..."
  pkill -f "data/herdr-preview/bin/.*html-render" 2>/dev/null || true
  rm -f "$DATA_DIR/html-window.ctrl" "$DATA_DIR/html-window.pid"
  swiftc -O "$DST_MOD/html-render.swift" -o "$DATA_DIR/bin/html-render.tmp"
  mv -f "$DATA_DIR/bin/html-render.tmp" "$DATA_DIR/bin/html-render"
  APP_DIR="$DATA_DIR/bin/HerdrPreview.app/Contents"
  mkdir -p "$APP_DIR/MacOS"
  cat > "$APP_DIR/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>html-render</string>
  <key>CFBundleIdentifier</key><string>dev.herdr.preview</string>
  <key>CFBundleName</key><string>Herdr Preview</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.1.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
  rm -f "$APP_DIR/MacOS/html-render"
  cp "$DATA_DIR/bin/html-render" "$APP_DIR/MacOS/html-render"
  /usr/bin/codesign --force --sign - "$DATA_DIR/bin/HerdrPreview.app" >/dev/null 2>&1 || true
else
  echo "Skipping native html-render compilation (macOS swiftc not found; Reader/Source fallback will be used)."
fi

touch "$DST_MOD/main.js" "$DST_MOD/link.js"

if command -v node >/dev/null 2>&1; then
  echo "Running unit tests..."
  node --test "$DST_MOD/tests/"*.test.mjs
fi

HERDR_BIN="$(command -v herdr-app || echo "$HOME/.local/bin/herdr-app")"
if [[ -x "$HERDR_BIN" ]]; then
  echo "Checking mod with herdr-app check..."
  "$HERDR_BIN" check "$DST_MOD"
fi

if [[ -n "$LAYOUT_NAME" ]]; then
  LAYOUT_FILE="$HERDR_HOME/layouts/$LAYOUT_NAME.json"
  if [[ "$LAYOUT_NAME" == "main" || "$LAYOUT_NAME" == "terminals" || "$LAYOUT_NAME" == "win98" ]]; then
    echo "Refusing to edit shipped layout '$LAYOUT_NAME'. Clone it first:" >&2
    echo "  herdr-app do layout.clone '{\"name\":\"$LAYOUT_NAME\",\"as\":\"${LAYOUT_NAME}-preview\"}'" >&2
    exit 1
  fi
  if [[ ! -f "$LAYOUT_FILE" ]]; then
    echo "Layout file not found: $LAYOUT_FILE" >&2
    exit 1
  fi
  cp "$LAYOUT_FILE" "${LAYOUT_FILE}.bak-$(date +%Y%m%d%H%M%S)"
  node --input-type=commonjs - "$LAYOUT_FILE" <<'NODE'
const fs = require("fs");
const file = process.argv[2];
const doc = JSON.parse(fs.readFileSync(file, "utf8"));

function updateFilesBlock(node) {
  if (!node || typeof node !== "object") return;
  if (node.id === "files" && node.type === "block") {
    const prevProps = (node.content && node.content.props) || {};
    node.content = { mod: "herdr-preview", props: { ...prevProps, view: "files" } };
  }
  if (Array.isArray(node.children)) node.children.forEach(updateFilesBlock);
}
updateFilesBlock(doc.root || doc);

doc.floating = Array.isArray(doc.floating)
  ? doc.floating.filter((f) => f?.id !== "remote-open" && f?.id !== "herdr-preview")
  : [];
doc.floating.push({
  id: "herdr-preview",
  edge: "bottom",
  align: "center",
  margin: 12,
  content: { mod: "herdr-preview" },
});
doc.terminal_menu = "herdr-preview";
const handlers = Array.isArray(doc.link_handlers)
  ? doc.link_handlers.filter((h) => h !== "remote-open" && h !== "herdr-file-jump" && h !== "herdr-preview")
  : [];
doc.link_handlers = ["herdr-preview", ...handlers];

fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
console.log("Wired herdr-preview into", file);
NODE
else
  echo ""
  echo "Done! Next, wire herdr-preview into a personal cloned layout:"
  echo "  herdr-app do layout.clone '{\"name\":\"main\",\"as\":\"main-preview\"}'"
  echo "  ./install.sh --layout main-preview"
fi
