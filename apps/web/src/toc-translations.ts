import type { PDFBlock, TranslationBlock } from "@neoread/core";
import type { NavigationItem } from "./navigation-model";
import { needsSpace } from "./translation/reflow";

const cjk = /[\u4e00-\u9fff]/;
const leadingNumber =
  /^(?:(?:section|chapter|appendix)\s+)?(?:\d+(?:\.\d+)*|[A-Z]|[IVX]+)\.?\s+/i;
const translatedLeadingNumber =
  /^(?:第\s*\d+\s*[章节部分]\s*|(?:\d+(?:\.\d+)*|[A-Z]|[IVX]+)[.、．]?\s+)/i;

function splitNumberPrefix(value: string) {
  const trimmed = value.trim();
  const match = leadingNumber.exec(trimmed);
  return match
    ? { prefix: match[0].trim(), core: trimmed.slice(match[0].length).trim() }
    : { prefix: "", core: trimmed };
}

function normHeading(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[*$`_]/g, "")
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s\u00ad]+/gu, "");
}

function formatTranslatedHeading(
  translation: TranslationBlock,
  originalPrefix: string,
) {
  const raw = translation.sentences
    .map((sentence) => sentence.target.trim())
    .filter(Boolean)
    .reduce(
      (all, next) => all + (all && needsSpace(all, next) ? " " : "") + next,
      "",
    )
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "";
  if (originalPrefix) {
    if (translatedLeadingNumber.test(raw)) return raw;
    return `${originalPrefix} ${raw}`;
  }
  const stripped = raw.replace(translatedLeadingNumber, "").trim();
  return stripped || raw;
}

/**
 * Matches sidebar outline items to existing completed translations of the
 * document's heading blocks. Never overrides bookmarks, already-Chinese items,
 * or user-renamed titles.
 */
export function buildTOCTranslations(
  items: readonly NavigationItem[],
  blocks: readonly PDFBlock[],
  translations: readonly TranslationBlock[] | undefined,
): Map<string, string> {
  const result = new Map<string, string>();
  if (!translations?.length || !items.length) return result;

  const byBlockId = new Map<string, TranslationBlock>();
  const complete: TranslationBlock[] = [];
  for (const t of translations) {
    if (t.status === "complete" && t.sentences.length) {
      byBlockId.set(t.blockId, t);
      complete.push(t);
    }
  }
  if (!complete.length) return result;

  const headingBlocks = blocks
    .filter((b) => {
      if (b.image || !byBlockId.has(b.id)) return false;
      return (
        b.label === "paragraph_title" ||
        b.label === "doc_title" ||
        (b.label === "text" && b.text.trim().length <= 160)
      );
    })
    .map((block) => {
      const { core } = splitNumberPrefix(block.text);
      return {
        block,
        isTitle: block.label === "paragraph_title" || block.label === "doc_title",
        coreNorm: normHeading(core),
        fullNorm: normHeading(block.text),
      };
    })
    .filter((entry) => entry.coreNorm.length > 0);

  // Fallback index for EPUB or unmatched headings via sentence source text.
  const sourceIndex = new Map<string, TranslationBlock[]>();
  for (const t of complete) {
    if (t.sentences.length > 2) continue;
    const source = t.sentences.map((s) => s.source).join(" ").trim();
    if (!source || source.length > 160) continue;
    const key = normHeading(splitNumberPrefix(source).core);
    if (!key) continue;
    const list = sourceIndex.get(key) ?? [];
    list.push(t);
    sourceIndex.set(key, list);
  }

  for (const item of items) {
    if (
      item.kind === "bookmark" ||
      item.label !== item.originalLabel ||
      cjk.test(item.label)
    )
      continue;
    const { prefix, core } = splitNumberPrefix(item.label);
    const key = normHeading(core);
    if (!key) continue;

    let matched: TranslationBlock | undefined;
    if (item.location.type === "pdf") {
      const page = item.location.page;
      const y = item.location.y;
      const candidates = headingBlocks.filter(
        (entry) => entry.coreNorm === key || entry.fullNorm === key,
      );
      if (candidates.length) {
        candidates.sort((a, b) => {
          const pageDiffA = Math.abs(a.block.page - page);
          const pageDiffB = Math.abs(b.block.page - page);
          const tierA = pageDiffA === 0 ? 0 : pageDiffA === 1 ? 1 : 2;
          const tierB = pageDiffB === 0 ? 0 : pageDiffB === 1 ? 1 : 2;
          if (tierA !== tierB) return tierA - tierB;
          if (a.isTitle !== b.isTitle) return a.isTitle ? -1 : 1;
          if (pageDiffA !== pageDiffB) return pageDiffA - pageDiffB;
          if (y !== undefined) {
            return (
              Math.abs(a.block.bounds.y - y) - Math.abs(b.block.bounds.y - y)
            );
          }
          return a.block.bounds.y - b.block.bounds.y;
        });
        const best = candidates[0];
        if (Math.abs(best.block.page - page) <= 1 || best.isTitle) {
          matched = byBlockId.get(best.block.id);
        }
      }
    }

    if (!matched) {
      const fallback = sourceIndex.get(key);
      if (fallback?.length === 1) matched = fallback[0];
    }
    if (!matched) continue;

    const translated = formatTranslatedHeading(matched, prefix);
    if (translated && translated !== item.label) {
      result.set(item.id, translated);
    }
  }

  return result;
}
