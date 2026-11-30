// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReaderSelection } from "@neoread/core";
import { api } from "@neoread/api";
import { SelectionTranslation } from "./SelectionTranslation";
vi.mock("@neoread/api", () => ({ api: { translateSelection: vi.fn() } }));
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
  const pending: ((value: { text: string }) => void)[] = [];
  vi.mocked(api.translateSelection).mockImplementation(
    () => new Promise((resolve) => pending.push(resolve)),
  );
  await render(first);
  expect(api.translateSelection).toHaveBeenCalledWith(
    first,
    expect.any(AbortSignal),
    "google",
  );
  await render(second);
  expect(vi.mocked(api.translateSelection).mock.calls[0][1].aborted).toBe(true);
  await act(async () => pending[0]({ text: "旧结果" }));
  expect(document.body.textContent).not.toContain("旧结果");
  await act(async () => pending[1]({ text: "新结果" }));
  expect(document.body.textContent).toContain("新结果");
  await render(null);
  expect(vi.mocked(api.translateSelection).mock.calls[1][1].aborted).toBe(true);
});
it("keeps pinned failures visible on scroll and offers a manual AI retry", async () => {
  vi.mocked(api.translateSelection).mockRejectedValueOnce(
    new Error("Google 不可用"),
  );
  await render(first);
  expect(document.body.textContent).toContain("Google 不可用");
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
  );
  expect(document.body.textContent).toContain("精译结果");
});

it("shows a local match without network, preserves toolbar actions and upgrades in place", async () => {
  await render(first, { localMatch: "论文原有译文", engine: "ai" });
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
    first,
    expect.any(AbortSignal),
    "ai",
  );
  expect(document.body.textContent).toContain("结合语境的精译");
  await act(async () =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
  );
  expect(close).toHaveBeenCalledOnce();
});

it("renders and caches Google dictionary results and dismisses temporary previews when scrolling", async () => {
  const word = { ...first, text: "attention" };
  vi.mocked(api.translateSelection).mockResolvedValueOnce({
    text: "注意力",
    dict: [{ pos: "noun", terms: ["注意", "关注"] }],
  });
  await render(word, { pinned: false });
  expect(document.body.textContent).toContain("名词");
  expect(document.body.textContent).toContain("注意；关注");
  expect(document.body.textContent).toContain("Alt + 点击钉住");
  await act(async () => window.dispatchEvent(new Event("scroll")));
  expect(close).toHaveBeenCalledOnce();
  await render(null);
  await render({ ...word, context: { before: "another", after: "" } });
  expect(document.body.textContent).toContain("注意力");
  expect(api.translateSelection).toHaveBeenCalledTimes(1);
});
