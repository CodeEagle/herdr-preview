// Combined and extended from jeffarese/herdr-remote-open (MIT) and herdrdev/herdr-app (Apache-2.0).
// Pure GPUI view builders for herdr-preview:
// - floatingBar: zero-latency Loading Pill (with native .spin(900) & cancel ×) + SSH Forwards Chip
// - viewer: floating image viewer (1:1 / Fit, ←/→ & mouse side buttons, copy, save, open externally)
// - markdownViewer: segmented Markdown + native image cards + Preview/Source toggle
// - htmlViewer: 3-mode WebKit Preview / selectable Reader / syntax-highlighted Source + Interactive WKWebView
// - codeViewer: floating read-only Editor with line selection
// - menu / gallery / forwardsList

import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, TextView, Scrollbar, Editor } from "gpui-base";
import { theme } from "herdr";
import { fit, fitWidth, IDLE_MS } from "./model.js";

const OVERLAY_CONTEXT = "HerdrPreviewOverlay";
const CLOSE_ACTION = "herdr_preview::close";

const overlayClosable = (el, act) =>
  el
    .key_context(OVERLAY_CONTEXT)
    .on_action(CLOSE_ACTION, (_e, cx) => {
      cx.stop_propagation();
      act.close?.(cx);
    });

const icon = (name) => `mods/herdr-preview/${name}.svg`;
const chrome = (name) => `mods/workspace-chrome/${name}.svg`;

const stop = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());

const sideButtons = (el, step) =>
  el.on_mouse_down("back", (_e, cx) => step(-1, cx)).on_mouse_down("forward", (_e, cx) => step(1, cx));

function button(t, id, name, tip, onClick, label, active = false) {
  return stop(
    h_flex()
      .id(id)
      .h(24)
      .px(label ? 8 : 5)
      .gap(5)
      .rounded(6)
      .items_center()
      .flex_none()
      .cursor_pointer()
      .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!active, (el) => el.text_color(t.muted))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .accessibility_label(tip)
      .role("button")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      }),
  )
    .when(Boolean(name), (el) => el.child(svg(icon(name)).size(13.5).flex_none()))
    .when(Boolean(label), (el) => el.child(div().text_size(11.5).whitespace_nowrap().child(label)));
}

function modeSwitch(t, prefix, current, modes, onSelect) {
  return stop(
    h_flex()
      .id(`${prefix}-modes`)
      .h(24)
      .p(2)
      .gap(2)
      .rounded(6)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .items_center()
      .flex_none(),
  ).children(
    modes.map((m) => {
      const active = current === m.key;
      return h_flex()
        .id(`${prefix}-mode-${m.key}`)
        .h(20)
        .px(7)
        .gap(4)
        .rounded(4)
        .items_center()
        .cursor_pointer()
        .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
        .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .tooltip(m.tip)
        .accessibility_label(m.tip)
        .role("button")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onSelect(m.key, cx);
        })
        .when(Boolean(m.icon), (el) => el.child(svg(icon(m.icon)).size(12).flex_none()))
        .child(div().text_size(11).whitespace_nowrap().child(m.label));
    }),
  );
}

// ---------------------------------------------------------------------------
// Bottom-center floating block: Loading Pill + SSH Port Forwards Chip

export function floatingBar(ui) {
  const loads = ui.loads ?? [];
  const list = ui.forwards ?? [];
  if (!loads.length && !list.length) return div().id("hp-idle");

  const t = theme();
  const vertical = Boolean(ui.vertical);
  const lead = loads[loads.length - 1] ?? null;
  const extraCount = loads.length > 1 ? ` (+${loads.length - 1})` : "";
  const loadText = lead ? `${lead.stage}${lead.machine ? ` · ${lead.machine}` : ""}${extraCount}` : "";

  const loadPill = lead
    ? h_flex()
        .id("hp-loading-pill")
        .h(26)
        .pl(10)
        .pr(5)
        .gap(7)
        .items_center()
        .text_size(11.5)
        .text_color(t.foreground)
        .child(svg("mods/herdr-preview/spinner.svg").size(13).flex_none().text_color(t.accent).spin(750))
        .child(div().max_w(260).truncate().whitespace_nowrap().font_medium().child(lead.stage))
        .when(Boolean(lead.machine), (el) =>
          el.child(
            div()
              .flex_none()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(t.surface)
              .text_size(10.5)
              .text_color(t.muted)
              .whitespace_nowrap()
              .child(lead.machine),
          ),
        )
        .when(loads.length > 1, (el) =>
          el.child(div().flex_none().text_size(10.5).text_color(t.dim).whitespace_nowrap().child(`+${loads.length - 1}`)),
        )
        .child(
          stop(
            h_flex()
              .id("hp-loading-cancel")
              .size(18)
              .rounded(4)
              .items_center()
              .justify_center()
              .flex_none()
              .cursor_pointer()
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Cancel loading")
              .accessibility_label("Cancel loading")
              .role("button")
              .on_click((_e, cx) => {
                cx.stop_propagation();
                ui.act.cancelLoad(lead.id, cx);
              }),
          ).child(svg(icon("x")).size(11.5)),
        )
    : null;

  const fwLabel =
    list.length === 1
      ? `:${list[0].remotePort && list[0].remotePort !== list[0].port ? `${list[0].port}→${list[0].remotePort}` : list[0].port} ${list[0].machine}`
      : `${list.length} forwards`;
  const fwChip = list.length
    ? stop(
        h_flex()
          .id("hp-forwards-chip")
          .h(26)
          .px(9)
          .gap(6)
          .items_center()
          .cursor_pointer()
          .rounded(6)
          .text_size(11.5)
          .text_color(t.foreground)
          .hover((s) => s.bg(t.hover))
          .tooltip("Ports forwarded from other machines. Click to see or stop them.")
          .on_click((_e, cx) => ui.act.list(cx)),
      )
        .child(svg(icon("forward")).size(13).flex_none().text_color(t.accent))
        .child(div().whitespace_nowrap().child(fwLabel))
    : null;

  const root = vertical ? v_flex().id("hp-float").items_stretch().gap(2) : h_flex().id("hp-float").items_center().gap(2);
  return root
    .when(Boolean(loadPill), (el) => el.child(loadPill))
    .when(Boolean(loadPill && fwChip), (el) =>
      el.child(vertical ? div().mx(8).h(1).bg(t.border) : div().my(5).w(1).h(14).bg(t.border)),
    )
    .when(Boolean(fwChip), (el) => el.child(fwChip));
}

// ---------------------------------------------------------------------------
// Image viewer (`view: "image"`)

export function viewer(ui) {
  const t = theme();
  const p = ui.props;
  const from = p.machine ?? "this Mac";
  const natural = p.w > 0 && p.h > 0 ? { w: p.w, h: p.h } : null;
  const base =
    natural ??
    (ui.body && ui.body.width > 32 && ui.body.height > 32
      ? { w: Math.round(ui.body.width - 16), h: Math.round(ui.body.height - 16) }
      : null);
  const scale = typeof ui.scale === "number" && Number.isFinite(ui.scale) ? ui.scale : 1;
  const fitScale = typeof ui.fitScale === "number" && Number.isFinite(ui.fitScale) ? ui.fitScale : 1;
  const pct = Math.max(1, Math.round(scale * 100));
  const setList = Array.isArray(p.set?.items) ? p.set.items : Array.isArray(p.set?.paths) ? p.set.paths : null;
  const set = setList && setList.length > 1 && Number.isInteger(p.set?.at) ? { total: setList.length, at: p.set.at } : null;

  const dispW = base ? Math.max(16, Math.round(base.w * scale)) : null;
  const dispH = base ? Math.max(16, Math.round(base.h * scale)) : null;
  const pic = dispW && dispH ? image(p.file).w(dispW).h(dispH).flex_none() : image(p.file).size_full();
  const canvasW = dispW ? Math.max(dispW + 16, Math.floor(ui.body?.width ?? 0)) : null;
  const canvasH = dispH ? Math.max(dispH + 16, Math.floor(ui.body?.height ?? 0)) : null;

  const bar = h_flex()
    .id("ro-bar")
    .h(ui.barHeight)
    .flex_none()
    .w_full()
    .pl(12)
    .pr(6)
    .gap(4)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(icon("image")).size(14).flex_none().text_color(t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(6)
        .items_baseline()
        .child(div().flex_shrink_0().font_semibold().whitespace_nowrap().child(p.name))
        .child(
          div()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(t.dim)
            .tooltip(p.path || p.name)
            .child(
              ui.note ??
                `${from}${natural ? ` · ${natural.w}×${natural.h}` : ""}${set ? ` · ${set.at + 1} of ${set.total}` : ""}`,
            ),
        ),
    )
    .when(Boolean(set), (el) =>
      el
        .child(button(t, "ro-prev", "prev", "Previous image (←, or mouse back)", (cx) => ui.act.step(-1, cx)))
        .child(button(t, "ro-next", "next", "Next image (→, or mouse forward)", (cx) => ui.act.step(1, cx))),
    )
    .child(button(t, "ro-zoom-out", null, "Zoom out (− or pinch)", (cx) => ui.act.zoomBy(0.8, cx), "−"))
    .child(
      button(
        t,
        "ro-zoom-pct",
        null,
        ui.fit
          ? fitScale >= 0.95
            ? "Zoom to 200% (or double-click)"
            : "Actual size 1:1 (or press 1)"
          : "Fit to window (0 / F / Space)",
        (cx) => ui.act.toggleFit(cx),
        `${pct}%`,
        !ui.fit,
      ),
    )
    .child(button(t, "ro-zoom-in", null, "Zoom in (+ or pinch)", (cx) => ui.act.zoomBy(1.25, cx), "+"))
    .child(
      button(
        t,
        "ro-fit",
        "fit",
        ui.fit ? "Fitted to window (click for 1:1 / zoom)" : "Fit to window (0 / F)",
        (cx) => (ui.fit ? ui.act.toggleFit(cx) : ui.act.fitToWindow(cx)),
        null,
        ui.fit,
      ),
    )
    .child(button(t, "ro-copy", "copy", "Copy image", (cx) => ui.act.copy(cx)))
    .child(button(t, "ro-save", "download", "Save to Downloads", (cx) => ui.act.save(cx)))
    .when(Boolean(p.terminal), (el) =>
      el.child(button(t, "ro-gallery-btn", "gallery", "All files in this terminal", (cx) => ui.act.gallery(cx))),
    )
    .child(
      button(
        t,
        "ro-folder",
        "folder",
        p.machine ? "Open cached folder in Finder" : "Open containing folder in Finder",
        (cx) => ui.act.revealFolder(cx),
      ),
    )
    .child(button(t, "ro-open", "external", "Open in default app", (cx) => ui.act.openApp(cx)))
    .child(button(t, "ro-close", "x", `Close (${ui.closeHint ?? "Esc"})`, (cx) => ui.act.close(cx)));

  const innerPic = h_flex()
    .id("ro-pic")
    .when(Boolean(canvasW && canvasH), (el) => el.w(canvasW).h(canvasH).flex_none())
    .when(!canvasW || !canvasH, (el) => el.size_full())
    .p(8)
    .items_center()
    .justify_center()
    .child(pic);

  const body = div()
    .id("ro-body")
    .flex_1()
    .min_h(0)
    .w_full()
    .relative()
    .overflow_hidden()
    .bg(t.canvas ?? t.background)
    .on_size_change((size, cx) => ui.act.size(size, cx))
    .on_pinch((e, cx) => ui.act.pinch(e, cx))
    .on_scroll_wheel((e, cx) => ui.act.wheel(e, cx))
    .child(
      stop(
        div()
          .id("ro-scroll")
          .absolute()
          .inset_0()
          .overflow_scroll()
          .on_click((e, cx) => {
            if (e.click_count === 2) {
              cx.stop_propagation();
              ui.act.toggleFit(cx);
            }
          })
          .child(innerPic),
      ),
    );

  return sideButtons(
    overlayClosable(
      v_flex()
        .id("ro-viewer")
        .size_full()
        .bg(t.background)
        .text_color(t.foreground)
        .text_size(12.5)
        .track_focus(ui.handle)
        .on_key_down((e, cx) => ui.act.key(e, cx)),
      ui.act,
    ),
    (d, cx) => ui.act.step(d, cx),
  )
    .child(bar)
    .child(body);
}

// ---------------------------------------------------------------------------
// Shared inline image card renderer for Markdown & HTML Reader modes

function renderImageSegmentCard(t, prefix, seg, i, availW, act, cardW = null) {
  if (!seg.rel) {
    const canRetry = typeof act.reload === "function";
    const errText = seg.error ? `${seg.error} · ${seg.src}` : seg.src;
    const tip = `${seg.error || "Image unavailable"}\n${seg.src}${canRetry ? "\nClick to retry (⌘R)" : ""}`;
    const card = h_flex()
      .id(`${prefix}-img-err-${i}`)
      .when(!cardW, (el) => el.w_full())
      .when(Boolean(cardW), (el) => el.w(cardW).flex_none())
      .px(12)
      .py(10)
      .gap(9)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .items_center()
      .when(canRetry, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.border_color(t.accent))
          .tooltip(tip)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            act.reload(cx);
          }),
      )
      .child(svg(icon("image")).size(15).flex_none().text_color(t.blocked))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            div()
              .text_size(12)
              .font_medium()
              .text_color(t.foreground)
              .truncate()
              .child(seg.alt ? `Image unavailable: ${seg.alt}` : "Image unavailable"),
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .truncate()
              .tooltip(tip)
              .child(errText),
          ),
      )
      .when(canRetry, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(7)
            .h(22)
            .gap(4)
            .rounded(5)
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .items_center()
            .text_size(11)
            .text_color(t.muted)
            .child(svg(icon("refresh")).size(11).flex_none())
            .child(div().whitespace_nowrap().child("Retry")),
        ),
      );
    return canRetry ? stop(card) : card;
  }

  const sized = seg.w > 0 && seg.h > 0 ? fit(seg.w, seg.h, availW, 640) : null;
  const pic = sized ? image(seg.rel).w(sized.w).h(sized.h).flex_none() : image(seg.rel).w_full().max_h(440);
  const hasFooter = Boolean(seg.alt || sized || seg.href);

  return stop(
    v_flex()
      .id(`${prefix}-img-${i}`)
      .when(!cardW, (el) => el.w_full())
      .when(Boolean(cardW), (el) => el.w(cardW).flex_none())
      .p(10)
      .gap(6)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .cursor_pointer()
      .hover((s) => s.border_color(t.accent))
      .tooltip("Click to inspect full image (←/→ steps through images in this document)")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        act.openDocImage(seg.docImageIndex ?? 0, cx);
      }),
  )
    .child(h_flex().w_full().items_center().justify_center().child(pic))
    .when(hasFooter, (el) =>
      el.child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .justify_between()
          .text_size(11)
          .text_color(t.dim)
          .child(div().flex_1().min_w(0).truncate().child(seg.alt || seg.src))
          .when(Boolean(sized), (f) => f.child(div().flex_none().child(`${seg.w}×${seg.h}`)))
          .when(Boolean(seg.href), (f) =>
            f.child(
              stop(
                h_flex()
                  .id(`${prefix}-img-link-${i}`)
                  .px(6)
                  .h(18)
                  .gap(3)
                  .rounded(4)
                  .items_center()
                  .text_color(t.accent)
                  .hover((s) => s.bg(t.hover))
                  .tooltip(`Open link: ${seg.href}`)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    act.link(seg.href, cx);
                  }),
              )
                .child(svg(icon("external")).size(10))
                .child(div().child("Link")),
            ),
          ),
      ),
    );
}

// ---------------------------------------------------------------------------
// Markdown viewer (`view: "markdown"`): Preview (segmented text + native images) | Source

export function markdownViewer(ui) {
  const t = theme();
  const p = ui.props;
  const from = p.machine ?? "this Mac";
  const loadedImgs = Array.isArray(p.docImages) ? p.docImages.length : 0;
  const totalImgs = Number(p.totalImages) || 0;
  const imgMeta =
    totalImgs > 0
      ? loadedImgs === totalImgs
        ? ` · ${totalImgs} image${totalImgs === 1 ? "" : "s"}`
        : ` · ${loadedImgs}/${totalImgs} images`
      : "";

  const bar = h_flex()
    .id("ro-bar")
    .h(ui.barHeight)
    .flex_none()
    .w_full()
    .pl(12)
    .pr(6)
    .gap(4)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(icon("markdown")).size(14).flex_none().text_color(t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(6)
        .items_baseline()
        .child(div().flex_shrink_0().font_semibold().whitespace_nowrap().child(p.name))
        .child(
          div()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(t.dim)
            .tooltip(p.path || p.name)
            .child(ui.note ?? `${from}${imgMeta}`),
        ),
    )
    .child(
      modeSwitch(
        t,
        "ro-md",
        ui.mode,
        [
          { key: "preview", label: "Preview", icon: "eye", tip: "Rendered Markdown with images" },
          { key: "source", label: "Source", icon: "code", tip: "Syntax-highlighted Markdown source" },
        ],
        (next, cx) => ui.act.setMode(next, cx),
      ),
    )
    .child(button(t, "ro-md-reload", "refresh", "Reload Markdown & images (⌘R)", (cx) => ui.act.reload?.(cx)))
    .child(button(t, "ro-copy", "copy", "Copy Markdown", (cx) => ui.act.copyText(cx)))
    .child(button(t, "ro-save", "download", "Save to Downloads", (cx) => ui.act.save(cx)))
    .when(Boolean(p.terminal), (el) =>
      el.child(button(t, "ro-gallery-btn", "gallery", "All files in this terminal", (cx) => ui.act.gallery(cx))),
    )
    .child(
      button(
        t,
        "ro-folder",
        "folder",
        p.machine ? "Open cached folder in Finder" : "Open containing folder in Finder",
        (cx) => ui.act.revealFolder(cx),
      ),
    )
    .child(button(t, "ro-open", "external", "Open in default app", (cx) => ui.act.openApp(cx)))
    .child(button(t, "ro-close", "x", `Close (${ui.closeHint ?? "Esc"})`, (cx) => ui.act.close(cx)));

  let body;
  if (ui.mode === "source" && ui.sourceEditor) {
    body = Editor.new(ui.sourceEditor)
      .font_family(ui.fontFamily)
      .text_size(ui.fontSize)
      .flex_1()
      .min_h(0)
      .w_full();
  } else {
    const segs = Array.isArray(p.segments) && p.segments.length ? p.segments : [{ type: "md", text: p.text ?? "" }];
    const contentW = Math.max(240, Math.floor((ui.body?.width ?? 780) - 44));
    const availW = Math.max(220, contentW - 24);
    const colCardW = Math.floor((contentW - 8) / 2);
    const colImgW = Math.max(120, colCardW - 24);
    const children = [];
    for (let i = 0; i < segs.length; ) {
      if (segs[i].type === "image") {
        const startIdx = i;
        const group = [];
        while (i < segs.length && segs[i].type === "image") {
          group.push({ seg: segs[i], idx: i });
          i++;
        }
        if (group.length === 1) {
          children.push(renderImageSegmentCard(t, "ro-md", group[0].seg, group[0].idx, availW, ui.act));
        } else {
          children.push(
            h_flex()
              .id(`ro-md-imggroup-${startIdx}`)
              .w_full()
              .flex_wrap()
              .gap(8)
              .items_start()
              .children(
                group.map(({ seg, idx }) => {
                  const wide = !seg.rel || (seg.w > 0 && seg.w > colImgW * 1.45);
                  return renderImageSegmentCard(t, "ro-md", seg, idx, wide ? availW : colImgW, ui.act, wide ? null : colCardW);
                }),
              ),
          );
        }
        continue;
      }
      const seg = segs[i];
      children.push(
        TextView.markdown(`ro-md-seg-${i}`, seg.text ?? "")
          .selectable(true)
          .on_link_click((url, cx) => ui.act.link(url, cx))
          .w_full()
          .text_size(13.5)
          .text_color(t.foreground),
      );
      i++;
    }

    body = div()
      .id("ro-md-wrap")
      .flex_1()
      .min_h(0)
      .w_full()
      .relative()
      .on_size_change((size, cx) => ui.act.size(size, cx))
      .child(
        stop(
          v_flex()
            .id("ro-md-scroll")
            .absolute()
            .inset_0()
            .overflow_y_scroll()
            .px(22)
            .py(16)
            .gap(12)
            .children(children),
        ),
      )
      .child(Scrollbar.vertical("ro-md-scroll").absolute().inset_0());
  }

  return overlayClosable(
    v_flex()
      .id("ro-markdown")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(ui.handle)
      .on_key_down((e, cx) => ui.act.key(e, cx)),
    ui.act,
  )
    .child(bar)
    .child(body);
}

// ---------------------------------------------------------------------------
// HTML viewer (`view: "html"`): Preview (WebKit PNG) | Reader (TextView.html + images) | Source

export function htmlViewer(ui) {
  const t = theme();
  const p = ui.props;
  const from = p.machine ?? "this Mac";
  const metaParts = [from];
  if (p.pageTitle && p.pageTitle !== p.name) metaParts.unshift(p.pageTitle);
  if (ui.mode === "preview" && p.snapW > 0 && p.snapH > 0) metaParts.push(`${p.snapW}×${p.snapH}`);

  const bar = h_flex()
    .id("ro-bar")
    .h(ui.barHeight)
    .flex_none()
    .w_full()
    .pl(12)
    .pr(6)
    .gap(4)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(icon("html")).size(14).flex_none().text_color(t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(6)
        .items_baseline()
        .child(div().flex_shrink_0().font_semibold().whitespace_nowrap().child(p.name))
        .child(
          div()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(t.dim)
            .tooltip(p.path || p.name)
            .child(ui.note ?? metaParts.join(" · ")),
        ),
    )
    .child(
      modeSwitch(
        t,
        "ro-html",
        ui.mode,
        [
          { key: "preview", label: "Preview", icon: "eye", tip: "Full WebKit CSS/JS/Canvas/SVG render" },
          { key: "reader", label: "Reader", icon: "book", tip: "Selectable text & native images" },
          { key: "source", label: "Source", icon: "code", tip: "Syntax-highlighted HTML source" },
        ],
        (next, cx) => ui.act.setMode(next, cx),
      ),
    )
    .when(ui.mode === "preview" && Boolean(p.snapshot), (el) =>
      el.child(
        button(
          t,
          "ro-html-fit",
          ui.fit ? null : "fit",
          ui.fit ? "Actual snapshot width (1:1)" : "Fit page width to window",
          (cx) => ui.act.toggleFit(cx),
          ui.fit ? "1:1" : "Fit",
        ),
      ),
    )
    .child(
      button(
        t,
        "ro-html-interactive",
        "window",
        "Open interactive macOS WebKit window (live clicks, JS, zoom)",
        (cx) => ui.act.openInteractive(cx),
        "Interactive",
      ),
    )
    .child(
      button(
        t,
        "ro-folder",
        "folder",
        p.machine ? "Open cached folder in Finder" : "Open containing folder in Finder",
        (cx) => ui.act.revealFolder(cx),
      ),
    )
    .child(button(t, "ro-html-browser", "external", "Open in system default browser", (cx) => ui.act.openApp(cx), "Browser"))
    .child(button(t, "ro-copy", "copy", "Copy HTML source", (cx) => ui.act.copyText(cx)))
    .child(button(t, "ro-save", "download", "Save HTML to Downloads", (cx) => ui.act.save(cx)))
    .child(button(t, "ro-close", "x", `Close (${ui.closeHint ?? "Esc"})`, (cx) => ui.act.close(cx)));

  let body;
  if (ui.mode === "source" && ui.sourceEditor) {
    body = Editor.new(ui.sourceEditor)
      .font_family(ui.fontFamily)
      .text_size(ui.fontSize)
      .flex_1()
      .min_h(0)
      .w_full();
  } else if (ui.mode === "preview") {
    if (p.snapshot) {
      const availW = Math.max(240, Math.floor((ui.body?.width ?? 900) - 24));
      const scaled = ui.fit && p.snapW > 0 && p.snapH > 0 ? fitWidth(p.snapW, p.snapH, availW) : null;
      const snapImg = scaled
        ? image(p.snapshot).w(scaled.w).h(scaled.h).flex_none()
        : p.snapW > 0 && p.snapH > 0
          ? image(p.snapshot).w(p.snapW).h(p.snapH).flex_none()
          : image(p.snapshot).w_full();

      body = div()
        .id("ro-html-snap-wrap")
        .flex_1()
        .min_h(0)
        .w_full()
        .relative()
        .bg(t.canvas ?? t.background)
        .on_size_change((size, cx) => ui.act.size(size, cx))
        .child(
          stop(
            v_flex()
              .id("ro-html-snap-scroll")
              .absolute()
              .inset_0()
              .when(ui.fit, (el) => el.overflow_y_scroll())
              .when(!ui.fit, (el) => el.overflow_scroll())
              .p(12)
              .items_center()
              .child(div().rounded(6).overflow_hidden().border_1().border_color(t.border).child(snapImg)),
          ),
        )
        .child(Scrollbar.vertical("ro-html-snap-scroll").absolute().inset_0());
    } else {
      body = v_flex()
        .id("ro-html-no-snap")
        .flex_1()
        .w_full()
        .p(24)
        .gap(10)
        .items_center()
        .justify_center()
        .text_color(t.muted)
        .child(div().font_medium().text_color(t.foreground).child("WebKit snapshot wasn't available for this page."))
        .child(div().text_size(12).text_color(t.dim).child("Switch to Reader for inline text, or click Interactive to open a live WebKit window."))
        .child(
          h_flex()
            .gap(8)
            .mt(4)
            .child(button(t, "ro-fallback-reader", "book", "Switch to Reader view", (cx) => ui.act.setMode("reader", cx), "Open Reader"))
            .child(button(t, "ro-fallback-win", "window", "Open interactive WebKit window", (cx) => ui.act.openInteractive(cx), "Open Interactive")),
        );
    }
  } else {
    // Reader mode
    const segs = Array.isArray(p.readerSegments) ? p.readerSegments : [];
    const availW = Math.max(220, Math.floor((ui.body?.width ?? 860) - 68));
    const children = segs.length
      ? segs.map((seg, i) => {
          if (seg.type === "image") {
            return renderImageSegmentCard(t, "ro-html-r", seg, i, availW, ui.act);
          }
          return TextView.html(`ro-html-seg-${i}`, seg.html ?? "")
            .selectable(true)
            .on_link_click((url, cx) => ui.act.link(url, cx))
            .w_full()
            .text_size(13.5)
            .text_color(t.foreground);
        })
      : [
          div()
            .p(12)
            .text_size(12.5)
            .text_color(t.dim)
            .child("This page renders dynamically via JavaScript/Canvas. Use Preview or Interactive mode to view it."),
        ];

    body = div()
      .id("ro-html-reader-wrap")
      .flex_1()
      .min_h(0)
      .w_full()
      .relative()
      .on_size_change((size, cx) => ui.act.size(size, cx))
      .child(
        stop(
          v_flex()
            .id("ro-html-reader-scroll")
            .absolute()
            .inset_0()
            .overflow_y_scroll()
            .px(22)
            .py(16)
            .gap(12)
            .children(children),
        ),
      )
      .child(Scrollbar.vertical("ro-html-reader-scroll").absolute().inset_0());
  }

  return overlayClosable(
    v_flex()
      .id("ro-html-viewer")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(ui.handle)
      .on_key_down((e, cx) => ui.act.key(e, cx)),
    ui.act,
  )
    .child(bar)
    .when(Boolean(p.snapshotNote), (el) =>
      el.child(
        div()
          .id("ro-html-banner")
          .flex_none()
          .w_full()
          .px(12)
          .py(5)
          .text_size(11.5)
          .bg(t.surface)
          .border_b(1)
          .border_color(t.border)
          .text_color(t.muted)
          .child(p.snapshotNote),
      ),
    )
    .child(body);
}

// ---------------------------------------------------------------------------
// Floating Code viewer (`view: "code"`)

export function codeViewer(ui) {
  const t = theme();
  const p = ui.props;
  const from = p.machine ?? "this Mac";
  const loc = p.line ? `:${p.line}${p.column ? `:${p.column}` : ""}` : "";

  const bar = h_flex()
    .id("ro-bar")
    .h(ui.barHeight)
    .flex_none()
    .w_full()
    .pl(12)
    .pr(6)
    .gap(4)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(icon("code")).size(14).flex_none().text_color(t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(6)
        .items_baseline()
        .child(div().flex_shrink_0().font_semibold().whitespace_nowrap().child(`${p.name}${loc}`))
        .child(
          div()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(t.dim)
            .tooltip(p.path || p.name)
            .child(ui.note ?? `${from} · ${p.path ?? ""}`),
        ),
    )
    .child(button(t, "ro-wrap", null, "Toggle soft wrap", (cx) => ui.act.toggleWrap(cx), ui.wrap ? "No wrap" : "Wrap", ui.wrap))
    .child(button(t, "ro-copy", "copy", "Copy file contents", (cx) => ui.act.copyText(cx)))
    .child(button(t, "ro-save", "download", "Save to Downloads", (cx) => ui.act.save(cx)))
    .child(
      button(
        t,
        "ro-folder",
        "folder",
        p.machine ? "Open cached folder in Finder" : "Open containing folder in Finder",
        (cx) => ui.act.revealFolder(cx),
      ),
    )
    .child(button(t, "ro-open", "external", "Open in default app", (cx) => ui.act.openApp(cx)))
    .child(button(t, "ro-close", "x", `Close (${ui.closeHint ?? "Esc"})`, (cx) => ui.act.close(cx)));

  const body = ui.codeEditor
    ? Editor.new(ui.codeEditor).font_family(ui.fontFamily).text_size(ui.fontSize).flex_1().min_h(0).w_full()
    : div().p(16).text_color(t.dim).child("Unable to display editor.");

  return overlayClosable(
    v_flex()
      .id("ro-code-viewer")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(ui.handle)
      .on_key_down((e, cx) => ui.act.key(e, cx)),
    ui.act,
  )
    .child(bar)
    .child(body);
}

// ---------------------------------------------------------------------------
// Terminal right-click menu & Codex links dialog

export const MENU_ROW = 31;

export function menu(ui) {
  const t = theme();
  const list = ui.items;
  return overlayClosable(
    v_flex()
      .id("ro-menu")
      .track_focus(ui.handle)
      .size_full()
      .min_h(0)
      .overflow_y_scroll()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => ui.act.key(e, cx)),
    ui.act,
  )
    .when(Boolean(ui.heading), (el) =>
      el.child(div().flex_none().px(9).py(7).font_semibold().text_color(t.foreground).truncate().child(ui.heading)),
    )
    .children(
      list.map((it, i) =>
        v_flex()
          .flex_none()
          .when(i > 0 && it.sep, (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
          .child(
            h_flex()
              .id(`mi-${i}`)
              .h(it.detail ? 45 : MENU_ROW)
              .px(8)
              .gap(9)
              .rounded(7)
              .items_center()
              .text_color(t.foreground)
              .when(i === ui.at, (el) => el.bg(t.selected))
              .when(it.busy, (el) => el.loop("opacity", { from: 0.45, to: 1, period: 900 }))
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => ui.act.choose(i, cx))
              .child(svg(it.file ? icon(it.file) : chrome(it.icon)).size(14).flex_none().text_color(t.muted))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .tooltip(it.tip ?? it.label)
                  .child(div().truncate().child(it.label))
                  .when(Boolean(it.detail), (el) => el.child(div().truncate().text_size(11).text_color(t.muted).child(it.detail))),
              )
              .child(div().flex_none().text_size(11).text_color(t.dim).child(it.hint ?? "")),
          ),
      ),
    )
    .when(Boolean(ui.note), (el) => el.child(div().px(8).py(6).text_size(11.5).text_color(t.dim).child(ui.note)));
}

// ---------------------------------------------------------------------------
// Gallery window (images, Markdown, HTML)

export const TILE_W = 196;
export const TILE_PIC_H = 124;

function tile(t, it, i, ui) {
  const room = it.thumb ? fit(it.w, it.h, TILE_W - 12, TILE_PIC_H) : null;
  const fallbackIcon =
    it.kind === "markdown"
      ? "markdown"
      : it.kind === "html"
        ? "html"
        : it.kind === "video"
          ? "video"
          : it.state === "failed"
            ? "x"
            : "image";
  const pic = it.thumb
    ? image(it.thumb).w(room.w).h(room.h).flex_none()
    : v_flex()
        .items_center()
        .justify_center()
        .gap(5)
        .child(
          svg(icon(fallbackIcon))
            .size(24)
            .text_color(t.dim)
            .when(it.state === "wait", (el) => el.loop("opacity", { from: 0.4, to: 1, period: 1100 })),
        )
        .when(it.kind === "markdown" || it.kind === "html" || it.kind === "video", (el) =>
          el.child(div().text_size(10).text_color(t.dim).child(it.kind.toUpperCase())),
        );
  return stop(
    v_flex()
      .id(`gt-${i}`)
      .w(TILE_W)
      .flex_none()
      .p(6)
      .gap(5)
      .rounded(8)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .when(it.busy, (el) => el.loop("opacity", { from: 0.45, to: 1, period: 900 }))
      .tooltip(it.state === "failed" ? `${it.path}\n${it.why ?? "Couldn't make a preview."}` : it.path)
      .accessibility_label(`Open ${it.name}`)
      .role("button")
      .on_click((_e, cx) => ui.act.open(it.path, cx)),
  )
    .child(h_flex().id(`gp-${i}`).h(TILE_PIC_H).w_full().rounded(6).bg(t.surface).items_center().justify_center().child(pic))
    .child(div().w_full().truncate().px(2).text_size(11.5).text_color(t.foreground).child(it.name));
}

export function gallery(ui) {
  const t = theme();
  const tiles = ui.tiles;
  const bar = h_flex()
    .id("ro-bar")
    .h(ui.barHeight)
    .flex_none()
    .w_full()
    .pl(12)
    .pr(6)
    .gap(4)
    .items_center()
    .border_b(1)
    .border_color(t.border)
    .child(svg(icon("gallery")).size(14).flex_none().text_color(t.muted))
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(6)
        .items_baseline()
        .child(div().flex_shrink_0().font_semibold().whitespace_nowrap().child("All files"))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).tooltip(ui.from).child(ui.status)),
    )
    .child(button(t, "ro-reload", "refresh", "Look again (R)", (cx) => ui.act.reload(cx)))
    .child(button(t, "ro-close", "x", `Close (${ui.closeHint ?? "Esc"})`, (cx) => ui.act.close(cx)));

  const body = div()
    .flex_1()
    .min_h(0)
    .w_full()
    .relative()
    .bg(t.canvas ?? t.background)
    .child(
      stop(v_flex().id("ro-gallery-body").absolute().inset_0().overflow_y_scroll()).child(
        tiles.length
          ? h_flex().w_full().flex_wrap().items_start().gap(8).p(10).children(tiles.map((it, i) => tile(t, it, i, ui)))
          : div().p(18).text_size(12.5).text_color(t.dim).child(ui.empty ?? ""),
      ),
    )
    .child(Scrollbar.vertical("ro-gallery-body").absolute().inset_0());

  return sideButtons(
    overlayClosable(
      v_flex()
        .id("ro-gallery")
        .size_full()
        .bg(t.background)
        .text_color(t.foreground)
        .text_size(12.5)
        .track_focus(ui.handle)
        .on_key_down((e, cx) => ui.act.key(e, cx)),
      ui.act,
    ),
    (d, cx) => ui.act.step(d, cx),
  )
    .child(bar)
    .when(Boolean(ui.problem), (el) =>
      el.child(
        div()
          .id("ro-problem")
          .flex_none()
          .w_full()
          .px(12)
          .py(6)
          .text_size(12)
          .bg(t.surface)
          .text_color(t.foreground)
          .truncate()
          .tooltip(ui.problem ?? "")
          .child(ui.problem ?? ""),
      ),
    )
    .child(body);
}

// ---------------------------------------------------------------------------
// SSH Port Forwards list popup / dialog

const left = (r, now) => {
  if (r.until) return `sign-in, ${Math.max(0, Math.ceil((r.until - now) / 60_000))} min left`;
  if (r.inUse) return "in use";
  return `unused, stops in ${Math.max(1, Math.ceil((IDLE_MS - (r.idleMs ?? 0)) / 60_000))} min`;
};

export const FORWARD_ROW = 44;

export function forwardsList(ui) {
  const t = theme();
  const now = ui.now;
  const rows = ui.forwards.map((r) =>
    h_flex()
      .id(`fw-${r.port}`)
      .h(FORWARD_ROW)
      .px(8)
      .gap(8)
      .rounded(7)
      .items_center()
      .hover((s) => s.bg(t.hover))
      .child(svg(icon("forward")).size(14).flex_none().text_color(t.accent))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(
            div()
              .font_semibold()
              .truncate()
              .child(
                r.remotePort && r.remotePort !== r.port
                  ? `localhost:${r.port} → :${r.remotePort}`
                  : `localhost:${r.port}`,
              ),
          )
          .child(div().text_size(11).text_color(t.dim).truncate().child(`${r.machine} · ${left(r, now)}`)),
      )
      .child(button(t, `fw-open-${r.port}`, "external", `Open localhost:${r.port}`, (cx) => ui.act.open(r, cx)))
      .child(button(t, `fw-stop-${r.port}`, "x", "Stop this forward", (cx) => ui.act.stop(r, cx))),
  );
  return overlayClosable(
    v_flex()
      .id("ro-forwards")
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.5)
      .text_color(t.foreground)
      .track_focus(ui.handle)
      .on_key_down((e, cx) => ui.act.key(e, cx)),
    ui.act,
  )
    .child(
      div()
        .px(8)
        .pt(4)
        .pb(6)
        .text_size(11.5)
        .text_color(t.dim)
        .child(rows.length ? "Ports forwarded to this Mac" : "No ports are forwarded."),
    )
    .children(rows)
    .when(rows.length > 1, (el) =>
      el.child(div().mx(7).my(4).h(1).bg(t.border)).child(
        h_flex()
          .id("fw-stop-all")
          .h(MENU_ROW)
          .px(8)
          .gap(9)
          .rounded(7)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => ui.act.stopAll(cx))
          .child(svg(icon("x")).size(14).flex_none().text_color(t.muted))
          .child(div().child("Stop all")),
      ),
    )
    .when(Boolean(ui.act.gallery), (el) =>
      el
        .child(div().mx(7).my(4).h(1).bg(t.border))
        .child(
          h_flex()
            .id("fw-open-gallery")
            .h(MENU_ROW)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => ui.act.gallery(cx))
            .child(svg(icon("gallery")).size(14).flex_none().text_color(t.muted))
            .child(div().child("Files & images in terminal…")),
        )
        .child(
          h_flex()
            .id("fw-open-codex")
            .h(MENU_ROW)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => ui.act.codex(cx))
            .child(svg(icon("external")).size(14).flex_none().text_color(t.muted))
            .child(div().child("Codex links in terminal…")),
        ),
    );
}

export const forwardsHeight = (n) => 10 + 26 + n * FORWARD_ROW + (n > 1 ? 9 + MENU_ROW : 0) + 9 + 2 * MENU_ROW;
