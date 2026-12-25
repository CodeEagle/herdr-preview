import test from "node:test";
import assert from "node:assert/strict";
import * as m from "../model.js";

const extHttps = (host, path) => ["https:", "", host, path].join("/");

test("protocol keys retain remote-open.* prefixes for remote herdr-open compatibility", () => {
  assert.equal(m.PREFIX, "remote-open.");
  assert.equal(m.reqKey("abc123"), "remote-open.req.abc123");
  assert.equal(m.ackKey("abc123"), "remote-open.ack.abc123");
  assert.equal(m.bidKey("abc123", "mac-a1b2c3"), "remote-open.bid.abc123.mac-a1b2c3");

  const labels = {
    "remote-open.req.deadbeef": JSON.stringify({ v: 1, id: "deadbeef", t: 100, arg: "docs/README.md", cwd: "/srv/app" }),
    "remote-open.bid.deadbeef.mac-1": "1000",
    "remote-open.bid.deadbeef.mac-2": "2500",
    "remote-open.ack.deadbeef": "mac-2",
  };
  const reqs = m.requestsIn(labels);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].id, "deadbeef");
  assert.equal(m.winner(m.bidsFor(labels, "deadbeef")), "mac-2");
  assert.equal(m.ackOf(labels, "deadbeef"), "mac-2");
});

test("fileCategory routes Image, Video, Markdown, HTML, Document, Download, and Code", () => {
  assert.equal(m.fileCategory("/tmp/shot.PNG"), "image");
  assert.equal(m.fileCategory("/tmp/diagram.svg"), "image");
  assert.equal(m.fileCategory("/tmp/demo.mp4"), "video");
  assert.equal(m.fileCategory("/tmp/recording.MOV"), "video");
  assert.equal(m.fileCategory("/tmp/clip.webm"), "video");
  assert.equal(m.fileCategory("/tmp/movie.m4v"), "video");
  assert.equal(m.fileCategory("/tmp/movie.mkv"), "video");
  assert.equal(m.fileCategory("/tmp/README.md"), "markdown");
  assert.equal(m.fileCategory("/tmp/guide.markdown"), "markdown");
  assert.equal(m.fileCategory("/tmp/index.html"), "html");
  assert.equal(m.fileCategory("/tmp/page.HTM"), "html");
  assert.equal(m.fileCategory("/tmp/paper.pdf"), "document");
  assert.equal(m.fileCategory("/tmp/src/main.rs"), "code");
  assert.equal(m.fileCategory("/tmp/Makefile"), "code");
  assert.equal(m.fileCategory("/tmp/config.json"), "code");
  assert.equal(m.fileCategory("/srv/.codex-artifacts/bundle.zip"), "download");
  assert.equal(m.fileCategory("/srv/.codex-artifacts/run.command"), "code");
  assert.equal(m.fileCategory("/srv/dist/app.dmg", { codex: true }), "download");
  assert.equal(m.isViewable("/tmp/demo.mp4"), true);
  assert.equal(m.opensHere("/tmp/demo.mp4"), true);
  assert.equal(m.INLINE_MAX, 256 * 1024);
  assert.equal(m.HTML_MAX, 50 * 1024 * 1024);
  assert.equal(m.MARKDOWN_MAX, 50 * 1024 * 1024);
  assert.equal(m.CODE_MAX, 50 * 1024 * 1024);
  assert.equal(m.VIDEO_MAX, 250 * 1024 * 1024);
});

test("linkClick handles BOTH local (machine===null) and remote (machine!==null) Cmd+Clicks", () => {
  const localCode = m.linkClick({
    link: { kind: "file", raw: "src/app.ts:42:7", path: "/Users/lincoln/proj/src/app.ts", line: 42, column: 7 },
    source: { terminal: "t3", machine: null, cwd: "/Users/lincoln/proj", space: "sp1" },
  });
  assert.deepEqual(localCode, {
    kind: "file",
    machine: null,
    path: "/Users/lincoln/proj/src/app.ts",
    category: "code",
    terminal: "t3",
    cwd: "/Users/lincoln/proj",
    space: "sp1",
    line: 42,
    column: 7,
  });

  const localMd = m.linkClick({
    link: { kind: "file", raw: "docs/README.md", path: null },
    source: { terminal: "t3", machine: null, cwd: "/Users/lincoln/proj" },
  });
  assert.equal(localMd?.machine, null);
  assert.equal(localMd?.path, "/Users/lincoln/proj/docs/README.md");
  assert.equal(localMd?.category, "markdown");
  assert.equal(localMd?.raw, "docs/README.md");

  const localHtml = m.linkClick({
    link: { kind: "file", raw: "./demo.html", path: "/Users/lincoln/proj/demo.html" },
    source: { terminal: "t3", machine: null, cwd: "/Users/lincoln/proj" },
  });
  assert.equal(localHtml?.category, "html");

  const remoteAnchor = m.linkClick({
    link: { kind: "file", raw: "crates/core/lib.rs#L18-L25", path: null },
    source: { terminal: "devbox/t9", machine: "devbox", cwd: "/home/dev/repo", space: "devbox/sp2" },
  });
  assert.equal(remoteAnchor?.machine, "devbox");
  assert.equal(remoteAnchor?.path, "/home/dev/repo/crates/core/lib.rs");
  assert.equal(remoteAnchor?.line, 18);
  assert.equal(remoteAnchor?.column, undefined);
  assert.equal(remoteAnchor?.category, "code");

  const fileUri = m.linkClick({
    link: { kind: "url", raw: "file:///Users/lincoln/My%20Docs/index.html#L9", url: "file:///Users/lincoln/My%20Docs/index.html#L9" },
    source: { terminal: "t1", machine: null, cwd: "/Users/lincoln" },
  });
  assert.equal(fileUri?.path, "/Users/lincoln/My Docs/index.html");
  assert.equal(fileUri?.line, 9);
  assert.equal(fileUri?.category, "html");

  const sandboxUri = m.linkClick({
    link: { kind: "url", raw: "sandbox:/workspace/app/view.tsx#L55", url: "sandbox:/workspace/app/view.tsx#L55" },
    source: { terminal: "gpu/t4", machine: "gpu", cwd: "/workspace" },
  });
  assert.equal(sandboxUri?.machine, "gpu");
  assert.equal(sandboxUri?.path, "/workspace/app/view.tsx");
  assert.equal(sandboxUri?.line, 55);
  assert.equal(sandboxUri?.category, "code");
});

test("URL routing intercepts both remote & local localhost URLs, remote OAuth callbacks, and passes external/local-OAuth URLs", () => {
  const loop5173 = ["http:", "", "localhost:5173", "app"].join("/");
  const remoteLocal = m.linkClick({
    link: { kind: "url", raw: loop5173, url: loop5173 },
    source: { terminal: "devbox/t1", machine: "devbox", cwd: "/srv" },
  });
  assert.deepEqual(remoteLocal, { kind: "web", machine: "devbox", url: loop5173 });

  const cb = ["http:", "", "127.0.0.1:8910", "callback"].join("/");
  const oauthUrl = extHttps("auth.invalid", "oauth/authorize?client_id=1&redirect_uri=" + encodeURIComponent(cb));
  assert.deepEqual(m.loopbackTarget(oauthUrl), { port: 8910, host: "127.0.0.1", auth: true });
  const remoteOauth = m.linkClick({
    link: { kind: "url", raw: oauthUrl, url: oauthUrl },
    source: { terminal: "devbox/t1", machine: "devbox", cwd: "/srv" },
  });
  assert.equal(remoteOauth?.kind, "web");

  const localLoop = m.linkClick({
    link: { kind: "url", raw: loop5173, url: loop5173 },
    source: { terminal: "t1", machine: null, cwd: "/Users/lincoln", tab: "tb-1", space: "sp-1" },
  });
  assert.deepEqual(localLoop, { kind: "web", machine: null, url: loop5173, tab: "tb-1", space: "sp-1" });

  const localOauth = m.linkClick({
    link: { kind: "url", raw: oauthUrl, url: oauthUrl },
    source: { terminal: "t1", machine: null, cwd: "/Users/lincoln" },
  });
  assert.equal(localOauth, null);

  assert.equal(m.rewriteLoopbackUrl(`${loop5173}?a=1#h`, 54321), "http://localhost:54321/app?a=1#h");

  const external = m.linkClick({
    link: { kind: "url", raw: extHttps("docs.invalid", "readme"), url: extHttps("docs.invalid", "readme") },
    source: { terminal: "devbox/t1", machine: "devbox", cwd: "/srv" },
  });
  assert.equal(external, null);
});

test("recoverWrappedSandbox and selectionAt work across soft-wrapped terminal output", () => {
  const screen = "See [main.ts](sandbox:/workspace/packages/very-long-\n  module/src/main.ts#L14) for details.";
  const recovered = m.recoverWrappedSandbox(screen, "/workspace/packages/very-long-");
  assert.deepEqual(recovered, {
    path: "/workspace/packages/very-long-module/src/main.ts",
    line: 14,
    column: null,
  });

  const code = "first\nsecond line\nthird line";
  assert.deepEqual(m.selectionAt(code, 2, null), { start: 6, end: 17 });
  assert.deepEqual(m.selectionAt(code, 2, 4), { start: 9, end: 9 });
});

test("parseClicks preserves local (machine: null) and remote queued clicks, and filePaths includes HTML", () => {
  const loop3000 = ["http:", "", "localhost:3000"].join("/");
  const rawQueue = JSON.stringify([
    { id: "j1", at: 1000, kind: "file", machine: null, path: "/Users/lincoln/a.html", line: 3, loadId: "l1" },
    { id: "j2", at: 1001, kind: "file", machine: "dev", path: "/srv/b.ts", line: 10, column: 2 },
    { id: "j3", at: 1002, kind: "web", machine: "dev", url: loop3000 },
  ]);
  const parsed = m.parseClicks(rawQueue);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].machine, null);
  assert.equal(parsed[0].loadId, "l1");

  const termOut = "Generated /tmp/report.html, docs/guide.md, clips/demo.mp4, and assets/chart.png";
  assert.deepEqual(m.filePaths(termOut, 10), ["assets/chart.png", "clips/demo.mp4", "docs/guide.md", "/tmp/report.html"]);
  assert.equal(
    m.galleryCount([
      { kind: "image" },
      { kind: "video" },
      { kind: "video" },
      { kind: "markdown" },
      { kind: "html" },
    ]),
    "1 image, 2 videos, 1 markdown file, 1 HTML file",
  );
  const remoteVid = m.linkClick({
    link: { kind: "file", raw: "out/render.mp4", path: null },
    source: { terminal: "gpu/t1", machine: "gpu", cwd: "/srv/vid", tab: "tb-9" },
  });
  assert.equal(remoteVid?.category, "video");
  assert.equal(remoteVid?.machine, "gpu");
  assert.equal(remoteVid?.path, "/srv/vid/out/render.mp4");
  assert.equal(remoteVid?.tab, "tb-9");
});

test("content-hash cache naming and probe parsers handle SHA-256 and batch outputs", () => {
  const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  assert.equal(m.hashCacheName(sha, "/srv/app/index.html"), "e3b0c44298fc1c149afbf4c8-index.html");
  assert.equal(m.hashCacheName(sha, "/srv/app/shot.png", ".thumb.png"), "e3b0c44298fc1c149afbf4c8-shot.png.thumb.png");

  assert.deepEqual(m.parseProbe(`4475 ${sha}\n`), { size: 4475, hash: sha });
  assert.equal(m.parseProbe("invalid"), null);

  const batch = m.parseProbeBatch(`0\t1024\t${sha}\n2\t512\t1700000-512\n`);
  assert.equal(batch.size, 2);
  assert.deepEqual(batch.get(0), { size: 1024, hash: sha });
  assert.deepEqual(batch.get(2), { size: 512, hash: "1700000-512" });
  assert.equal(batch.has(1), false);
});
