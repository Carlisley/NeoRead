import { figureReferences } from "./readers/figure-references";
import { createContext } from "react";
import { toast } from "sonner";
import type { Link, PhrasingContent, Root, Text } from "mdast";
import { SKIP, visit } from "unist-util-visit";

export const ReadingLinkNavigation = createContext<
  ((blockId: string, label: string) => void) | undefined
>(undefined);

/** `failureMessage` replaces the opener's error, which can echo the URL. */
export function openExternalLink(url: string, failureMessage?: string) {
  if (!/^https?:\/\//i.test(url)) return;
  if (window.neoreadDesktop?.openExternal)
    void window.neoreadDesktop
      .openExternal(url)
      .catch((e) => toast.error(failureMessage ?? e.message));
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function citationHref(blockId: string, label: string) {
  return `#neoread-citation?${new URLSearchParams({ block: blockId, label })}`;
}

const citationPattern = /\[([1-9]\d*(?:\s*[,，–-]\s*[1-9]\d*)*)\]/g;
// Snake-case identifiers right before "[1]" (e.g. my_list[1]) are code indices.
const isCodeIndex = (value: string, index: number) =>
  /[A-Za-z0-9_]*_[A-Za-z0-9_]*$/.test(value.slice(0, index));
// Longer spans are more likely years or misreads than citation runs.
const maxExpandedRange = 20;

// Work on parsed Markdown text nodes so code, links and math stay untouched.
// null typesets a reading block without navigation; undefined is ordinary chat.
export function remarkReadingCitations({
  blockId,
}: {
  blockId?: string | null;
}) {
  return (tree: Root) => {
    if (blockId === undefined) return;
    visit(tree, (node, index, parent) => {
      if (node.type === "link" || node.type === "linkReference") return SKIP;
      if (node.type !== "text" || !parent || index === undefined) return;
      const parts = readingParts(node.value, blockId);
      if (!parts) return;
      // Text only lives in phrasing parents.
      (parent.children as PhrasingContent[]).splice(index, 1, ...parts);
      return [SKIP, index + parts.length];
    });
  };
}
function readingParts(value: string, blockId: string | null) {
  const figures = figureReferences(value);
  if (!figures.length) return citationParts(value, blockId);
  const parts: PhrasingContent[] = [];
  let start = 0;
  for (const figure of figures) {
    const before = value.slice(start, figure.index);
    parts.push(
      ...(citationParts(before, blockId) ?? [text(before)]),
      blockId === null
        ? text(figure.text)
        : {
            type: "link",
            url: citationHref(blockId, `figure:${figure.label}`),
            children: [text(figure.text)],
          },
    );
    start = figure.index + figure.text.length;
  }
  const after = value.slice(start);
  parts.push(...(citationParts(after, blockId) ?? [text(after)]));
  return parts;
}
function citationParts(value: string, blockId: string | null) {
  const parts: PhrasingContent[] = [];
  let start = 0;
  for (const match of value.matchAll(citationPattern)) {
    if (isCodeIndex(value, match.index)) continue;
    const before = value.slice(start, match.index);
    const glue = /[ \t]+$/.exec(before);
    if (glue && before.length > glue[0].length) {
      parts.push(text(before.slice(0, glue.index)), {
        type: "emphasis",
        data: { hName: "span", hProperties: { className: ["citation-glue"] } },
        children: [text(glue[0])],
      });
    } else {
      parts.push(text(before));
    }
    parts.push({
      type: "emphasis",
      data: { hName: "sup", hProperties: { className: ["reading-citation"] } },
      children:
        blockId === null
          ? [text(match[0])]
          : [text("["), ...citationList(match[1], blockId), text("]")],
    });
    start = match.index + match[0].length;
  }
  if (!start) return;
  parts.push(text(value.slice(start)));
  return parts.filter((part) => part.type !== "text" || part.value);
}
/** "3–5, 8" links 3, 4, 5 and 8; separators between items stay as written. */
function citationList(list: string, blockId: string): PhrasingContent[] {
  const link = (label: string): Link => ({
    type: "link",
    url: citationHref(blockId, label),
    children: [text(label)],
  });
  const comma = list.includes("，") ? "，" : ", ";
  return list.split(/(\s*[,，]\s*)/).flatMap((item, i) => {
    if (i % 2) return [text(item)];
    const range = /^(\d+)\s*[–-]\s*(\d+)$/.exec(item);
    const from = Number(range?.[1]),
      to = Number(range?.[2]);
    if (range && to > from && to - from <= maxExpandedRange)
      return Array.from({ length: to - from + 1 }, (_, k) =>
        String(from + k),
      ).flatMap((label, k) => (k ? [text(comma), link(label)] : [link(label)]));
    return item
      .split(/(\d+)/)
      .filter(Boolean)
      .map((token) => (/^\d+$/.test(token) ? link(token) : text(token)));
  });
}
const text = (value: string): Text => ({ type: "text", value });

/**
 * Citation and figure links in plain text. Unlike the Markdown pass, ranges
 * are not expanded, so the original text stays exactly as extracted.
 */
type ReadingToken = { text: string; label?: string; glue?: boolean };
export function readingLinkGroups(value: string) {
  const groups: { superscript: boolean; tokens: ReadingToken[] }[] = [];
  const push = (text: string, label?: string, glue?: boolean) => {
    if (text)
      groups.push({ superscript: false, tokens: [{ text, label, glue }] });
  };
  const citations = (part: string) => {
    let start = 0;
    for (const match of part.matchAll(citationPattern)) {
      if (isCodeIndex(part, match.index)) continue;
      const before = part.slice(start, match.index);
      const glue = /[ \t]+$/.exec(before);
      if (glue && before.length > glue[0].length) {
        push(before.slice(0, glue.index));
        push(glue[0], undefined, true);
      } else {
        push(before);
      }
      groups.push({
        superscript: true,
        tokens: match[0]
          .split(/(\d+)/)
          .filter(Boolean)
          .map((text) =>
            /^\d+$/.test(text) ? { text, label: text } : { text },
          ),
      });
      start = match.index + match[0].length;
    }
    push(part.slice(start));
  };
  let start = 0;
  for (const figure of figureReferences(value)) {
    citations(value.slice(start, figure.index));
    push(figure.text, "figure:" + figure.label);
    start = figure.index + figure.text.length;
  }
  citations(value.slice(start));
  return groups;
}

export function readingLinkTokens(value: string) {
  return readingLinkGroups(value).flatMap((group) => group.tokens);
}
