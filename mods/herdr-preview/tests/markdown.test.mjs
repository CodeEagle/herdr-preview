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

  assert.deepEqual(resolveMarkdownTarget("sandbox:/workspace/renders/out%201.png", mdPath), {
    kind: "file",
    path: "/workspace/renders/out 1.png",
  });
});

test("parseMarkdownSegments attaches inline [label](img) links after intact bullet items without chopping prose", () => {
  const md = [
    "### 1. 青绿山水国风视觉痛点",
    "- **激活块**：[ui_v89b_dock_btn_active.png](file:///assets/ui_v89b_dock_btn_active.png) 内部模糊，与 [ui_v89a_pet_card_bg.png](file:///assets/ui_v89a_pet_card_bg.png) 割裂。",
    "- **烟墨卡片**：[ui_nb_smoke_card.png](file:///assets/ui_nb_smoke_card.png) 边缘偏白。",
    "- **纯代码行**：[main.tsx](file:///src/main.tsx) 与 `bare_code.png` 和 `[fake](file:///fake.png)` 以及 [px_*.png](file:///assets/px_*.png) 不应抽图。",
    "- **反引号标签**：[`ui_chip.png`](file:///assets/ui_chip.png) 应正常抽图。",
  ].join("\n");

  const segs = parseMarkdownSegments(md, "/docs/ledger.md");
  const imgs = segs.filter((s) => s.type === "image");
  assert.equal(imgs.length, 4);
  assert.deepEqual(
    imgs.map((s) => ({ src: s.src, alt: s.alt, fromLink: s.fromLink })),
    [
      { src: "file:///assets/ui_v89b_dock_btn_active.png", alt: "ui_v89b_dock_btn_active.png", fromLink: true },
      { src: "file:///assets/ui_v89a_pet_card_bg.png", alt: "ui_v89a_pet_card_bg.png", fromLink: true },
      { src: "file:///assets/ui_nb_smoke_card.png", alt: "ui_nb_smoke_card.png", fromLink: true },
      { src: "file:///assets/ui_chip.png", alt: "ui_chip.png", fromLink: true },
    ],
  );

  // First bullet stays completely intact in segment 0, followed immediately by its 2 linked images
  assert.equal(segs[0].type, "md");
  assert.match(segs[0].text, /内部模糊，与 \[ui_v89a_pet_card_bg\.png\]/);
  assert.equal(segs[1].type, "image");
  assert.equal(segs[2].type, "image");
  assert.equal(segs[3].type, "md");
  assert.match(segs[3].text, /烟墨卡片/);
  assert.equal(segs[4].type, "image");
});

test("parseMarkdownSegments keeps tables intact, deduplicates against explicit embeds, handles 4-space sublists and carousels", () => {
  const md = [
    "| 检查项 | 结果 | 截图 |",
    "| :--- | :--- | :--- |",
    "| 叠图 | PASS | [gate.png](file:///renders/gate.png) |",
    "| 实拍 | PASS | [live.png](file:///renders/live.png) |",
    "| 内嵌 | PASS | ![shot](./shot.png) |",
    "",
    "![实拍原图](/renders/live.png)",
    "",
    "- Parent:",
    "    - Sub A: [a.png](sandbox:/renders/a.png)",
    "    - Sub B: plain text",
    "",
    "````carousel",
    "![Slide 1](./slide1.png)",
    "<!-- slide -->",
    "![Slide 2](./slide2.png)",
    "````",
  ].join("\n");

  const segs = parseMarkdownSegments(md, "/renders/report.md");
  const imgs = segs.filter((s) => s.type === "image");

  // Table stays unbroken in segment 0 with `![shot](./shot.png)` converted to clickable `[shot](./shot.png)`
  assert.equal(segs[0].type, "md");
  assert.match(segs[0].text, /\| 叠图 \| PASS \| \[gate\.png\]/);
  assert.match(segs[0].text, /\| 内嵌 \| PASS \| \[shot\]\(\.\/shot\.png\) \|/);

  // `live.png` is deduplicated from table link because it is explicitly embedded right below;
  // order: gate.png (after table), shot.png (after table), live.png (explicit embed), a.png (after Sub A), slide1, slide2
  assert.deepEqual(
    imgs.map((s) => s.src),
    [
      "file:///renders/gate.png",
      "./shot.png",
      "/renders/live.png",
      "sandbox:/renders/a.png",
      "./slide1.png",
      "./slide2.png",
    ],
  );

  // Post-split `Sub B` must NOT start with 4 spaces (would be a CommonMark indented code block)
  const subBSeg = segs.find((s) => s.type === "md" && s.text.includes("Sub B"));
  assert.ok(subBSeg);
  assert.match(subBSeg.text, /^  - Sub B:/);

  // Carousel fences stripped, `<!-- slide -->` converted to `---`
  assert.ok(!segs.some((s) => s.type === "md" && s.text.includes("````carousel")));
  assert.ok(segs.some((s) => s.type === "md" && s.text.trim() === "---"));
});
