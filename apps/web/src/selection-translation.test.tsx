// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReaderSelection } from "@neoread/core";
import {
  api,
  RequestError,
  type SelectionTranslationResult,
} from "@neoread/api";
import { SelectionTranslation } from "./SelectionTranslation";
vi.mock("@neoread/api", async (original) => ({
  ...(await original<typeof import("@neoread/api")>()),
  api: { translateSelection: vi.fn() },
}));
const first: ReaderSelection = {
  text: "one",
  context: { before: "before", after: "after" },
  location: { type: "pdf", page: 1 },
  anchor: { x: 100, top: 80, bottom: 100 },
};
const second = { ...first, text: "two" };
let root: Root, host: HTMLDivElement;
const close = vi.fn();
const render = async (
  selection: ReaderSelection | null,
  props: Partial<React.ComponentProps<typeof SelectionTranslation>> = {},
) => {
  await act(async () =>
    root.render(
      <SelectionTranslation selection={selection} onClose={close} {...props} />,
    ),
  );
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(api.translateSelection).mockReset();
  close.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it("cancels replaced and closed requests and ignores late results", async () => {
  const pending: ((value: SelectionTranslationResult) => void)[] = [];
  vi.mocked(api.translateSelection).mockImplementation(
    () => new Promise((resolve) => pending.push(resolve)),
  );
  await render(first);
  expect(api.translateSelection).toHaveBeenCalledWith(
    first,
    expect.any(AbortSignal),
    "ai",
    { useDict: true },
  );
  await render(second);
  expect(vi.mocked(api.translateSelection).mock.calls[0][1].aborted).toBe(true);
  await act(async () => pending[0]({ text: "旧结果", source: "ai" }));
  expect(document.body.textContent).not.toContain("旧结果");
  await act(async () => pending[1]({ text: "新结果", source: "ai" }));
  expect(document.body.textContent).toContain("新结果");
  await render(null);
  expect(vi.mocked(api.translateSelection).mock.calls[1][1].aborted).toBe(true);
});
it("keeps pinned failures visible on scroll and offers a manual AI retry", async () => {
  vi.mocked(api.translateSelection).mockRejectedValueOnce(
    new RequestError("请先配置密钥", undefined, undefined, 412),
  );
  const onSettings = vi.fn();
  await render(first, { engine: "baidu", onSettings });
  expect(document.body.textContent).toContain("请先配置密钥");
  const settings = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent?.includes("去设置"),
  );
  await act(async () => settings?.click());
  expect(onSettings).toHaveBeenCalledOnce();
  await act(async () => window.dispatchEvent(new Event("scroll")));
  expect(close).not.toHaveBeenCalled();
  const upgrade = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent?.includes("AI 精译"),
  );
  expect(upgrade).toBeDefined();
  vi.mocked(api.translateSelection).mockResolvedValueOnce({
    text: "精译结果",
    source: "ai",
  });
  await act(async () => upgrade?.click());
  expect(api.translateSelection).toHaveBeenLastCalledWith(
    first,
    expect.any(AbortSignal),
    "ai",
    { useDict: false },
  );
  expect(document.body.textContent).toContain("精译结果");
});

it("shows a local match without network, preserves toolbar actions and upgrades in place", async () => {
  const sentence = {
    ...first,
    text: "This sentence has already been translated.",
  };
  await render(sentence, { localMatch: "论文原有译文", engine: "ai" });
  expect(document.body.textContent).toContain("全文译文");
  expect(api.translateSelection).not.toHaveBeenCalled();
  const toolbar = document.createElement("div");
  toolbar.className = "selection-bar";
  host.append(toolbar);
  await act(async () =>
    toolbar.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })),
  );
  expect(close).not.toHaveBeenCalled();
  vi.mocked(api.translateSelection).mockResolvedValueOnce({
    text: "结合语境的精译",
    source: "ai",
  });
  const upgrade = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent?.includes("AI 精译"),
  );
  await act(async () => upgrade?.click());
  expect(api.translateSelection).toHaveBeenLastCalledWith(
    sentence,
    expect.any(AbortSignal),
    "ai",
    { useDict: false },
  );
  expect(document.body.textContent).toContain("结合语境的精译");
  await act(async () =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
  );
  expect(close).toHaveBeenCalledOnce();
});

it("renders and caches offline results across engines and dismisses a temporary preview on scroll", async () => {
  const word = { ...first, text: "matrices" };
  vi.mocked(api.translateSelection).mockResolvedValueOnce({
    text: "矩阵；模型",
    source: "dict",
    word: "matrices",
    phonetic: "meɪtrɪsiːz",
    lemma: "matrix",
    dict: [{ pos: "n.", terms: ["矩阵", "模型"] }],
  });
  await render(word, { pinned: false });
  expect(document.body.textContent).toContain("名词");
  expect(document.body.textContent).toContain("矩阵；模型");
  expect(document.body.textContent).toContain("/meɪtrɪsiːz/");
  expect(document.body.textContent).toContain("← matrix");
  expect(document.body.textContent).toContain("离线词典");
  expect(document.body.textContent).toContain("Alt + 点击钉住");
  await act(async () => window.dispatchEvent(new Event("scroll")));
  expect(close).toHaveBeenCalledOnce();
  await render(null);
  await render({ ...word, text: "「MATRICES」" }, { engine: "deepl" });
  expect(document.body.textContent).toContain("矩阵");
  expect(api.translateSelection).toHaveBeenCalledTimes(1);
});

it("only checks the dictionary before reusing a short document match", async () => {
  const phrase = { ...first, text: "Proceed immediately." };
  vi.mocked(api.translateSelection).mockResolvedValueOnce(undefined);
  await render(phrase, { localMatch: "立即执行。", engine: "baidu" });
  expect(api.translateSelection).toHaveBeenCalledWith(
    phrase,
    expect.any(AbortSignal),
    "baidu",
    { useDict: true, dictOnly: true },
  );
  expect(document.body.textContent).toContain("立即执行。");
  expect(document.body.textContent).toContain("全文译文");
});
