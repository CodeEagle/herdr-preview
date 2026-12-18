// Licensed under the Apache License, Version 2.0.
// Pure Markdown image extraction, segmentation, and target resolution for herdr-preview.
// Herdr's TextView.markdown cannot load relative filesystem paths or arbitrary remote images,
// so we split Markdown into interleaved { type: "md", text } and { type: "image", ... } segments
// while accurately skipping fenced code blocks and inline backtick code spans.

import { normalize, hasControl } from "./model.js";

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
      lineInfos.push({ start, end, fenced: true });
      continue;
    }

    const openMatch = line.match(fenceOpenRe);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      // Backtick fences cannot contain backticks in their info string (CommonMark spec).
      if (marker[0] === "~" || !info.includes("`")) {
        fence = { char: marker[0], len: marker.length };
        lineInfos.push({ start, end, fenced: true });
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

    lineInfos.push({ start, end, fenced: false });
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
          if (p > segStart) safeRanges.push({ start: segStart, end: p });
          p = closeAt;
          segStart = p;
          continue;
        }
        p += tickLen;
        continue;
      }
      p++;
    }
    if (segStart <= region.end) safeRanges.push({ start: segStart, end: region.end });
  }

  return { refs, refBlock: refLines.join("\n"), safeRanges };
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

// Splits a Markdown document into ordered `{ type: "md", text }` and `{ type: "image", src, alt, title?, href? }` segments.
export function parseMarkdownSegments(markdown) {
  const text = String(markdown ?? "");
  if (!text) return [];
  const { refs, refBlock, safeRanges } = analyzeCodeAndRefs(text);
  const matches = [];

  for (const range of safeRanges) {
    let i = range.start;
    const limit = range.end;
    while (i < limit) {
      if (text[i] === "\\" && i + 1 < limit) {
        i += 2;
        continue;
      }

      // Linked Markdown image: `[![alt](img)](href)` or `[![alt][ref]][linkRef]`
      if (text[i] === "[" && text[i + 1] === "!" && text[i + 2] === "[") {
        let j = i + 1;
        const inner = parseBangImage(text, j, limit, refs);
        if (inner) {
          let k = inner.next;
          while (k < limit && (text[k] === " " || text[k] === "\t")) k++;
          if (k < limit && text[k] === "]") {
            const afterBracket = k + 1;
            if (afterBracket < limit && text[afterBracket] === "(") {
              const linkDest = parseParenDest(text, afterBracket, limit);
              if (linkDest) {
                matches.push({
                  start: i,
                  end: linkDest.next,
                  seg: {
                    type: "image",
                    src: inner.src,
                    alt: inner.alt,
                    ...(inner.title ? { title: inner.title } : {}),
                    href: linkDest.target,
                  },
                });
                i = linkDest.next;
                continue;
              }
            } else if (afterBracket < limit && text[afterBracket] === "[") {
              const linkRef = parseBracketed(text, afterBracket, limit);
              if (linkRef) {
                const hit = refs.get(normalizeRefKey(linkRef.content));
                if (hit) {
                  matches.push({
                    start: i,
                    end: linkRef.next,
                    seg: {
                      type: "image",
                      src: inner.src,
                      alt: inner.alt,
                      ...(inner.title ? { title: inner.title } : {}),
                      href: hit.target,
                    },
                  });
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
        const hit = parseBangImage(text, i, limit, refs);
        if (hit) {
          matches.push({
            start: i,
            end: hit.next,
            seg: {
              type: "image",
              src: hit.src,
              alt: hit.alt,
              ...(hit.title ? { title: hit.title } : {}),
            },
          });
          i = hit.next;
          continue;
        }
      }

      // HTML `<img ...>` or `<a href="..."><img ...></a>`
      if (text[i] === "<" && /^<(?:img|a)\b/i.test(text.slice(i, Math.min(limit, i + 8)))) {
        const htmlHit = parseHtmlImgAt(text, i, limit);
        if (htmlHit) {
          matches.push({
            start: i,
            end: htmlHit.next,
            seg: {
              type: "image",
              src: htmlHit.src,
              alt: htmlHit.alt,
              ...(htmlHit.title ? { title: htmlHit.title } : {}),
              ...(htmlHit.href ? { href: htmlHit.href } : {}),
            },
          });
          i = htmlHit.next;
          continue;
        }
      }

      i++;
    }
  }

  if (!matches.length) {
    return text.trim() ? [{ type: "md", text }] : [];
  }

  const out = [];
  let cursor = 0;
  const pushMd = (chunk) => {
    if (!chunk || !chunk.trim()) return;
    // Ensure reference links `[label][ref]` inside split segments keep resolving even if `[ref]: url`
    // was defined in a later segment at the bottom of the file.
    let body = chunk;
    if (refBlock && /\[[^\[\]\n]+\]/.test(chunk) && !chunk.includes(refBlock)) {
      body = `${chunk}\n\n${refBlock}`;
    }
    out.push({ type: "md", text: body });
  };

  for (const m of matches) {
    if (m.start > cursor) pushMd(text.slice(cursor, m.start));
    out.push(m.seg);
    cursor = m.end;
  }
  if (cursor < text.length) pushMd(text.slice(cursor));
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
