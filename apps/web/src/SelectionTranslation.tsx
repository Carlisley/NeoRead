import { useEffect, useState } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import type {
  ReaderSelection,
  SelectionTranslationEngine,
} from "@neoread/core";
import { api, type SelectionTranslationResult } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { Popover, PopoverContent } from "@neoread/ui/components/popover";
import { copyText } from "./chat/clipboard";

const cache = new Map<
  string,
  { value: SelectionTranslationResult; until: number }
>();
function cached(key: string) {
  const entry = cache.get(key);
  if (!entry) return;
  cache.delete(key);
  if (entry.until > Date.now()) {
    cache.set(key, entry);
    return entry.value;
  }
}
function remember(key: string, value: SelectionTranslationResult) {
  cache.delete(key);
  cache.set(key, { value, until: Date.now() + 30 * 60_000 });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
}

type Result = Omit<SelectionTranslationResult, "source"> & {
  source: "ai" | "google" | "document";
};

const sourceLabel = {
  document: "全文译文",
  google: "Google 快译",
  ai: "AI 精译",
};
const partsOfSpeech: Record<string, string> = {
  noun: "名词",
  verb: "动词",
  adjective: "形容词",
  adverb: "副词",
  pronoun: "代词",
  preposition: "介词",
  conjunction: "连词",
  interjection: "感叹词",
};

export function SelectionTranslation({
  selection,
  localMatch,
  pinned = true,
  onPin,
  onClose,
  engine = "google",
  aiCacheScope,
  preferRight = false,
}: {
  selection: ReaderSelection | null;
  localMatch?: string;
  pinned?: boolean;
  onPin?: () => void;
  onClose: () => void;
  engine?: SelectionTranslationEngine;
  aiCacheScope?: string;
  preferRight?: boolean;
}) {
  const [upgrade, setUpgrade] = useState<{
    selection: ReaderSelection;
    previous?: Result;
  }>();
  const [response, setResponse] = useState<{
    selection: ReaderSelection;
    key: string;
    value?: Result;
    error?: string;
  }>();
  const [copied, setCopied] = useState<Result>();
  const upgrading = !!upgrade && upgrade.selection === selection;
  const useLocal = !!localMatch && !upgrading;
  const provider = upgrading ? "ai" : engine;
  const cacheKey = JSON.stringify(
    provider === "ai"
      ? [provider, aiCacheScope, selection?.text.trim(), selection?.context]
      : [provider, selection?.text.trim()],
  );
  const canCache = provider === "google" || !!aiCacheScope;
  const requestKey = JSON.stringify([cacheKey, upgrading]);
  const current =
    response?.selection === selection && response?.key === requestKey
      ? response
      : undefined;

  useEffect(() => {
    if (!selection || useLocal) return;
    const hit = canCache && cached(cacheKey);
    if (hit) {
      setResponse({
        selection,
        key: requestKey,
        value: { ...hit, source: provider },
      });
      return;
    }
    const abort = new AbortController();
    void api.translateSelection(selection, abort.signal, provider).then(
      (value) => {
        if (abort.signal.aborted) return;
        if (canCache) remember(cacheKey, value);
        setResponse({
          selection,
          key: requestKey,
          value: { ...value, source: provider },
        });
      },
      (error: unknown) => {
        if (!abort.signal.aborted)
          setResponse({
            selection,
            key: requestKey,
            error: error instanceof Error ? error.message : "翻译失败，请重试",
          });
      },
    );
    return () => abort.abort();
  }, [selection, useLocal, provider, requestKey, cacheKey, canCache]);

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
          <div
            role="status"
            aria-live="polite"
            className="whitespace-pre-wrap break-words text-sm leading-relaxed"
          >
            {visible?.text ||
              (!error && (upgrading ? "AI 精译中…" : "正在翻译…"))}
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
          {!!visible?.dict?.length && (
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 border-t pt-2 text-xs text-muted-foreground">
              {visible.dict.map(({ pos, terms }, i) => (
                <div key={i} className="contents">
                  <dt>{partsOfSpeech[pos] ?? pos}</dt>
                  <dd>{terms.join("；")}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        <div className="flex min-h-6 shrink-0 items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {visible ? sourceLabel[visible.source] : sourceLabel[provider]}
          </span>
          {!pinned ? (
            <span>Alt + 点击钉住</span>
          ) : (
            <div className="flex items-center gap-1">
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
              {visible?.source !== "ai" &&
                (provider !== "ai" || useLocal) &&
                (visible || error) && (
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
