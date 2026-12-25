// Licensed under the Apache License, Version 2.0.
// Pure HTML asset discovery and Reader-mode sanitization/segmentation for herdr-preview.

import { hasControl } from "./model.js";

export const MAX_HTML_ASSETS = 24;
export const MAX_HTML_ASSET_BYTES = 50 * 1024 * 1024;
export const HTML_SNAPSHOT_TIMEOUT_MS = 6_000;

const decodeBasicEntities = (s) =>
  String(s ?? "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");

function getAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, "i");
  const m = tag.match(re);
  if (!m) return null;
  return decodeBasicEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

function stripComments(html) {
  return String(html ?? "").replace(/<!--[\s\S]*?-->/g, "");
}

export function extractHtmlTitle(html) {
  const m = stripComments(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return null;
  const title = decodeBasicEntities(m[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
  return title || null;
}

// Normalizes a relative asset URL (stripping `#hash` and `?query`) into forward-slash relative segments.
// Returns `{ rel, up }` where `up` is how many `..` segments escape above the HTML file's folder,
// or `null` if it's an external URL, data URI, root-absolute path, or unsafe path.
export function normalizeRelativeAsset(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  let u = rawUrl.trim();
  if (!u || hasControl(u)) return null;
  if (u.startsWith("#") || u.startsWith("/") || u.startsWith("//") || u.startsWith("~/")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return null;

  const hashIdx = u.indexOf("#");
  if (hashIdx >= 0) u = u.slice(0, hashIdx);
  const qIdx = u.indexOf("?");
  if (qIdx >= 0) u = u.slice(0, qIdx);
  try {
    u = decodeURIComponent(u);
  } catch {
    // keep raw if malformed percent sequence
  }
  u = u.trim();
  if (!u || hasControl(u) || u.includes("\\")) return null;

  const parts = u.split("/");
  const stack = [];
  let up = 0;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
      else up++;
    } else {
      stack.push(part);
    }
  }
  if (up > 4) return null; // Refuse excessive parent directory traversal
  const rel = [...Array(up).fill(".."), ...stack].join("/");
  return rel ? { rel, up } : null;
}

// Extracts bounded relative asset paths (`<img src>`, `<img srcset>`, `<link href>`, `<script src>`,
// and CSS `url(...)` inside `<style>`) so remote HTML previews can mirror their local assets.
export function extractHtmlAssets(html, max = MAX_HTML_ASSETS) {
  const clean = stripComments(html);
  const seen = new Set();
  const assets = [];
  let maxUp = 0;

  const add = (raw) => {
    if (assets.length >= max) return;
    const norm = normalizeRelativeAsset(raw);
    if (!norm || seen.has(norm.rel)) return;
    seen.add(norm.rel);
    if (norm.up > maxUp) maxUp = norm.up;
    assets.push(norm.rel);
  };

  for (const m of clean.matchAll(/<(img|script|link|source)\b[^>]*>/gi)) {
    const tag = m[0];
    const name = m[1].toLowerCase();
    if (name === "link") {
      const rel = (getAttr(tag, "rel") ?? "").toLowerCase();
      const href = getAttr(tag, "href");
      if (href && (rel.includes("stylesheet") || rel.includes("icon") || /\.(css|svg|png|ico|webp)$/i.test(href))) {
        add(href);
      }
    } else {
      const src = getAttr(tag, "src");
      if (src) add(src);
      const srcset = getAttr(tag, "srcset");
      if (srcset) {
        for (const item of srcset.split(",")) {
          const candidate = item.trim().split(/\s+/)[0];
          if (candidate) add(candidate);
        }
      }
    }
    if (assets.length >= max) break;
  }

  // Also check `url(...)` inside inline `<style>` blocks and `style="..."` attributes.
  for (const styleMatch of clean.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const u of styleMatch[1].matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi)) {
      add(u[1] ?? u[2] ?? u[3]);
      if (assets.length >= max) break;
    }
  }

  return { assets, maxUp };
}

// Cleans HTML for `TextView.html` Reader mode (removing `<head>`, `<style>`, `<script>`, `<noscript>`,
// `<template>`, `<iframe...>`, `<canvas>`), and extracts `<img ...>` and inline `<svg>...</svg>`
// into ordered segments: `{ type: "html", html }`, `{ type: "image", src, alt, href? }`, `{ type: "svg", svg }`.
export function parseHtmlReaderSegments(html) {
  let clean = stripComments(html)
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "");

  const bodyMatch = clean.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) clean = bodyMatch[1];
  else clean = clean.replace(/<\/?html\b[^>]*>/gi, "");

  // Strip inline event handlers and `style="..."` attributes that TextView.html ignores or chokes on,
  // while keeping semantic tags (`h1`-`h6`, `p`, `ul`, `ol`, `li`, `a`, `code`, `pre`, `table`, etc.)
  // and preserving `<svg>...</svg>` and `<img ...>` intact for token extraction.
  const tokenRe = /(<a\b[^>]*>\s*<img\b[^>]*>\s*<\/a>)|(<svg\b[\s\S]*?<\/svg>)|(<img\b[^>]*>)/gi;

  const segments = [];
  let cursor = 0;

  const pushHtml = (chunk) => {
    if (!chunk) return;
    const sanitized = chunk
      .replace(/<\/?(?:canvas|iframe|object|embed|form|input|button|select|textarea)\b[^>]*>/gi, "")
      .trim();
    if (!sanitized) return;
    // Skip chunks that have neither visible text nor structural elements like `<hr>`
    const plain = sanitized.replace(/<[^>]+>/g, "").trim();
    if (!plain && !/<hr\b/i.test(sanitized)) return;
    segments.push({ type: "html", html: sanitized });
  };

  for (const m of clean.matchAll(tokenRe)) {
    const at = m.index ?? 0;
    if (at > cursor) pushHtml(clean.slice(cursor, at));

    if (m[1]) {
      // Linked `<a href="..."><img ...></a>`
      const aOpen = m[1].match(/^<a\b[^>]*>/i)?.[0] ?? "";
      const imgTag = m[1].match(/<img\b[^>]*>/i)?.[0] ?? "";
      const src = getAttr(imgTag, "src");
      const alt = getAttr(imgTag, "alt") ?? "";
      const href = getAttr(aOpen, "href");
      if (src) {
        segments.push({
          type: "image",
          src: src.trim(),
          alt,
          ...(href ? { href: href.trim() } : {}),
        });
      }
    } else if (m[2]) {
      let svgText = m[2].trim();
      if (!/\bxmlns\s*=/i.test(svgText)) {
        svgText = svgText.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
      }
      segments.push({ type: "svg", svg: svgText });
    } else if (m[3]) {
      const src = getAttr(m[3], "src");
      const alt = getAttr(m[3], "alt") ?? "";
      if (src) {
        segments.push({ type: "image", src: src.trim(), alt });
      }
    }

    cursor = at + m[0].length;
  }

  if (cursor < clean.length) pushHtml(clean.slice(cursor));
  return segments;
}
