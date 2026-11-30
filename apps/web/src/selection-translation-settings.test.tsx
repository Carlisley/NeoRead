// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import type { ReaderTheme } from "@neoread/core";
import { SelectionTranslationSettings } from "./SelectionTranslationSettings";
import { selectionEngine } from "./selection-translation-config";

vi.mock("@neoread/api", () => ({
  api: {
    selectionTranslationStatus: vi.fn(),
    testSelectionTranslation: vi.fn(),
  },
}));

const theme: ReaderTheme = {
  mode: "light",
  fontSize: 16,
  fontFamily: "sans-serif",
  lineHeight: 1.6,
  readingMargin: 24,
  scroll: true,
  zoom: "width",
};

it("migrates an old Google preference but does not override a deliberate choice", () => {
  const connections = { baidu: { appId: "test-app", hasKey: true } };
  expect(selectionEngine("google", connections)).toBe("baidu");
  expect(selectionEngine("google", undefined)).toBe("ai");
  expect(selectionEngine("deepl", connections)).toBe("deepl");
});

it("shows dictionary status and tests or clears a saved connection without displaying its key", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("PointerEvent", MouseEvent);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const setTheme = vi.fn();
  const onSave = vi.fn().mockResolvedValue(true);
  vi.mocked(api.selectionTranslationStatus).mockResolvedValue({
    dictAvailable: true,
    dictEntries: 430000,
  });
  vi.mocked(api.testSelectionTranslation).mockResolvedValue({
    ok: true,
    latencyMs: 142,
    text: "注意力",
  });
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (el) => el.textContent === label,
    );
  try {
    await act(async () => {
      root.render(
        <SelectionTranslationSettings
          active
          theme={{ ...theme, selectionTranslationEngine: "baidu" }}
          config={{ baidu: { appId: "saved-app", hasKey: true } }}
          saving={false}
          setTheme={setTheme}
          onSave={onSave}
        />,
      );
    });
    expect(host.textContent).toContain("已就绪（430,000 词条）");
    expect(
      host.querySelector<HTMLInputElement>("input[type=password]")?.value,
    ).toBe("");
    await act(async () => {
      host.querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(setTheme).toHaveBeenCalledWith({ selectionUseLocalDict: false });
    await act(async () => {
      button("测试连接")?.click();
    });
    expect(api.testSelectionTranslation).toHaveBeenCalledWith(
      "baidu",
      expect.any(AbortSignal),
    );
    expect(host.textContent).toContain("已连通 · 142 ms · 注意力");
    await act(async () => {
      button("移除密钥")?.click();
    });
    expect(onSave).toHaveBeenCalledWith({
      baidu: { appId: "saved-app", key: "", hasKey: false },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
