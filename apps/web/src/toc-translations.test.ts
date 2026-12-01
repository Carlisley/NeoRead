import { expect, it } from "vitest";
import type { PDFBlock, TranslationBlock } from "@neoread/core";
import type { NavigationItem } from "./navigation-model";
import { buildTOCTranslations } from "./toc-translations";

const item = (
  id: string,
  label: string,
  page: number,
  extra: Partial<NavigationItem> = {},
): NavigationItem => ({
  id,
  label,
  originalLabel: label,
  kind: "heading",
  parentId: null,
  collapsed: false,
  order: [page],
  location: { type: "pdf", page },
  children: [],
  ...extra,
});

const block = (
  id: string,
  page: number,
  text: string,
  label: PDFBlock["label"] = "paragraph_title",
  y = 0.2,
): PDFBlock => ({
  id,
  page,
  label,
  text,
  bounds: { x: 0.1, y, width: 0.8, height: 0.04 },
});

const translated = (
  blockId: string,
  source: string,
  target: string,
): TranslationBlock => ({
  blockId,
  sourceHash: "h",
  status: "complete",
  sentences: [{ source, target }],
});

it("matches PDF outline headings to translated paragraph_title blocks and keeps TOC numbering style", () => {
  const items = [
    item("i1", "Introduction", 1),
    item("i2", "Scaled Dot-Product Attention", 4),
    item("i3", "3.2 Multi-Head Attention", 4),
    item("i4", "Renamed Section", 5, { originalLabel: "Conclusion" }),
    item("i5", "已有中文目录", 6),
    item("i6", "My Bookmark", 2, { kind: "bookmark" }),
  ];
  const blocks = [
    block("b1", 1, "1 Introduction"),
    block("b2", 4, "3.2.1 Scaled Dot-Product Attention"),
    block("b3", 4, "3.2 Multi-Head Attention"),
    block("b4", 5, "7 Conclusion"),
  ];
  const translations = [
    translated("b1", "1 Introduction", "1 引言"),
    translated("b2", "3.2.1 Scaled Dot-Product Attention", "3.2.1 缩放点积注意力"),
    translated("b3", "3.2 Multi-Head Attention", "3.2 多头注意力"),
    translated("b4", "7 Conclusion", "7 结论"),
  ];

  const map = buildTOCTranslations(items, blocks, translations);
  expect(map.get("i1")).toBe("引言");
  expect(map.get("i2")).toBe("缩放点积注意力");
  expect(map.get("i3")).toBe("3.2 多头注意力");
  // User-renamed, already-Chinese, and bookmark entries are preserved verbatim.
  expect(map.has("i4")).toBe(false);
  expect(map.has("i5")).toBe(false);
  expect(map.has("i6")).toBe(false);
});
