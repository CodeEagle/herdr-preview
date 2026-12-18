import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdownSegments, resolveMarkdownTarget } from "../markdown.js";

const extUrl = (host, path) => ["https:", "", host, path].join("/");

test("parseMarkdownSegments skips fenced code blocks and inline backticks", () => {
  const md = [
    "# Heading",
    "Inline example `![not-an-image](./fake.png)` and `` `<img src=\"fake2.png\">` `` here.",
    "",
    "```markdown",
    "![inside-fence](./fenced.png)",
    "<img src=\"./fenced-html.png\" />",
    "```",
    "",
    "~~~html",
    "<img src=\"./tilde-fenced.png\">",
    "~~~",
    "",
    "Real image below:",
    "![Architecture Diagram](./docs/arch.png \"System Arch\")",
    "Closing paragraph.",
  ].join("\n");

  const segs = parseMarkdownSegments(md);
  const imgs = segs.filter((s) => s.type === "image");
  assert.equal(imgs.length, 1);
  assert.deepEqual(imgs[0], {
    type: "image",
    src: "./docs/arch.png",
    alt: "Architecture Diagram",
    title: "System Arch",
  });
  assert.equal(segs.length, 3);
  assert.equal(segs[0].type, "md");
  assert.match(segs[0].text, /!\[inside-fence\]/);
  assert.equal(segs[2].type, "md");
});

test("parseMarkdownSegments extracts standard, parenthesized, angle-bracket, linked, reference, and HTML images", () => {
  const badgeSvg = extUrl("img.invalid", "badge.svg");
  const buildLink = extUrl("img.invalid", "builds/42");
  const md = [
    "Intro text.",
    "![With parens](./shots/Screen (2026) (1).png)",
    "![Angle path](<./my folder/photo (final).jpg> ' Caption ')",
    `[![Build Badge](${badgeSvg})](${buildLink})`,
    "![Ref Diagram][arch-ref]",
    "<img src=\"assets/hero.webp\" alt=\"Hero Banner\" width=\"600\" />",
    "<a href=\"./detail.html\"><img src='./thumb.png' alt='Thumb'></a>",
    "",
    "[arch-ref]: ../shared/flow.svg \"Flow Title\"",
  ].join("\n\n");

  const segs = parseMarkdownSegments(md);
  const imgs = segs.filter((s) => s.type === "image");
  assert.equal(imgs.length, 6);

  assert.equal(imgs[0].src, "./shots/Screen (2026) (1).png");
  assert.equal(imgs[0].alt, "With parens");

  assert.equal(imgs[1].src, "./my folder/photo (final).jpg");
  assert.equal(imgs[1].title, " Caption ");

  assert.equal(imgs[2].src, badgeSvg);
  assert.equal(imgs[2].href, buildLink);

  assert.equal(imgs[3].src, "../shared/flow.svg");
  assert.equal(imgs[3].alt, "Ref Diagram");
  assert.equal(imgs[3].title, "Flow Title");

  assert.equal(imgs[4].src, "assets/hero.webp");
  assert.equal(imgs[4].alt, "Hero Banner");

  assert.equal(imgs[5].src, "./thumb.png");
  assert.equal(imgs[5].alt, "Thumb");
  assert.equal(imgs[5].href, "./detail.html");
});

test("resolveMarkdownTarget resolves relative, %20, absolute, ~, file://, http(s), and data-URI targets", () => {
  const mdPath = "/Users/lincoln/project/docs/guide/README.md";

  assert.deepEqual(resolveMarkdownTarget("./img/a%20b.png", mdPath), {
    kind: "file",
    path: "/Users/lincoln/project/docs/guide/img/a b.png",
    fallbackPath: "/Users/lincoln/project/docs/guide/img/a%20b.png",
  });

  assert.deepEqual(resolveMarkdownTarget("../assets/logo.svg", mdPath), {
    kind: "file",
    path: "/Users/lincoln/project/docs/assets/logo.svg",
  });

  assert.deepEqual(resolveMarkdownTarget("/var/tmp/shot.png", mdPath), {
    kind: "file",
    path: "/var/tmp/shot.png",
  });

  assert.deepEqual(resolveMarkdownTarget("~/Pictures/demo.jpg", mdPath), {
    kind: "file",
    path: "~/Pictures/demo.jpg",
  });

  assert.deepEqual(resolveMarkdownTarget("file:///tmp/my%20pic.png", mdPath), {
    kind: "file",
    path: "/tmp/my pic.png",
  });

  const remotePic = extUrl("assets.invalid", "pic.png?v=1");
  assert.deepEqual(resolveMarkdownTarget(remotePic, mdPath), {
    kind: "http",
    url: remotePic,
  });

  const dataRes = resolveMarkdownTarget("data:image/png;base64,iVBORw0KGgo=", mdPath);
  assert.deepEqual(dataRes, {
    kind: "data",
    mime: "image/png",
    ext: "png",
    isBase64: true,
    payload: "iVBORw0KGgo=",
  });

  assert.deepEqual(resolveMarkdownTarget("../../src/index.ts#L24", mdPath, { preserveCoords: true }), {
    kind: "file",
    path: "/Users/lincoln/project/src/index.ts",
    line: 24,
  });
});
