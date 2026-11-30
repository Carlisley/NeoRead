import { expect, it } from "vitest";
import type {
  PDFBlock,
  ReaderSelection,
  TranslationBlock,
} from "@neoread/core";
import {
  matchSelectionSentences,
  pdfSelectionTranslation,
  epubSelectionTranslation,
} from "./selection-match";

const a = "The transformer uses attention across all token positions.";
const b = "This allows the model to learn global dependencies.";
const block = {
  blockId: "p2-b1",
  sourceHash: "source-2",
  status: "complete",
  sentences: [
    { source: a, target: "模型在所有词元上使用注意力。" },
    { source: b, target: "由此学习全局依赖。" },
  ],
} satisfies TranslationBlock;

it("matches mostly selected sentences and two consecutive sentences, not half a sentence", () => {
  expect(
    matchSelectionSentences(
      "transformer uses attention across all token positions",
      block,
    )?.text,
  ).toBe(block.sentences[0].target);
  expect(matchSelectionSentences(a + " " + b, block)?.text).toBe(
    block.sentences.map((item) => item.target).join("\n"),
  );
  expect(
    matchSelectionSentences("attention across all token", block),
  ).toBeUndefined();
  expect(
    matchSelectionSentences(a, { ...block, status: "pending" }),
  ).toBeUndefined();
  expect(
    matchSelectionSentences(a, {
      ...block,
      sentences: [
        block.sentences[0],
        { ...block.sentences[0], target: "另一种译法" },
      ],
    }),
  ).toBeUndefined();
});

it("looks up native PDF by page and reflow by source block and never uses an unrelated page", () => {
  const selection: ReaderSelection = {
    text: a,
    location: { type: "pdf", page: 2 },
  };
  const blocks = [
    {
      id: "p2-b1",
      page: 2,
      label: "text",
      text: a,
      bounds: { x: 0, y: 0, width: 1, height: 0.5 },
    },
  ] as PDFBlock[];
  expect(pdfSelectionTranslation(selection, blocks, () => block)).toBe(
    block.sentences[0].target,
  );
  expect(
    pdfSelectionTranslation(
      { ...selection, location: { type: "pdf", page: 1 } },
      blocks,
      () => block,
    ),
  ).toBeUndefined();
  expect(
    pdfSelectionTranslation(
      {
        ...selection,
        location: {
          type: "pdf",
          page: 2,
          sourceAnchors: [
            {
              blockId: block.blockId,
              source: b,
              page: 2,
              bounds: blocks[0].bounds,
            },
          ],
        },
      },
      blocks,
      () => block,
    ),
  ).toBe(block.sentences[1].target);
  expect(
    pdfSelectionTranslation(
      { ...selection, text: "attention" },
      blocks,
      () => block,
    ),
  ).toBeUndefined();
});

it("uses the EPUB block id rather than the most recent chapter text", () => {
  const selection: ReaderSelection = {
    text: a,
    location: { type: "epub", href: "chapter-2.xhtml", blockId: "e-two" },
  };
  expect(
    epubSelectionTranslation(selection, [], (id) =>
      id === "e-two" ? block : undefined,
    ),
  ).toBe(block.sentences[0].target);
  expect(
    epubSelectionTranslation(selection, [], () => undefined),
  ).toBeUndefined();
});
