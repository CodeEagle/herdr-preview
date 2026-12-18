// Modified from jeffarese/herdr-remote-open (MIT). See NOTICE.
// Fullscreen Codex draws file links itself. The terminal gets the caption, but no
// OSC 8 destination. Only on "Codex links…" look up the visible captions, on the
// machine running Codex. Keep the screen, replies and session index on that machine.

export const CODEX_LINKS = String.raw`
import json, os, re, shutil, sqlite3, subprocess, sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

terminal, cwd, resume = sys.argv[1:]
home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
hc = shutil.which("hc") or str(Path.home() / ".local/bin/hc")
screen = subprocess.check_output([hc, "read", terminal], timeout=4).decode("utf-8", "replace")
visible = " ".join(screen.split())

def sessions():
    db = max(home.glob("state_[0-9]*.sqlite"), key=lambda f: f.stat().st_mtime)
    con = sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
    sql = "SELECT rollout_path FROM threads WHERE archived=0 AND cwd=? AND source IN ('cli','vscode')"
    args = [cwd]
    if resume:
        sql += " AND id=?"
        args.append(resume)
    root = (home / "sessions").resolve()
    for (name,) in con.execute(sql + " ORDER BY updated_at DESC LIMIT 12", args):
        path = Path(name).resolve()
        if root in path.parents and path.name.startswith("rollout-") and path.suffix == ".jsonl":
            yield path

def answers(path):
    with path.open("rb") as f:
        size = f.seek(0, 2)
        limit = 4 * 1024 * 1024
        f.seek(max(0, size - limit))
        lines = f.read(limit).splitlines()
        if size > limit:
            lines = lines[1:]
    for line in reversed(lines):
        if b'"task_complete"' not in line and b'"final_answer"' not in line:
            continue
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        p = row.get("payload") or {}
        if row.get("type") == "event_msg" and p.get("type") == "task_complete":
            yield p.get("last_agent_message") or ""
        elif row.get("type") == "response_item" and p.get("role") == "assistant" and p.get("phase") == "final_answer":
            yield "".join(c.get("text", "") for c in p.get("content", []) if c.get("type") == "output_text")

link = re.compile(r'\[([^\[\]\n]{1,200})\]\(\s*(?:<([^<>\n]{1,4096})>|([^\s()]+(?:\([^()\n]*\)[^\s()]*)*))\s*\)|:codex-file-citation\{path="([^"\n]{1,4096})"')
def matches(answer):
    for m in link.finditer(answer):
        caption, quoted, bare, citation = m.groups()
        path = citation or quoted or bare
        label = " ".join((caption or os.path.basename(path)).strip("*").split())
        if not label or label not in visible or len(path) > 4096:
            continue
        if not re.search(r"(?<!\w)" + re.escape(label) + r"(?!\w)", visible):
            continue
        if re.match(r"^[a-z][a-z0-9+.-]*:", path, re.I) and not path.lower().startswith("file://"):
            continue
        yield label, path

best = set()
score = 0
for path in sessions():
    try:
        for answer in answers(path):
            found = tuple(dict.fromkeys(matches(answer)))[:32]
            hits = len({label for label, _ in found})
            if hits > score:
                score, best = hits, set()
            if found and hits == score:
                best.add(found)
    except OSError:
        continue

def target(label, raw):
    try:
        name = raw
        if raw.lower().startswith("file://"):
            uri = urlsplit(raw)
            if uri.netloc.lower() not in ("", "localhost"):
                return label, raw
            name = uri.path
        name = unquote(name)
        if name.startswith("~/"):
            name = os.path.expanduser(name)
        path = os.path.normpath(os.path.join(cwd, name))
        if os.path.isdir(path):
            return label, Path(path).as_uri(), True
    except (OSError, ValueError):
        pass
    return label, raw

if len(best) == 1:
    print(json.dumps([target(*item) for item in best.pop()]))
else:
    print(json.dumps(None if best else []))
`;

// Only direct, non-hidden viewable files (images, Markdown, HTML).
export const CODEX_FOLDER = String.raw`
import json, os, sys
folder, limit, *extensions = sys.argv[1:]
names = []
with os.scandir(folder) as entries:
    for entry in entries:
        name = entry.name
        if name.startswith(".") or os.path.splitext(name)[1].lower()[1:] not in extensions:
            continue
        if entry.is_file(follow_symlinks=False):
            names.append(name)
            if len(names) > int(limit):
                break
print(json.dumps(sorted(names, key=str.casefold)))
`;
