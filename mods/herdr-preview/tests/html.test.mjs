import test from "node:test";
import assert from "node:assert/strict";
import { extractHtmlTitle, extractHtmlAssets, parseHtmlReaderSegments, MAX_HTML_ASSET_BYTES } from "../html.js";

const extUrl = (host, path) => ["https:", "", host, path].join("/");

test("extractHtmlTitle and extractHtmlAssets find relative CSS/JS/images and ignore external/commented ones", () => {
  const cdnCss = extUrl("cdn.invalid", "External.css");
  const html = `<!DOCTYPE html>
<html>
<head>
  <title>  Dashboard &amp; Metrics  </title>
  <link rel="stylesheet" href="./styles/main.css?v=2">
  <link rel="icon" href="../shared/favicon.svg">
  <link rel="stylesheet" href="${cdnCss}">
  <style>
    .hero { background-image: url("./images/bg%20pattern.png"); }
    .abs { background: url("/root/ignore.png"); }
  </style>
  <!-- <script src="./commented-out.js"></script> -->
  <script src="js/app.js"></script>
</head>
<body>
  <img src="images/chart.png" srcset="images/chart.png 1x, images/chart@2x.png 2x" alt="Chart">
  <img src="data:image/png;base64,AAAA" alt="Inline">
</body>
</html>`;

  assert.equal(extractHtmlTitle(html), "Dashboard & Metrics");
  const { assets, maxUp } = extractHtmlAssets(html);
  assert.equal(maxUp, 1);
  assert.deepEqual(assets, [
    "styles/main.css",
    "../shared/favicon.svg",
    "js/app.js",
    "images/chart.png",
    "images/chart@2x.png",
    "images/bg pattern.png",
  ]);
});

test("parseHtmlReaderSegments strips head/style/script and extracts img & inline svg segments", () => {
  const xmlnsSvg = ["http:", "", "www.w3.org", "2000", "svg"].join("/");
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Test Page</title>
    <style>body { color: red; }</style>
    <script>console.log("secret script");</script>
  </head>
  <body>
    <h1>Report Overview</h1>
    <p>Paragraph before visual.</p>
    <img src="./plot.png" alt="Plot 1">
    <script>document.write("ignored");</script>
    <svg viewBox="0 0 100 40"><rect width="100" height="40" fill="#3b82f6"/></svg>
    <p>Final <a href="./next.html">next page</a> summary.</p>
  </body>
</html>`;

  const segs = parseHtmlReaderSegments(html);
  assert.equal(segs.length, 4);

  assert.equal(segs[0].type, "html");
  assert.match(segs[0].html, /<h1>Report Overview<\/h1>/);
  assert.doesNotMatch(segs[0].html, /secret script|color: red/);

  assert.deepEqual(segs[1], { type: "image", src: "./plot.png", alt: "Plot 1" });

  assert.equal(segs[2].type, "svg");
  assert.equal(segs[2].svg.includes(xmlnsSvg), true);

  assert.equal(segs[3].type, "html");
  assert.match(segs[3].html, /next page/);
  assert.equal(segs.some((s) => s.type === "html" && /ignored/.test(s.html)), false);
  assert.equal(MAX_HTML_ASSET_BYTES, 50 * 1024 * 1024);
});
