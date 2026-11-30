import type {
  SelectionTranslationConfig,
  SelectionTranslationEngine,
} from "@neoread/core";

export const selectionEngineLabels = {
  baidu: "百度翻译",
  tencent: "腾讯翻译君",
  deepl: "DeepL Free",
  "fast-api": "独立快模型 API",
  ai: "当前主 Agent（AI）",
} satisfies Record<SelectionTranslationEngine, string>;

export function isSelectionEngine(
  value: unknown,
): value is SelectionTranslationEngine {
  return (
    typeof value === "string" && Object.hasOwn(selectionEngineLabels, value)
  );
}

export function selectionEngine(
  saved: string | undefined,
  config: SelectionTranslationConfig | undefined,
): SelectionTranslationEngine {
  if (isSelectionEngine(saved)) return saved;
  if (saved === "google") {
    if (config?.tencent?.hasKey && config.tencent.secretId) return "tencent";
    if (config?.baidu?.hasKey && config.baidu.appId) return "baidu";
    if (config?.deepl?.hasKey) return "deepl";
    if (config?.fastAPI?.hasKey && config.fastAPI.url && config.fastAPI.model)
      return "fast-api";
  }
  return "ai";
}

// Mirrors the server's two-word boundary. SQLite remains the source of truth.
export function selectionHeadword(text: string) {
  const clean = text
    .trim()
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "")
    .replace(/\s+/g, " ");
  if (
    clean.length > 48 ||
    !/^[A-Za-z][A-Za-z0-9'’.-]*(?: [A-Za-z][A-Za-z0-9'’.-]*)?$/.test(clean)
  )
    return;
  return clean.toLowerCase().replaceAll("’", "'");
}
