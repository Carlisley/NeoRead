import { useEffect, useId, useRef, useState } from "react";
import {
  api,
  type SelectionTranslationStatus,
  type SelectionTranslationTest,
} from "@neoread/api";
import type {
  ReaderTheme,
  SelectionTranslationConfig,
  SelectionTranslationEngine,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import { Switch } from "@neoread/ui/components/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@neoread/ui/components/select";
import {
  isSelectionEngine,
  selectionEngine,
  selectionEngineLabels,
} from "./selection-translation-config";

type OnlineEngine = Exclude<SelectionTranslationEngine, "ai">;
type Field = { name: string; label: string; placeholder?: string };
const providers: Record<
  OnlineEngine,
  { fields: Field[]; detail: string; link?: string }
> = {
  baidu: {
    fields: [{ name: "appId", label: "App ID" }],
    link: "https://fanyi-api.baidu.com/product/112",
    detail:
      "标准版每月免费 5 万字符；个人认证高级版为 100 万，超额按平台规则计费。",
  },
  tencent: {
    fields: [
      { name: "secretId", label: "Secret ID" },
      { name: "region", label: "地域", placeholder: "ap-beijing" },
    ],
    link: "https://cloud.tencent.com/document/product/551/104415",
    detail: "仅供已开通文本翻译的账号使用；不再发放新免费资源包。",
  },
  deepl: {
    fields: [],
    link: "https://support.deepl.com/hc/en-us/articles/360021200939-DeepL-API-plans",
    detail: "已有 Free 密钥每月 50 万字符；Free 不再接受新订阅。",
  },
  "fast-api": {
    fields: [
      { name: "url", label: "API 地址", placeholder: "https://…/v1" },
      { name: "model", label: "模型", placeholder: "服务商提供的模型 ID" },
    ],
    detail:
      "使用支持流式 Chat Completions 的非思考模型；会发送选区前后最多各 30 词，费用由服务商决定。",
  },
};

function publicFields(
  engine: OnlineEngine,
  config?: SelectionTranslationConfig,
) {
  switch (engine) {
    case "tencent":
      return config?.tencent;
    case "baidu":
      return config?.baidu;
    case "deepl":
      return config?.deepl;
    case "fast-api":
      return config?.fastAPI;
  }
}

function providerPatch(
  engine: OnlineEngine,
  values: Record<string, string>,
  key: string,
  hasKey: boolean,
): SelectionTranslationConfig {
  switch (engine) {
    case "tencent":
      return {
        tencent: {
          secretId: values.secretId,
          region: values.region,
          secretKey: key,
          hasKey,
        },
      };
    case "baidu":
      return { baidu: { appId: values.appId, key, hasKey } };
    case "deepl":
      return { deepl: { key, hasKey } };
    case "fast-api":
      return {
        fastAPI: {
          url: values.url,
          model: values.model,
          protocol: "openai",
          key,
          hasKey,
        },
      };
  }
}

function ProviderSettings({
  engine,
  config,
  saving,
  onSave,
}: {
  engine: OnlineEngine;
  config?: SelectionTranslationConfig;
  saving: boolean;
  onSave: (patch: SelectionTranslationConfig) => Promise<boolean>;
}) {
  const { fields, detail, link } = providers[engine];
  const saved = publicFields(engine, config);
  const savedFields = saved as Record<string, string | boolean> | undefined;
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [key, setKey] = useState("");
  const [probe, setProbe] = useState<SelectionTranslationTest>();
  const [testing, setTesting] = useState(false);
  const [didSave, setDidSave] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const values = Object.fromEntries(
    fields.map(({ name }) => [
      name,
      draft[name] ?? String(savedFields?.[name] ?? ""),
    ]),
  );
  const hasKey = !!saved?.hasKey;
  const identity =
    engine === "fast-api" ? "url" : engine === "tencent" ? "secretId" : "appId";
  const changedIdentity =
    identity in values &&
    values[identity].trim() !== (savedFields?.[identity] ?? "");
  const dirty =
    !!key.trim() ||
    fields.some(({ name }) => values[name] !== (savedFields?.[name] ?? ""));
  const requiredReady = fields.every(
    ({ name }) => name === "region" || values[name].trim(),
  );
  const busy = saving || testing;
  const canSave =
    !busy &&
    dirty &&
    requiredReady &&
    (!!key.trim() || (hasKey && !changedIdentity));
  const edit = () => {
    setProbe(undefined);
    setDidSave(false);
  };
  const save = async (clear = false) => {
    if (clear ? busy || !hasKey || dirty : !canSave) return;
    edit();
    if (
      !(await onSave(
        providerPatch(engine, values, clear ? "" : key, !clear && hasKey),
      ))
    )
      return;
    setKey("");
    setDraft({});
    setDidSave(true);
  };
  const test = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setTesting(true);
    setProbe(undefined);
    setDidSave(false);
    try {
      const result = await api.testSelectionTranslation(
        engine,
        controller.signal,
      );
      if (!controller.signal.aborted) setProbe(result);
    } catch (error) {
      if (!controller.signal.aborted)
        setProbe({
          ok: false,
          latencyMs: 0,
          error: error instanceof Error ? error.message : "无法完成连接测试",
        });
    } finally {
      if (!controller.signal.aborted) setTesting(false);
    }
  };
  return (
    <form
      className="space-y-3 border-t pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {fields.map(({ name, label, placeholder }) => (
          <label
            key={name}
            className={name === "url" ? "space-y-1 sm:col-span-2" : "space-y-1"}
          >
            <span className="text-xs font-medium">{label}</span>
            <Input
              value={values[name]}
              placeholder={placeholder}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                edit();
                setDraft({ ...draft, [name]: event.target.value });
              }}
            />
          </label>
        ))}
        <label className="space-y-1">
          <span className="text-xs font-medium">
            {engine === "tencent" ? "Secret Key" : "API 密钥"}
          </span>
          <Input
            type="password"
            autoComplete="new-password"
            value={key}
            disabled={busy}
            placeholder={
              hasKey && !changedIdentity ? "已保存，留空保留" : "填写密钥"
            }
            onChange={(event) => {
              edit();
              setKey(event.target.value);
            }}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSave}>
          保存
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void test()}
          disabled={busy || dirty || !hasKey}
        >
          {testing ? "测试中…" : "测试连接"}
        </Button>
        {hasKey && !dirty && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void save(true)}
            disabled={busy}
          >
            移除密钥
          </Button>
        )}
        {didSave && (
          <span role="status" className="text-xs text-muted-foreground">
            已保存
          </span>
        )}
      </div>
      {probe && (
        <p
          role={probe.ok ? "status" : "alert"}
          className={
            probe.ok
              ? "text-xs text-muted-foreground"
              : "text-xs text-destructive"
          }
        >
          {probe.ok
            ? `已连通 · ${probe.latencyMs} ms${probe.text ? ` · ${probe.text}` : ""}`
            : probe.error}
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {detail}
        {link && (
          <>
            {" "}
            <a
              className="underline underline-offset-2"
              href={link}
              target="_blank"
              rel="noreferrer"
            >
              官方说明
            </a>
          </>
        )}
      </p>
    </form>
  );
}

export function SelectionTranslationSettings({
  active,
  theme,
  setTheme,
  config,
  saving,
  onSave,
}: {
  active: boolean;
  theme: ReaderTheme;
  setTheme: (patch: Partial<ReaderTheme>) => void;
  config?: SelectionTranslationConfig;
  saving: boolean;
  onSave: (patch: SelectionTranslationConfig) => Promise<boolean>;
}) {
  const id = useId();
  const engine = selectionEngine(theme.selectionTranslationEngine, config);
  const [dictionary, setDictionary] =
    useState<SelectionTranslationStatus | null>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    api.selectionTranslationStatus(controller.signal).then(
      (status) => {
        if (!controller.signal.aborted) setDictionary(status);
      },
      () => {
        if (!controller.signal.aborted) setDictionary(null);
      },
    );
    return () => controller.abort();
  }, [active]);
  const dictionaryStatus = dictionary?.dictAvailable
    ? `ECDICT 扩展版 · 已就绪（${dictionary.dictEntries.toLocaleString("zh-CN")} 词条）`
    : dictionary === undefined
      ? "正在检查词典…"
      : "ECDICT 扩展版 · 未就绪";
  const switches = [
    {
      key: "selectionUseLocalDict",
      title: "单词优先查本地离线词典",
      detail: dictionaryStatus,
      enabled: theme.selectionUseLocalDict !== false,
    },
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
    <section
      id="settings-selection-translation"
      data-settings-block
      tabIndex={-1}
      className="space-y-3"
    >
      <h3 className="text-sm font-medium">划词翻译</h3>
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
      <div className="flex items-center justify-between gap-3 border-t pt-3 text-sm">
        <div>
          <div id={id + "-engine"}>在线划词引擎</div>
          <p id={id + "-engine-help"} className="text-xs text-muted-foreground">
            词典和全文译文都未命中时使用。
          </p>
        </div>
        <Select
          value={engine}
          items={Object.entries(selectionEngineLabels).map(
            ([value, label]) => ({ value, label }),
          )}
          onValueChange={(value) => {
            if (isSelectionEngine(value))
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
            {Object.entries(selectionEngineLabels).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {active && engine !== "ai" && (
        <ProviderSettings
          key={engine}
          engine={engine}
          config={config}
          saving={saving}
          onSave={onSave}
        />
      )}
    </section>
  );
}
