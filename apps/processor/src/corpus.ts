// Fill only pages missing from NeoRead's existing parsed original text.
// --outline reads only the bookmarks, which bound background book parsing.
// Chat uploads use --max-pages and --max-chars and do not need bookmarks.
import { DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { extractTextSpans } from "./text";
Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
const { values } = parseArgs({
  options: {
    input: { type: "string" },
    output: { type: "string" },
    pages: { type: "string" },
    outline: { type: "boolean" },
    "max-pages": { type: "string" },
    "max-chars": { type: "string" },
  },
});
if (!values.input || !values.output)
  throw new Error("Usage: --input PDF --output JSON");
const require = createRequire(import.meta.url);
const assets = dirname(require.resolve("pdfjs-dist/package.json"));
const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
const data = await readFile(values.input);
if (data.byteLength > 512 * 1024 * 1024) throw new Error("PDF exceeds 512 MB");
const task = getDocument({
  data: new Uint8Array(data),
  useSystemFonts: true,
  cMapUrl: join(assets, "cmaps") + "/",
  cMapPacked: true,
  standardFontDataUrl: join(assets, "standard_fonts") + "/",
  wasmUrl: join(assets, "wasm") + "/",
  // Glyph names identify renumbered math-font codes.
  fontExtraProperties: true,
});
try {
  const pdf = await task.promise;
  const selected =
    values.pages === undefined
      ? undefined
      : new Set(values.pages.split(",").map(Number));
  if (
    selected &&
    [...selected].some(
      (page) => !Number.isInteger(page) || page < 1 || page > pdf.numPages,
    )
  )
    throw new Error("Invalid missing-page range");
  const pageLimit = Number(values["max-pages"] ?? pdf.numPages);
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1)
    throw new Error("Invalid page limit");
  let remaining = Number(values["max-chars"] ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(remaining) || remaining < 1)
    throw new Error("Invalid character limit");
  const lastPage = Math.min(pageLimit, pdf.numPages);
  const pages = [];
  let textTruncated = false;
  for (let number = 1; number <= lastPage; number++) {
    if (values.outline || (selected && !selected.has(number))) continue;
    const page = await pdf.getPage(number);
    let spans = await extractTextSpans(page);
    if (values["max-chars"] !== undefined) {
      const kept = [];
      for (const span of spans) {
        const text = span.text.trim();
        let length = 0;
        for (const ch of text) {
          if (!remaining) break;
          length += ch.length;
          remaining--;
        }
        if (length) kept.push({ ...span, text: text.slice(0, length) });
        if (length < text.length) {
          textTruncated = true;
          break;
        }
      }
      spans = kept;
    }
    // Keep extraction order and geometry; do not invent semantic layout.
    pages.push({ page: number, spans });
    page.cleanup();
    if (textTruncated || (!remaining && number < lastPage)) {
      textTruncated = true;
      break;
    }
  }
  const outline: { title: string; page: number; depth: number }[] = [];
  const walk = async (
    items: Awaited<ReturnType<typeof pdf.getOutline>>,
    depth = 0,
  ) => {
    for (const item of items || []) {
      try {
        const dest =
          typeof item.dest === "string"
            ? await pdf.getDestination(item.dest)
            : item.dest;
        if (dest?.length) {
          const index =
            typeof dest[0] === "number"
              ? dest[0]
              : await pdf.getPageIndex(dest[0]);
          outline.push({ title: item.title, page: index + 1, depth });
        }
      } catch {
        /* An invalid bookmark must not discard extracted text. */
      }
      await walk(item.items, depth + 1);
    }
  };
  if (!values["max-pages"]) await walk(await pdf.getOutline());
  const body = JSON.stringify({
    totalPages: pdf.numPages,
    pages,
    outline,
    ...(textTruncated && { textTruncated }),
  });
  if (Buffer.byteLength(body) > 32 * 1024 * 1024)
    throw new Error("Text corpus exceeds 32 MB");
  await writeFile(values.output, body, { flag: "wx", mode: 0o600 });
} finally {
  await task.destroy();
}
