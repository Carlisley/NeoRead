import { sentenceAnchor } from "@neoread/core";
import type {
  EPUBReadingBlock,
  PDFBlock,
  ReaderSelection,
  TranslationBlock,
} from "@neoread/core";

const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s\u00ad]+/gu, "");

function eligible(selection: ReaderSelection) {
  const text = selection.text.trim().replace(/\u00ad/g, "");
  return (
    !selection.location.translation &&
    !selection.parts?.length &&
    text.length <= 12_000 &&
    (text.split(/\s+/).length >= 6 || Array.from(text).length >= 20)
  );
}

/** Require a contiguous sentence window, not a coincidentally matching word. */
export function matchSelectionSentences(
  source: string,
  block?: TranslationBlock,
): { text: string; count: number } | undefined {
  const look = normalize(source);
  if (!look || block?.status !== "complete") return;
  const sentences = block.sentences.map((s) => ({
    source: normalize(s.source),
    anchor: normalize(sentenceAnchor(s)),
    target: s.target.trim(),
  }));
  let best: { text: string; count: number; score: number } | undefined;
  let ambiguous = false;
  for (let i = 0; i < sentences.length; i++) {
    const group = [];
    for (let j = i; j < Math.min(i + 4, sentences.length); j++) {
      const next = sentences[j];
      if (!next.target || !next.anchor) break;
      group.push(next);
      for (const field of ["anchor", "source"] as const) {
        const combined = group.map((s) => s[field]).join("");
        if (!combined) continue;
        const start = combined.indexOf(look);
        const score =
          start >= 0
            ? look.length / combined.length
            : look.includes(combined)
              ? combined.length / look.length
              : 0;
        if (score < 0.75) continue;
        if (group.length > 1 && start >= 0) {
          const first = group[0][field].length;
          const last = next[field].length;
          if (
            start > first / 4 ||
            combined.length - (start + look.length) > last / 4
          )
            continue;
        }
        const text = group.map((part) => part.target).join("\n");
        if (!best || score > best.score) {
          best = { text, count: group.length, score };
          ambiguous = false;
        } else if (score === best.score && text !== best.text) {
          ambiguous = true;
        }
      }
    }
  }
  return ambiguous ? undefined : best;
}

type SelectionSources = { blockId: string; source: string }[];

function matchSources(
  sources: SelectionSources,
  get: (id: string) => TranslationBlock | undefined,
) {
  if (!sources.length || sources.length > 4) return;
  const parts = sources.map(({ blockId, source }) =>
    matchSelectionSentences(source, get(blockId)),
  );
  if (parts.some((item) => !item)) return;
  if (parts.reduce((total, item) => total + item!.count, 0) > 4) return;
  return parts.map((item) => item!.text).join("\n");
}

export function pdfSelectionTranslation(
  selection: ReaderSelection,
  blocks: PDFBlock[],
  get: (id: string) => TranslationBlock | undefined,
) {
  const { location: loc } = selection;
  if (loc.type !== "pdf" || !eligible(selection)) return;
  if (loc.sourceAnchors?.length) return matchSources(loc.sourceAnchors, get);
  if (loc.reflowBlockId)
    return matchSelectionSentences(selection.text, get(loc.reflowBlockId))
      ?.text;
  const candidates = blocks.filter(({ page, image, bounds }) => {
    if (page !== loc.page || image) return false;
    if (!loc.rects?.length) return true;
    return loc.rects.some((rect) => {
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      return (
        x >= bounds.x &&
        x <= bounds.x + bounds.width &&
        y >= bounds.y &&
        y <= bounds.y + bounds.height
      );
    });
  });
  const answers = new Set(
    candidates.flatMap(({ id }) => {
      const result = matchSelectionSentences(selection.text, get(id));
      return result ? [result.text] : [];
    }),
  );
  return answers.size === 1 ? answers.values().next().value : undefined;
}

export function epubSelectionTranslation(
  selection: ReaderSelection,
  blocks: EPUBReadingBlock[],
  get: (id: string) => TranslationBlock | undefined,
) {
  const { location: loc } = selection;
  if (loc.type !== "epub" || !loc.blockId || !eligible(selection)) return;
  if (!loc.endBlockId || loc.endBlockId === loc.blockId)
    return matchSelectionSentences(selection.text, get(loc.blockId))?.text;
  // EPUB selections record UTF-16 offsets in their first and last source blocks.
  const start = blocks.findIndex((block) => block.id === loc.blockId);
  const end = blocks.findIndex((block) => block.id === loc.endBlockId);
  if (
    start < 0 ||
    end < start ||
    end - start >= 4 ||
    loc.start == null ||
    loc.end == null
  )
    return;
  const startOffset = loc.start;
  const endOffset = loc.end;
  return matchSources(
    blocks.slice(start, end + 1).map((block, i) => ({
      blockId: block.id,
      source: block.text.slice(
        i === 0 ? startOffset : 0,
        start + i === end ? endOffset : undefined,
      ),
    })),
    get,
  );
}
