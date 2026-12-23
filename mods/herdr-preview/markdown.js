// Licensed under the Apache License, Version 2.0.
// Pure Markdown image extraction, segmentation, and target resolution for herdr-preview.
// Herdr's TextView.markdown cannot load relative filesystem paths or arbitrary remote images,
// so we split Markdown into interleaved { type: "md", text } and { type: "image", ... } segments
// while accurately skipping fenced code blocks and inline backtick code spans.

import { normalize, hasControl, isImage } from "./model.js";

export const MAX_MD_IMAGES = 40;
export const MD_IMAGE_CONCURRENCY = 4;
export const MD_IMAGE_TIMEOUT_MS = 8_000;
export const MD_TOTAL_TIMEOUT_MS = 15_000;

const normalizeRefKey = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const decodeHtmlEntities = (s) =>
  String(s ?? "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");

export function dirOf(filePath) {
  if (typeof filePath !== "string" || !filePath) return "/";
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) return "/";
  return filePath.slice(0, idx);
}

// Pre-process ````carousel` blocks (outside real code fences) so images & captions inside
// carousels render inline as normal Markdown instead of being hidden inside a code fence.
function preprocessCarousels(markdown) {
  const text = String(markdown ?? "");
  if (!/carousel/i.test(text)) return text;
  const lines = text.split("\n");
  const fenceOpenRe = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/;
  let codeFence = null;
  let carouselFence = null;
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (codeFence) {
      const closeRe = new RegExp(`^[ ]{0,3}${codeFence.char}{${codeFence.len},}[ \\t]*\\r?$`);
      if (closeRe.test(line)) codeFence = null;
      continue;
    }
    if (carouselFence) {
      const closeRe = new RegExp(`^[ ]{0,3}${carouselFence.char}{${carouselFence.len},}[ \\t]*\\r?$`);
      if (closeRe.test(line)) {
        carouselFence = null;
        lines[i] = "";
        changed = true;
        continue;
      }
      if (/^[ \t]*<!--[ \t]*slide[ \t]*-->[ \t]*\r?$/i.test(line)) {
        lines[i] = "---";
        changed = true;
        continue;
      }
    }
    const openMatch = line.match(fenceOpenRe);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      if (!carouselFence && info.trim().toLowerCase() === "carousel") {
        carouselFence = { char: marker[0], len: marker.length };
        lines[i] = "";
        changed = true;
        continue;
      }
      if (marker[0] === "~" || !info.includes("`")) {
        codeFence = { char: marker[0], len: marker.length };
      }
    }
  }
  return changed ? lines.join("\n") : text;
}

// Compute safe non-code character ranges in `markdown`, skipping fenced code blocks (``` / ~~~)
// and inline backtick spans (`...`, ``...``). Also collects `[ref]: target "title"` definitions.
export function analyzeCodeAndRefs(markdown) {
  const text = String(markdown ?? "");
  const lines = text.split("\n");
  const refs = new Map();
  const refLines = [];
  const lineInfos = [];
  let offset = 0;
  let fence = null; // { char: "`" | "~", len: number }

  const fenceOpenRe = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/;
  const refDefRe = /^[ ]{0,3}\[([^\[\]\n]+)\]:[ \t]*(?:<([^<>\n]+)>|(\S+))(?:[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?[ \t]*\r?$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const start = offset;
    const end = start + line.length;
    offset = end + 1; // +1 for "\n"

    if (fence) {
      const closeRe = new RegExp(`^[ ]{0,3}${fence.char}{${fence.len},}[ \\t]*\\r?$`);
      if (closeRe.test(line)) fence = null;
      lineInfos.push({ idx: i, start, end, raw: line, fenced: true });
      continue;
    }

    const openMatch = line.match(fenceOpenRe);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      // Backtick fences cannot contain backticks in their info string (CommonMark spec).
      if (marker[0] === "~" || !info.includes("`")) {
        fence = { char: marker[0], len: marker.length };
        lineInfos.push({ idx: i, start, end, raw: line, fenced: true });
        continue;
      }
    }

    const refMatch = line.match(refDefRe);
    if (refMatch) {
      const key = normalizeRefKey(refMatch[1]);
      const target = (refMatch[2] ?? refMatch[3] ?? "").trim();
      const title = refMatch[4] ?? refMatch[5] ?? refMatch[6] ?? undefined;
      if (key && target && !refs.has(key)) {
        refs.set(key, { target, title });
        refLines.push(line.replace(/\r$/, ""));
      }
    }

    lineInfos.push({ idx: i, start, end, raw: line, fenced: false });
  }

  // Merge contiguous unfenced regions, then mask out inline backtick code spans inside each region.
  const unfenced = [];
  for (const info of lineInfos) {
    if (info.fenced) continue;
    const prev = unfenced[unfenced.length - 1];
    if (prev && info.start === prev.end + 1) {
      prev.end = info.end;
    } else {
      unfenced.push({ start: info.start, end: info.end });
    }
  }

  const safeRanges = [];
  for (const region of unfenced) {
    let segStart = region.start;
    let p = region.start;
    while (p < region.end) {
      if (text[p] === "\\" && p + 1 < region.end) {
        p += 2;
        continue;
      }
      if (text[p] === "`") {
        let tickLen = 1;
        while (p + tickLen < region.end && text[p + tickLen] === "`") tickLen++;
        // Find matching closing run of exact length `tickLen` within this unfenced region.
        let q = p + tickLen;
        let closeAt = -1;
        while (q < region.end) {
          if (text[q] === "`") {
            let run = 1;
            while (q + run < region.end && text[q + run] === "`") run++;
            if (run === tickLen) {
              closeAt = q + run;
              break;
            }
            q += run;
            continue;
          }
          q++;
        }
        if (closeAt > 0) {
          if (p > segStart) safeRanges.push({ start: segStart, end: p, regionEnd: region.end });
          p = closeAt;
          segStart = p;
          continue;
        }
        p += tickLen;
        continue;
      }
      p++;
    }
    if (segStart <= region.end) safeRanges.push({ start: segStart, end: region.end, regionEnd: region.end });
  }

  return { refs, refBlock: refLines.join("\n"), safeRanges, lineInfos };
}

// Parse `[text]` starting at `at` (where `s[at] === "["`), supporting nested brackets and escapes.
function parseBracketed(s, at, limit) {
  if (at >= limit || s[at] !== "[") return null;
  let depth = 0;
  let i = at;
  while (i < limit) {
    const c = s[i];
    if (c === "\n" && i - at > 400) return null;
    if (c === "\\" && i + 1 < limit) {
      i += 2;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) {
        return { content: s.slice(at + 1, i), next: i + 1 };
      }
    }
    i++;
  }
  return null;
}

// Parse `(dest "optional title")` starting at `at` (where `s[at] === "("`), supporting `<...>`
// destinations and balanced parentheses in filenames (e.g. `./shot (2026) (1).png`).
function parseParenDest(s, at, limit) {
  if (at >= limit || s[at] !== "(") return null;
  let i = at + 1;
  while (i < limit && (s[i] === " " || s[i] === "\t")) i++;
  if (i >= limit) return null;

  let target = "";
  let title;

  if (s[i] === "<") {
    const close = s.indexOf(">", i + 1);
    if (close < 0 || close >= limit || s.slice(i + 1, close).includes("\n")) return null;
    target = s.slice(i + 1, close);
    i = close + 1;
  } else {
    const destStart = i;
    let depth = 0;
    while (i < limit) {
      const c = s[i];
      if (c === "\n" || c === "\r") break;
      if (c === "\\" && i + 1 < limit) {
        i += 2;
        continue;
      }
      if (c === "(") {
        depth++;
        i++;
        continue;
      }
      if (c === ")") {
        if (depth === 0) break;
        depth--;
        i++;
        continue;
      }
      if ((c === " " || c === "\t") && depth === 0) {
        // Check if followed by a quoted/parenthesized title before `)`.
        let k = i;
        while (k < limit && (s[k] === " " || s[k] === "\t")) k++;
        if (k < limit && (s[k] === '"' || s[k] === "'" || s[k] === ")")) break;
      }
      i++;
    }
    target = s.slice(destStart, i).trim();
  }

  while (i < limit && (s[i] === " " || s[i] === "\t")) i++;
  if (i < limit && (s[i] === '"' || s[i] === "'")) {
    const quote = s[i++];
    const titleStart = i;
    while (i < limit && s[i] !== quote && s[i] !== "\n") {
      if (s[i] === "\\" && i + 1 < limit) i += 2;
      else i++;
    }
    if (i >= limit || s[i] !== quote) return null;
    title = s.slice(titleStart, i);
    i++;
    while (i < limit && (s[i] === " " || s[i] === "\t")) i++;
  }

  if (i >= limit || s[i] !== ")" || !target) return null;
  return { target, title, next: i + 1 };
}

// Parse an inline or reference Markdown image starting at `![` at index `at`.
function parseBangImage(s, at, limit, refs) {
  if (s[at] !== "!" || s[at + 1] !== "[") return null;
  const altPart = parseBracketed(s, at + 1, limit);
  if (!altPart) return null;
  const alt = altPart.content.replace(/\\([\[\]()!])/g, "$1");
  const afterAlt = altPart.next;

  // 1. Standard inline image: `![alt](target "title")`
  if (afterAlt < limit && s[afterAlt] === "(") {
    const dest = parseParenDest(s, afterAlt, limit);
    if (dest) {
      return { src: dest.target, alt, ...(dest.title ? { title: dest.title } : {}), next: dest.next };
    }
  }

  // 2. Reference image: `![alt][ref]` or `![alt][]`
  if (afterAlt < limit && s[afterAlt] === "[") {
    const refPart = parseBracketed(s, afterAlt, limit);
    if (refPart) {
      const key = normalizeRefKey(refPart.content || alt);
      const hit = refs.get(key);
      if (hit) {
        return {
          src: hit.target,
          alt,
          ...(hit.title ? { title: hit.title } : {}),
          next: refPart.next,
        };
      }
    }
  }

  // 3. Shortcut reference image: `![ref]`
  const shortKey = normalizeRefKey(alt);
  if (shortKey && refs.has(shortKey)) {
    const hit = refs.get(shortKey);
    return {
      src: hit.target,
      alt,
      ...(hit.title ? { title: hit.title } : {}),
      next: afterAlt,
    };
  }

  return null;
}

function getHtmlAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, "i");
  const m = tag.match(re);
  if (!m) return null;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

function parseHtmlImgAt(s, at, limit) {
  const sub = s.slice(at, Math.min(limit, at + 4096));
  // Linked HTML `<a href="..."><img ...></a>`
  const linkedMatch = sub.match(/^<a\b([^>]*)>\s*(<img\b[^>]*>)\s*<\/a>/i);
  if (linkedMatch) {
    const href = getHtmlAttr(`<a ${linkedMatch[1]}>`, "href");
    const src = getHtmlAttr(linkedMatch[2], "src");
    if (src) {
      const alt = getHtmlAttr(linkedMatch[2], "alt") ?? "";
      const title = getHtmlAttr(linkedMatch[2], "title");
      return {
        src: src.trim(),
        alt,
        ...(title ? { title } : {}),
        ...(href ? { href: href.trim() } : {}),
        next: at + linkedMatch[0].length,
      };
    }
  }

  const imgMatch = sub.match(/^<img\b[^>]*>/i);
  if (imgMatch) {
    const src = getHtmlAttr(imgMatch[0], "src");
    if (src) {
      const alt = getHtmlAttr(imgMatch[0], "alt") ?? "";
      const title = getHtmlAttr(imgMatch[0], "title");
      return {
        src: src.trim(),
        alt,
        ...(title ? { title } : {}),
        next: at + imgMatch[0].length,
      };
    }
  }
  return null;
}

export function isImageLinkTarget(rawTarget) {
  if (typeof rawTarget !== "string") return false;
  const raw = rawTarget.trim();
  if (!raw || hasControl(raw)) return false;
  if (/^data:image\/[a-z0-9.+-]+(?:;base64)?,/i.test(raw)) return true;

  let clean = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      clean = new URL(raw).pathname;
    } catch {
      return false;
    }
  } else if (/^file:\/\//i.test(raw)) {
    try {
      clean = new URL(raw).pathname;
    } catch {
      return false;
    }
  } else if (/^sandbox:/i.test(raw)) {
    const sm = /^sandbox:(\/(?!\/)[^?#]*)/i.exec(raw);
    if (!sm) return false;
    clean = sm[1];
  } else {
    const hashIdx = clean.indexOf("#");
    if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
    const qIdx = clean.indexOf("?");
    if (qIdx >= 0) clean = clean.slice(0, qIdx);
  }

  clean = safeDecode(clean);
  if (!clean || hasControl(clean) || /[*?{}]/.test(clean)) return false;
  return isImage(clean);
}

function imageDedupKey(rawTarget, mdFilePath = "/") {
  const resolved = resolveMarkdownTarget(rawTarget, mdFilePath || "/");
  if (resolved?.kind === "file") return `file:${resolved.path}`;
  if (resolved?.kind === "http") return `http:${resolved.url}`;
  if (resolved?.kind === "data") return `data:${resolved.payload.slice(0, 64)}`;
  return String(rawTarget ?? "").trim();
}

function cleanLinkAlt(rawLabel) {
  return String(rawLabel ?? "")
    .replace(/\\([\[\]()!])/g, "$1")
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
}

function baseNameOf(rawTarget) {
  const s = String(rawTarget ?? "").split(/[?#]/)[0];
  return s.split("/").filter(Boolean).pop() || "image";
}

function parseMarkdownLinkAt(s, at, limit, refs) {
  if (s[at] !== "[" || s[at + 1] === "^") return null;
  const labelPart = parseBracketed(s, at, limit);
  if (!labelPart) return null;
  const afterLabel = labelPart.next;
  if (afterLabel < limit && s[afterLabel] === ":") return null; // `[ref]: url` definition

  const alt = cleanLinkAlt(labelPart.content);

  // 1. Inline link: `[label](target "title")`
  if (afterLabel < limit && s[afterLabel] === "(") {
    const dest = parseParenDest(s, afterLabel, limit);
    if (dest && isImageLinkTarget(dest.target)) {
      return { src: dest.target, alt, ...(dest.title ? { title: dest.title } : {}), next: dest.next };
    }
    return null;
  }

  // 2. Reference link: `[label][ref]` or `[label][]`
  if (afterLabel < limit && s[afterLabel] === "[") {
    const refPart = parseBracketed(s, afterLabel, limit);
    if (refPart) {
      const key = normalizeRefKey(refPart.content || labelPart.content);
      const hit = refs.get(key);
      if (hit && isImageLinkTarget(hit.target)) {
        return {
          src: hit.target,
          alt,
          ...(hit.title ? { title: hit.title } : {}),
          next: refPart.next,
        };
      }
    }
    return null;
  }

  // 3. Shortcut reference link: `[ref]`
  const shortKey = normalizeRefKey(labelPart.content);
  if (shortKey && refs.has(shortKey)) {
    const hit = refs.get(shortKey);
    if (isImageLinkTarget(hit.target)) {
      return {
        src: hit.target,
        alt,
        ...(hit.title ? { title: hit.title } : {}),
        next: afterLabel,
      };
    }
  }
  return null;
}

function parseHtmlImageLinkAt(s, at, limit) {
  const sub = s.slice(at, Math.min(limit, at + 2048));
  const aMatch = sub.match(/^<a\b([^>]*)>([\s\S]*?)<\/a>/i);
  if (!aMatch) return null;
  if (/<img\b/i.test(aMatch[2])) return null;
  const href = getHtmlAttr(`<a ${aMatch[1]}>`, "href");
  if (!href || !isImageLinkTarget(href)) return null;
  const alt = decodeHtmlEntities(aMatch[2].replace(/<[^>]*>/g, "")).trim();
  const title = getHtmlAttr(`<a ${aMatch[1]}>`, "title");
  return {
    src: href.trim(),
    alt,
    ...(title ? { title } : {}),
    next: at + aMatch[0].length,
  };
}

const TABLE_DELIM_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*\r?$/;
const HEADING_RE = /^[ ]{0,3}#{1,6}[ \t]/;
const HR_RE = /^[ ]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;

function buildTableEndMap(lineInfos) {
  const tableEndByLine = new Map();
  const isTableRow = (info) => info && !info.fenced && info.raw.trim() !== "" && info.raw.includes("|");

  for (let i = 0; i < lineInfos.length; i++) {
    if (tableEndByLine.has(i)) continue;
    const info = lineInfos[i];
    if (info.fenced || !TABLE_DELIM_RE.test(info.raw)) continue;
    let top = i;
    if (top > 0 && isTableRow(lineInfos[top - 1])) top--;
    let bot = i;
    while (bot + 1 < lineInfos.length && isTableRow(lineInfos[bot + 1])) bot++;
    const endOffset = lineInfos[bot].end;
    for (let k = top; k <= bot; k++) tableEndByLine.set(k, endOffset);
  }
  return tableEndByLine;
}

function lineIndexAt(lineInfos, offset) {
  let lo = 0;
  let hi = lineInfos.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const info = lineInfos[mid];
    if (offset < info.start) hi = mid - 1;
    else if (offset > info.end) lo = mid + 1;
    else return mid;
  }
  return Math.max(0, Math.min(lineInfos.length - 1, lo));
}

function blockEndOffset(lineInfos, tableEndByLine, lineIdx) {
  if (tableEndByLine.has(lineIdx)) return tableEndByLine.get(lineIdx);
  const startQuote = (lineInfos[lineIdx].raw.match(/^[ \t]*(>+)/)?.[1] ?? "").length;
  let cur = lineIdx;
  while (cur + 1 < lineInfos.length) {
    const next = lineInfos[cur + 1];
    if (next.fenced || tableEndByLine.has(cur + 1)) break;
    const raw = next.raw;
    if (raw.trim() === "") break;
    const nextQuote = (raw.match(/^[ \t]*(>+)/)?.[1] ?? "").length;
    if (nextQuote !== startQuote) break;
    const stripped = startQuote ? raw.replace(/^[ \t]*(?:>[ \t]?)+/, "") : raw;
    if (HEADING_RE.test(stripped) || HR_RE.test(stripped) || LIST_ITEM_RE.test(stripped)) break;
    cur++;
  }
  return lineInfos[cur].end;
}

function sanitizeSplitMdChunk(chunk) {
  const trimmed = chunk.replace(/^(?:[ \t]*\r?\n)+/, "");
  const firstLine = trimmed.split("\n", 1)[0] ?? "";
  const m = firstLine.match(/^([ ]{4,})(?:[-*+]|\d+[.)])[ \t]/);
  if (!m) return trimmed;
  const dedent = m[1].length - 2;
  const lines = trimmed.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const lead = lines[i].match(/^ */)[0].length;
    if (lead < 4) break;
    lines[i] = lines[i].slice(Math.min(lead, dedent));
  }
  return lines.join("\n");
}

// Splits a Markdown document into ordered `{ type: "md", text }` and `{ type: "image", src, alt, title?, href?, fromLink? }` segments.
export function parseMarkdownSegments(markdown, mdFilePath = "/") {
  const rawText = String(markdown ?? "");
  if (!rawText) return [];
  const text = preprocessCarousels(rawText);
  const { refs, refBlock, safeRanges, lineInfos } = analyzeCodeAndRefs(text);
  const matches = [];
  let maxEnd = 0;

  for (const range of safeRanges) {
    let i = Math.max(range.start, maxEnd);
    const limit = range.end;
    const regionLimit = range.regionEnd;
    while (i < limit) {
      if (text[i] === "\\" && i + 1 < limit) {
        i += 2;
        continue;
      }

      // Linked Markdown image: `[![alt](img)](href)` or `[![alt][ref]][linkRef]`
      if (text[i] === "[" && text[i + 1] === "!" && text[i + 2] === "[") {
        const inner = parseBangImage(text, i + 1, regionLimit, refs);
        if (inner) {
          let k = inner.next;
          while (k < regionLimit && (text[k] === " " || text[k] === "\t")) k++;
          if (k < regionLimit && text[k] === "]") {
            const afterBracket = k + 1;
            if (afterBracket < regionLimit && text[afterBracket] === "(") {
              const linkDest = parseParenDest(text, afterBracket, regionLimit);
              if (linkDest) {
                matches.push({
                  start: i,
                  end: linkDest.next,
                  kind: "embed",
                  seg: {
                    type: "image",
                    src: inner.src,
                    alt: inner.alt,
                    ...(inner.title ? { title: inner.title } : {}),
                    href: linkDest.target,
                  },
                });
                maxEnd = Math.max(maxEnd, linkDest.next);
                i = linkDest.next;
                continue;
              }
            } else if (afterBracket < regionLimit && text[afterBracket] === "[") {
              const linkRef = parseBracketed(text, afterBracket, regionLimit);
              if (linkRef) {
                const hit = refs.get(normalizeRefKey(linkRef.content));
                if (hit) {
                  matches.push({
                    start: i,
                    end: linkRef.next,
                    kind: "embed",
                    seg: {
                      type: "image",
                      src: inner.src,
                      alt: inner.alt,
                      ...(inner.title ? { title: inner.title } : {}),
                      href: hit.target,
                    },
                  });
                  maxEnd = Math.max(maxEnd, linkRef.next);
                  i = linkRef.next;
                  continue;
                }
              }
            }
          }
        }
      }

      // Direct Markdown image: `![alt](target)` / `![alt][ref]`
      if (text[i] === "!" && text[i + 1] === "[") {
        const hit = parseBangImage(text, i, regionLimit, refs);
        if (hit) {
          matches.push({
            start: i,
            end: hit.next,
            kind: "embed",
            seg: {
              type: "image",
              src: hit.src,
              alt: hit.alt,
              ...(hit.title ? { title: hit.title } : {}),
            },
          });
          maxEnd = Math.max(maxEnd, hit.next);
          i = hit.next;
          continue;
        }
      }

      // HTML `<img ...>` or `<a href="..."><img ...></a>`
      if (text[i] === "<" && /^<(?:img|a)\b/i.test(text.slice(i, Math.min(regionLimit, i + 8)))) {
        const htmlHit = parseHtmlImgAt(text, i, regionLimit);
        if (htmlHit) {
          matches.push({
            start: i,
            end: htmlHit.next,
            kind: "embed",
            seg: {
              type: "image",
              src: htmlHit.src,
              alt: htmlHit.alt,
              ...(htmlHit.title ? { title: htmlHit.title } : {}),
              ...(htmlHit.href ? { href: htmlHit.href } : {}),
            },
          });
          maxEnd = Math.max(maxEnd, htmlHit.next);
          i = htmlHit.next;
          continue;
        }
        const aHit = parseHtmlImageLinkAt(text, i, regionLimit);
        if (aHit) {
          matches.push({
            start: i,
            end: aHit.next,
            kind: "link",
            seg: {
              type: "image",
              src: aHit.src,
              alt: aHit.alt,
              ...(aHit.title ? { title: aHit.title } : {}),
              fromLink: true,
            },
          });
          maxEnd = Math.max(maxEnd, aHit.next);
          i = aHit.next;
          continue;
        }
      }

      // Angle-bracket autolink pointing to an image: `<file:///.../a.png>`, `<https://.../a.png>`, `<sandbox:/.../a.png>`
      if (text[i] === "<") {
        const autoMatch = text.slice(i, Math.min(regionLimit, i + 2048)).match(/^<((?:file|https?|sandbox):[^<>\s]+)>/i);
        if (autoMatch && isImageLinkTarget(autoMatch[1])) {
          const endAt = i + autoMatch[0].length;
          matches.push({
            start: i,
            end: endAt,
            kind: "link",
            seg: {
              type: "image",
              src: autoMatch[1],
              alt: baseNameOf(autoMatch[1]),
              fromLink: true,
            },
          });
          maxEnd = Math.max(maxEnd, endAt);
          i = endAt;
          continue;
        }
      }

      // Regular Markdown link pointing to an image: `[label](file:///.../a.png)` / `[label][ref]`
      if (text[i] === "[" && text[i + 1] !== "^") {
        const linkHit = parseMarkdownLinkAt(text, i, regionLimit, refs);
        if (linkHit) {
          matches.push({
            start: i,
            end: linkHit.next,
            kind: "link",
            seg: {
              type: "image",
              src: linkHit.src,
              alt: linkHit.alt,
              ...(linkHit.title ? { title: linkHit.title } : {}),
              fromLink: true,
            },
          });
          maxEnd = Math.max(maxEnd, linkHit.next);
          i = linkHit.next;
          continue;
        }
      }

      i++;
    }
  }

  if (!matches.length) {
    return text.trim() ? [{ type: "md", text }] : [];
  }

  // Deduplicate auto-previewed links against explicit `![...]` / `<img>` embeds in the same document.
  const embedKeys = new Set();
  for (const m of matches) {
    if (m.kind === "embed") embedKeys.add(imageDedupKey(m.seg.src, mdFilePath));
  }
  const kept = matches.filter((m) => m.kind === "embed" || !embedKeys.has(imageDedupKey(m.seg.src, mdFilePath)));
  if (!kept.length) {
    return text.trim() ? [{ type: "md", text }] : [];
  }

  const tableEndByLine = buildTableEndMap(lineInfos);
  const byLine = new Map();
  for (const m of kept) {
    const li = lineIndexAt(lineInfos, m.start);
    m.lineIdx = li;
    if (!byLine.has(li)) byLine.set(li, []);
    byLine.get(li).push(m);
  }

  // A line is standalone if it is NOT part of a table and removing all matches on that line leaves only whitespace.
  const standaloneLines = new Set();
  for (const [li, list] of byLine.entries()) {
    if (tableEndByLine.has(li)) continue;
    const info = lineInfos[li];
    if (list.some((m) => m.end > info.end)) continue;
    let rem = "";
    let pos = info.start;
    for (const m of list) {
      rem += text.slice(pos, m.start);
      pos = m.end;
    }
    rem += text.slice(pos, info.end);
    if (rem.trim() === "") standaloneLines.add(li);
  }

  // Build text edits and ordered split/insertion points.
  const edits = [];
  const splits = new Map(); // offset -> seg[]
  const blockLinkSeen = new Map(); // insertAt -> Set<dedupKey>
  const addSplit = (offset, seg) => {
    if (!splits.has(offset)) splits.set(offset, []);
    splits.get(offset).push(seg);
  };

  for (const m of kept) {
    if (standaloneLines.has(m.lineIdx)) {
      edits.push({ start: m.start, end: m.end, replacement: "" });
      addSplit(m.end, m.seg);
    } else {
      const insertAt = blockEndOffset(lineInfos, tableEndByLine, m.lineIdx);
      if (m.kind === "link") {
        const key = imageDedupKey(m.seg.src, mdFilePath);
        if (!blockLinkSeen.has(insertAt)) blockLinkSeen.set(insertAt, new Set());
        if (blockLinkSeen.get(insertAt).has(key)) continue;
        blockLinkSeen.get(insertAt).add(key);
        addSplit(insertAt, m.seg);
      } else {
        const label = m.seg.alt || baseNameOf(m.seg.src);
        edits.push({ start: m.start, end: m.end, replacement: `[${label}](${m.seg.src})` });
        addSplit(insertAt, m.seg);
      }
    }
  }

  edits.sort((a, b) => a.start - b.start);
  const splitOffsets = [...splits.keys()].sort((a, b) => a - b);

  const renderSlice = (from, to) => {
    let chunk = "";
    let pos = from;
    for (const e of edits) {
      if (e.end <= from) continue;
      if (e.start >= to) break;
      if (e.start > pos) chunk += text.slice(pos, e.start);
      chunk += e.replacement;
      pos = Math.min(to, e.end);
    }
    if (pos < to) chunk += text.slice(pos, to);
    return chunk;
  };

  const out = [];
  let cursor = 0;
  const pushMd = (rawChunk, afterImage) => {
    if (!rawChunk || !rawChunk.trim()) return;
    let body = afterImage ? sanitizeSplitMdChunk(rawChunk) : rawChunk;
    if (!body.trim()) return;
    // Ensure reference links `[label][ref]` inside split segments keep resolving even if `[ref]: url`
    // was defined in a later segment at the bottom of the file.
    if (refBlock && /\[[^\[\]\n]+\]/.test(body) && !body.includes(refBlock)) {
      body = `${body}\n\n${refBlock}`;
    }
    out.push({ type: "md", text: body });
  };

  for (const offset of splitOffsets) {
    if (offset > cursor) pushMd(renderSlice(cursor, offset), out.length > 0);
    for (const seg of splits.get(offset)) out.push(seg);
    cursor = offset;
  }
  if (cursor < text.length) pushMd(renderSlice(cursor, text.length), out.length > 0);
  return out;
}

const DATA_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Resolves an image `src` or clicked link `href` inside a Markdown document located at `mdFilePath`.
export function resolveMarkdownTarget(rawTarget, mdFilePath, { preserveCoords = false } = {}) {
  if (typeof rawTarget !== "string") return null;
  const raw = rawTarget.trim();
  if (!raw || hasControl(raw)) return null;

  if (raw.startsWith("#")) return { kind: "anchor", hash: raw };

  const dataMatch = raw.match(/^data:(image\/[a-z0-9.+-]+)(;base64)?,([\s\S]+)$/i);
  if (dataMatch) {
    const mime = dataMatch[1].toLowerCase();
    const ext = DATA_EXT[mime];
    if (!ext) return null;
    const isBase64 = Boolean(dataMatch[2]);
    return {
      kind: "data",
      mime,
      ext,
      isBase64,
      payload: dataMatch[3],
    };
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return u.hostname ? { kind: "http", url: u.href } : null;
    } catch {
      return null;
    }
  }

  if (/^file:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.hostname && u.hostname.toLowerCase() !== "localhost") return null;
      const decoded = decodeURIComponent(u.pathname);
      if (!decoded.startsWith("/") || hasControl(decoded)) return null;
      const hashLine = preserveCoords ? parseHashLine(u.hash) : null;
      return { kind: "file", path: normalize(decoded), ...(hashLine ? { line: hashLine } : {}) };
    } catch {
      return null;
    }
  }

  if (/^sandbox:/i.test(raw)) {
    const uri = /^sandbox:(\/(?!\/)[^?#]+)(?:\?[^#]*)?(?:#(.*))?$/i.exec(raw);
    if (!uri) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(uri[1]);
    } catch {
      return null;
    }
    if (!decoded.startsWith("/") || decoded.startsWith("//") || hasControl(decoded)) return null;
    const hashLine = preserveCoords && uri[2] ? parseHashLine(`#${uri[2]}`) : null;
    return { kind: "file", path: normalize(decoded), ...(hashLine ? { line: hashLine } : {}) };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    return { kind: "scheme", url: raw };
  }

  // Strip query string and extract optional `#L12` or `:12:3` coordinates if `preserveCoords`.
  let clean = raw;
  let line = null;
  let column = null;

  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) {
    if (preserveCoords) line = parseHashLine(clean.slice(hashIdx));
    clean = clean.slice(0, hashIdx);
  }
  const qIdx = clean.indexOf("?");
  if (qIdx >= 0) clean = clean.slice(0, qIdx);

  if (preserveCoords && !line) {
    const coord = clean.match(/:(\d+)(?::(\d+))?$/);
    if (coord) {
      line = Number(coord[1]);
      column = coord[2] ? Number(coord[2]) : null;
      clean = clean.slice(0, coord.index);
    }
  }

  if (!clean) return hashIdx >= 0 ? { kind: "anchor", hash: raw.slice(hashIdx) } : null;

  const decoded = safeDecode(clean);
  if (hasControl(decoded)) return null;

  const coords = line ? { line, ...(column ? { column } : {}) } : {};

  if (decoded.startsWith("~/")) {
    const rest = normalize(`/${decoded.slice(2)}`).slice(1);
    return { kind: "file", path: rest ? `~/${rest}` : "~/", ...coords };
  }
  if (decoded.startsWith("/")) {
    const literal = clean !== decoded && clean.startsWith("/") ? normalize(clean) : null;
    return { kind: "file", path: normalize(decoded), ...(literal ? { fallbackPath: literal } : {}), ...coords };
  }

  const baseDir = dirOf(mdFilePath);
  if (baseDir.startsWith("~/")) {
    const rest = normalize(`/${baseDir.slice(2)}/${decoded}`).slice(1);
    return { kind: "file", path: rest ? `~/${rest}` : "~/", ...coords };
  }
  const resolved = normalize(`${baseDir}/${decoded}`);
  const literal = clean !== decoded ? normalize(`${baseDir}/${clean}`) : null;
  return { kind: "file", path: resolved, ...(literal && literal !== resolved ? { fallbackPath: literal } : {}), ...coords };
}

function parseHashLine(hash) {
  const m = String(hash ?? "").match(/^#L([1-9]\d*)(?:-L?\d+)?$/i);
  return m ? Number(m[1]) : null;
}
