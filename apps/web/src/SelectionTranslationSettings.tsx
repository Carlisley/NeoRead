import { useId } from "react";
import type { ReaderTheme } from "@neoread/core";
import { Switch } from "@neoread/ui/components/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@neoread/ui/components/select";

export function SelectionTranslationSettings({
  theme,
  setTheme,
}: {
  theme: ReaderTheme;
  setTheme: (patch: Partial<ReaderTheme>) => void;
}) {
  const id = useId();
  const engine = theme.selectionTranslationEngine === "ai" ? "ai" : "google";
  const switches = [
    {
      key: "selectionReuseDocumentTranslation",
      title: "整句优先复用全文译文",
      detail: "选区匹配已有译文时，只在本地读取。",
      enabled: theme.selectionReuseDocumentTranslation !== false,
    },
    {
      key: "selectionAutoTranslate",
      title: "划词即译",
      detail: "选中原文后自动弹出译文，关闭时仍可按 T。",
      enabled: theme.selectionAutoTranslate === true,
    },
    {
      key: "selectionAltLookup",
      title: "Alt 悬停／单击查词",
      detail: "按住 Alt 预览，按住 Alt 点击单词可钉住。",
      enabled: theme.selectionAltLookup !== false,
    },
  ] as const;
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">划词翻译</h3>
      <div className="flex items-center justify-between gap-3 text-sm">
        <div>
          <div id={id + "-engine"}>划词翻译引擎</div>
          <p id={id + "-engine-help"} className="text-xs text-muted-foreground">
            {engine === "google"
              ? "本地未命中时，仅将选中文字发送给 Google。"
              : "本地未命中时，使用当前 AI 的翻译配置。"}
          </p>
        </div>
        <Select
          value={engine}
          items={[
            { value: "google", label: "Google 快译" },
            { value: "ai", label: "当前 AI 模型" },
          ]}
          onValueChange={(value) => {
            if (value === "google" || value === "ai")
              setTheme({ selectionTranslationEngine: value });
          }}
        >
          <SelectTrigger
            aria-labelledby={id + "-engine"}
            aria-describedby={id + "-engine-help"}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="google">Google 快译</SelectItem>
            <SelectItem value="ai">当前 AI 模型</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {switches.map(({ key, title, detail, enabled }) => (
        <div
          key={key}
          className="flex items-center justify-between gap-3 text-sm"
        >
          <div>
            <label id={id + key} htmlFor={id + key + "-switch"}>
              {title}
            </label>
            <p
              id={id + key + "-help"}
              className="text-xs text-muted-foreground"
            >
              {detail}
            </p>
          </div>
          <Switch
            id={id + key + "-switch"}
            aria-labelledby={id + key}
            aria-describedby={id + key + "-help"}
            checked={enabled}
            onCheckedChange={(checked) => setTheme({ [key]: checked })}
          />
        </div>
      ))}
    </section>
  );
}
