import { useEffect, useRef, type RefObject } from "react";
import type { ReaderSelection } from "@neoread/core";
import { selectionContext } from "./readers/selection-context";

const highlightName = "neoread-lookup-word";

export function wordSpan(text: string, offset: number) {
  for (const match of text.matchAll(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (offset >= start && offset <= end) return { text: match[0], start, end };
    if (start > offset) break;
  }
}

type Word = { selection: ReaderSelection; range: Range; start: number };
export function wordAtPoint(
  host: HTMLElement,
  x: number,
  y: number,
): Word | undefined {
  const doc = host.ownerDocument;
  const caret = doc.caretRangeFromPoint?.(x, y);
  const node = caret?.startContainer;
  const element = node?.parentElement;
  if (!node || node.nodeType !== 3 || !element || !host.contains(element))
    return;
  if (
    element.closest(
      "button, a, input, textarea, select, [contenteditable], [data-translation-block], .selection-bar, .annotationLayer, .endOfContent",
    )
  )
    return;
  const source = element.closest<HTMLElement>(
    ".textLayer, [data-reflow-source], [data-epub-block]",
  );
  if (!source) return;
  const match = wordSpan(node.textContent || "", caret.startOffset);
  if (!match) return;
  const range = doc.createRange();
  range.setStart(node, match.start);
  range.setEnd(node, match.end);
  // Chromium may return the nearest caret even in a paragraph's gutter.
  const rect = Array.from(range.getClientRects()).find(
    (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom,
  );
  if (!rect) return;
  const chapter = element.closest<HTMLElement>(".epub-web-chapter");
  const page = Number(
    element.closest<HTMLElement>("[data-page-number], [data-reflow-page]")
      ?.dataset.pageNumber ??
      element.closest<HTMLElement>("[data-reflow-page]")?.dataset.reflowPage,
  );
  const location = chapter
    ? {
        type: "epub" as const,
        href: chapter.dataset.chapter ?? "",
        blockId: source.dataset.epubBlock,
      }
    : {
        type: "pdf" as const,
        page: Number.isInteger(page) && page > 0 ? page : 1,
      };
  return {
    range,
    start: match.start,
    selection: {
      text: match.text,
      location,
      anchor: {
        x: (rect.left + rect.right) / 2,
        top: rect.top,
        bottom: rect.bottom,
      },
      context: selectionContext(range, source),
    },
  };
}

function editable(target: EventTarget | null) {
  return (
    target instanceof Element &&
    !!target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable=false])",
    )
  );
}

export function selectionTranslateShortcut(e: KeyboardEvent) {
  return (
    e.key.toLowerCase() === "t" &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !e.repeat &&
    !e.defaultPrevented &&
    !editable(e.target)
  );
}

/** Alt lookup is independent of the paragraph/sentence hover handlers. */
export function useAltWordLookup(
  pane: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  hasReadingSelection: boolean,
  pinned: boolean,
  open: (selection: ReaderSelection | null, pinned: boolean) => void,
) {
  const live = useRef({ hasReadingSelection, pinned, open });
  live.current = { hasReadingSelection, pinned, open };
  useEffect(() => {
    const host = pane.current;
    if (!host || !enabled) return;
    let pointer: { x: number; y: number } | undefined;
    let word: Word | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consumedAlt = false;
    let clicked = false;
    let shown = false;
    const reset = () => {
      clearTimeout(timer);
      word = undefined;
      globalThis.CSS?.highlights?.delete(highlightName);
      if (shown) {
        shown = false;
        live.current.open(null, false);
      }
    };
    const show = (candidate: Word, pin: boolean) => {
      if (globalThis.CSS?.highlights && typeof Highlight === "function" && !pin)
        CSS.highlights.set(highlightName, new Highlight(candidate.range));
      shown = !pin;
      consumedAlt = true;
      live.current.open(candidate.selection, pin);
    };
    const busy = () => {
      const current = window.getSelection();
      return (
        live.current.hasReadingSelection ||
        !!(
          current &&
          !current.isCollapsed &&
          host.contains(current.anchorNode)
        ) ||
        !!document.querySelector(
          '[role="dialog"]:not([data-selection-translation]), [role="alertdialog"]',
        )
      );
    };
    const lookup = () => {
      if (!pointer || busy() || live.current.pinned) {
        reset();
        return;
      }
      const next = wordAtPoint(host, pointer.x, pointer.y);
      if (
        next &&
        word &&
        next.range.startContainer === word.range.startContainer &&
        next.start === word.start
      )
        return;
      reset();
      if (next) {
        word = next;
        timer = setTimeout(() => {
          if (word === next && !busy() && !live.current.pinned)
            show(next, false);
        }, 120);
      }
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType && e.pointerType !== "mouse") return;
      pointer = { x: e.clientX, y: e.clientY };
      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.buttons &&
        !editable(e.target)
      )
        lookup();
      else reset();
    };
    const down = (e: PointerEvent) => {
      clicked = false;
      if (
        !e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.button !== 0 ||
        busy() ||
        editable(e.target)
      )
        return;
      const next = wordAtPoint(host, e.clientX, e.clientY);
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      clicked = true;
      // Reuse the same selection object so pinning an already visible word
      // does not cancel and repeat its in-flight lookup.
      const current = word;
      const reuse =
        shown &&
        current?.range.startContainer === next.range.startContainer &&
        current?.start === next.start;
      reset();
      show(reuse && current ? current : next, true);
    };
    const click = (e: MouseEvent) => {
      if (!clicked) return;
      clicked = false;
      e.preventDefault();
      e.stopPropagation();
    };
    const keydown = (e: KeyboardEvent) => {
      if (
        e.key !== "Alt" ||
        e.ctrlKey ||
        e.metaKey ||
        e.repeat ||
        editable(e.target)
      )
        return;
      consumedAlt = false;
      lookup();
    };
    const keyup = (e: KeyboardEvent) => {
      if (e.key !== "Alt") return;
      if (consumedAlt) e.preventDefault();
      consumedAlt = false;
      reset();
    };
    const leave = () => {
      pointer = undefined;
      reset();
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerleave", leave);
    host.addEventListener("pointerdown", down, true);
    host.addEventListener("click", click, true);
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", leave);
    window.addEventListener("scroll", reset, true);
    return () => {
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
      host.removeEventListener("pointerdown", down, true);
      host.removeEventListener("click", click, true);
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("blur", leave);
      window.removeEventListener("scroll", reset, true);
      reset();
    };
  }, [pane, enabled]);
}
