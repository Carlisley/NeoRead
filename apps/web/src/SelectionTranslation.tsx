import { useEffect, useState } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import type {
  AIConfig,
  ReaderSelection,
  SelectionTranslationEngine,
} from "@neoread/core";
import {
  api,
  RequestError,
  type SelectionTranslationResult,
} from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { Popover, PopoverContent } from "@neoread/ui/components/popover";
import { copyText } from "./chat/clipboard";
import { selectionHeadword } from "./selection-translation-config";

type Cache = Map<string, { value: SelectionTranslationResult; until: number }>;
const dictionaryCache: Cache = new Map();
const translationCaches = new WeakMap<AIConfig, Cache>();
function cacheFor(config: AIConfig) {
  let cache = translationCaches.get(config);
  if (!cache) translationCaches.set(config, (cache = new Map()));
  return cache;
}
function cached(cache: Cache | undefined, key: string) {
  if (!cache) return;
  const entry = cache.get(key);
  if (!entry) return;
  cache.delete(key);
  if (entry.until > Date.now()) {
    cache.set(key, entry);
    return entry.value;
  }
}
function remember(
  cache: Cache,
  key: string,
  value: SelectionTranslationResult,
) {
  cache.delete(key);
  cache.set(key, { value, until: Date.now() + 30 * 60_000 });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
}

type Result = SelectionTranslationResult | { text: string; source: "document" };

const sourceLabel = {
  document: "全文译文",
  dict: "离线词典",
  tencent: "腾讯翻译",
  baidu: "百度翻译",
  deepl: "DeepL",
  "fast-api": "快模型",
  ai: "AI 精译",
};
const partsOfSpeech: Record<string, string> = {
  "n.": "名词",
  "v.": "动词",
  "vt.": "及物动词",
  "vi.": "不及物动词",
  "adj.": "形容词",
  "adv.": "副词",
  "pron.": "代词",
  "prep.": "介词",
  "conj.": "连词",
  "interj.": "感叹词",
  "int.": "感叹词",
};

export function SelectionTranslation({
  selection,
  localMatch,
  pinned = true,
  onPin,
  onClose,
  engine = "ai",
  useDict = true,
  configScope,
  onSettings,
  preferRight = false,
}: {
  selection: ReaderSelection | null;
  localMatch?: string;
  pinned?: boolean;
  onPin?: () => void;
  onClose: () => void;
  engine?: SelectionTranslationEngine;
  useDict?: boolean;
  configScope?: AIConfig;
  onSettings?: () => void;
  preferRight?: boolean;
}) {
  const [upgrade, setUpgrade] = useState<{
    selection: ReaderSelection;
    previous?: Result;
  }>();
  const [response, setResponse] = useState<{
    selection: ReaderSelection;
    key: string;
    scope?: AIConfig;
    value?: Result;
    error?: string;
    needsSetup?: boolean;
  }>();
  const [copied, setCopied] = useState<Result>();
  const upgrading = !!upgrade && upgrade.selection === selection;
  const checkDict = useDict && !upgrading;
  const provider = upgrading ? "ai" : engine;
  const headword =
    selection && checkDict ? selectionHeadword(selection.text) : undefined;
  const dictOnly = !!headword && !!localMatch && !upgrading;
  const useLocal = !!localMatch && !upgrading && !dictOnly;
  const remoteCache = configScope ? cacheFor(configScope) : undefined;
  const cacheKey = JSON.stringify([
    provider,
    checkDict,
    selection?.text.trim(),
    (provider === "ai" || provider === "fast-api") && selection?.context,
  ]);
  const requestKey = JSON.stringify([cacheKey, upgrading, dictOnly]);
  const current =
    response?.selection === selection &&
    response?.key === requestKey &&
    response.scope === configScope
      ? response
      : undefined;

  useEffect(() => {
    if (!selection || useLocal) return;
    const hit =
      (headword && cached(dictionaryCache, headword)) ||
      (!dictOnly && cached(remoteCache, cacheKey));
    const finish = (result: {
      value?: Result;
      error?: string;
      needsSetup?: boolean;
    }) =>
      setResponse({
        selection,
        key: requestKey,
        scope: configScope,
        ...result,
      });
    const documentResult: Result | undefined =
      dictOnly && localMatch
        ? { text: localMatch, source: "document" }
        : undefined;
    if (hit) {
      finish({ value: hit });
      return;
    }
    const abort = new AbortController();
    void api
      .translateSelection(selection, abort.signal, provider, {
        useDict: checkDict,
        ...(dictOnly && { dictOnly: true }),
      })
      .then(
        (value) => {
          if (abort.signal.aborted) return;
          if (value?.source === "dict" && headword)
            remember(dictionaryCache, headword, value);
          else if (value && remoteCache) remember(remoteCache, cacheKey, value);
          if (value || documentResult)
            finish({ value: value ?? documentResult });
          else finish({ error: "未返回译文，请重试" });
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          if (documentResult) finish({ value: documentResult });
          else
            finish({
              error:
                error instanceof Error ? error.message : "翻译失败，请重试",
              needsSetup: error instanceof RequestError && error.status === 412,
            });
        },
      );
    return () => abort.abort();
  }, [
    selection,
    useLocal,
    provider,
    requestKey,
    cacheKey,
    remoteCache,
    configScope,
    headword,
    dictOnly,
    checkDict,
    localMatch,
  ]);

  useEffect(() => {
    if (!selection) {
      setUpgrade(undefined);
      setResponse(undefined);
      setCopied(undefined);
      return;
    }
    const dismiss = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          "[data-selection-translation], .selection-bar, [data-selection-translate-toggle]",
        )
      )
        return;
      onClose();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", escape, true);
    if (!pinned) window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [selection, pinned, onClose]);

  useEffect(() => {
    if (!copied) return;
    const cancel = setTimeout(() => setCopied(undefined), 1350);
    return () => clearTimeout(cancel);
  }, [copied]);

  const local: Result | undefined = useLocal
    ? { text: localMatch!, source: "document" }
    : undefined;
  const visible =
    local ?? current?.value ?? (upgrading ? upgrade.previous : undefined);
  const error = useLocal ? undefined : current?.error;
  const loading = !useLocal && !current;
  const anchor = selection?.anchor;
  if (!anchor) return null;
  return (
    <Popover open>
      <PopoverContent
        anchor={{
          getBoundingClientRect: () =>
            new DOMRect(
              anchor.x,
              anchor.top,
              1,
              Math.max(1, anchor.bottom - anchor.top),
            ),
        }}
        side={
          preferRight || window.innerHeight - anchor.bottom < 150
            ? "right"
            : "bottom"
        }
        sideOffset={10}
        collisionAvoidance={{ side: "shift" }}
        initialFocus={false}
        finalFocus={false}
        aria-label="划词翻译"
        data-selection-translation=""
        className={
          "max-h-[min(24rem,65vh)] w-80 max-w-[calc(100vw-2rem)] " +
          (!pinned ? "pointer-events-none" : "")
        }
      >
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <div role="status" className="break-words text-sm leading-relaxed">
            {visible?.source === "dict" ? (
              <>
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <strong className="font-semibold">
                    {visible.lemma === visible.word
                      ? selection?.text.trim()
                      : (visible.word ?? selection?.text.trim())}
                  </strong>
                  {visible.phonetic && (
                    <span className="text-xs text-muted-foreground">
                      /{visible.phonetic}/
                    </span>
                  )}
                  {visible.lemma && (
                    <span
                      className="text-xs text-muted-foreground"
                      aria-label={`词根：${visible.lemma}`}
                    >
                      ← {visible.lemma}
                    </span>
                  )}
                </div>
                {visible.dict?.length ? (
                  <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
                    {visible.dict.map(({ pos, terms }, i) => (
                      <div key={i} className="contents">
                        {pos && (
                          <dt className="text-xs leading-6 text-muted-foreground">
                            {partsOfSpeech[pos] ?? pos}
                          </dt>
                        )}
                        <dd className={pos ? undefined : "col-span-2"}>
                          {terms.join("；")}
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="mt-1 whitespace-pre-wrap">{visible.text}</p>
                )}
              </>
            ) : (
              <div className="whitespace-pre-wrap">
                {visible?.text ||
                  (!error &&
                    (upgrading
                      ? "AI 精译中…"
                      : headword
                        ? "正在查词…"
                        : "正在翻译…"))}
              </div>
            )}
          </div>
          {error && (
            <p role="alert" className="mt-1 text-xs text-muted-foreground">
              {error}
            </p>
          )}
          {loading && visible && (
            <p role="status" className="mt-1 text-xs text-muted-foreground">
              AI 精译中…
            </p>
          )}
        </div>
        <div className="flex min-h-6 shrink-0 items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {visible
              ? sourceLabel[visible.source]
              : error
                ? sourceLabel[provider]
                : ""}
          </span>
          {!pinned ? (
            <span>Alt + 点击钉住</span>
          ) : (
            <div className="flex items-center gap-1">
              {error && current?.needsSetup && onSettings && (
                <Button variant="ghost" size="xs" onClick={onSettings}>
                  去设置
                </Button>
              )}
              {visible && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={async () => {
                    if (await copyText(visible.text)) setCopied(visible);
                  }}
                >
                  {copied?.text === visible.text ? <Check /> : <Copy />} 复制
                </Button>
              )}
              {!upgrading &&
                (visible
                  ? visible.source !== "ai"
                  : error && provider !== "ai") && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      if (!selection) return;
                      onPin?.();
                      setUpgrade({ selection, previous: visible });
                    }}
                  >
                    <Sparkles /> AI 精译
                  </Button>
                )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
