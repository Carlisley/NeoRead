// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  selectionTranslateShortcut,
  useAltWordLookup,
  wordSpan,
} from "./useAltWordLookup";

it("picks whole hyphenated and apostrophized words", () => {
  expect(wordSpan(" self-attention and don't ", 9)?.text).toBe(
    "self-attention",
  );
  expect(wordSpan(" self-attention and don't ", 24)?.text).toBe("don't");
  expect(wordSpan("  model", 0)).toBeUndefined();
});

it("recognizes only unmodified T outside editing fields", () => {
  expect(
    selectionTranslateShortcut(new KeyboardEvent("keydown", { key: "t" })),
  ).toBe(true);
  expect(
    selectionTranslateShortcut(
      new KeyboardEvent("keydown", { key: "t", ctrlKey: true }),
    ),
  ).toBe(false);
  expect(
    selectionTranslateShortcut(
      new KeyboardEvent("keydown", { key: "t", isComposing: true }),
    ),
  ).toBe(false);
  const input = document.createElement("textarea");
  const event = new KeyboardEvent("keydown", { key: "t" });
  input.dispatchEvent(event);
  expect(selectionTranslateShortcut(event)).toBe(false);
});

it("debounces Alt hover without consuming paragraph hover, reuses it when pinning, and closes only temporary lookup", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const notify = vi.fn();
  const pointerHover = vi.fn();
  const Host = () => {
    const pane = useRef<HTMLDivElement>(null);
    useAltWordLookup(pane, true, false, false, notify);
    return (
      <div ref={pane} onPointerMove={pointerHover}>
        <div className="textLayer">The transformer attends</div>
      </div>
    );
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Host />));
    const el = host.querySelector(".textLayer")!;
    const caret = document.createRange();
    caret.setStart(el.firstChild!, 8);
    caret.collapse(true);
    Object.defineProperty(document, "caretRangeFromPoint", {
      configurable: true,
      value: () => caret,
    });
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [new DOMRect(10, 10, 90, 20)],
    });
    const move = () =>
      el.dispatchEvent(
        new MouseEvent("pointermove", {
          clientX: 30,
          clientY: 20,
          bubbles: true,
          altKey: true,
        }),
      );
    await act(async () => {
      move();
      vi.advanceTimersByTime(119);
    });
    expect(pointerHover).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    const hover = notify.mock.calls[0][0];
    expect(hover).toMatchObject({
      text: "transformer",
      context: { before: "The", after: "attends" },
    });
    expect(notify).toHaveBeenCalledWith(hover, false);
    const release = new KeyboardEvent("keyup", {
      key: "Alt",
      cancelable: true,
    });
    await act(async () => window.dispatchEvent(release));
    expect(release.defaultPrevented).toBe(true);
    expect(notify).toHaveBeenLastCalledWith(null, false);
    await act(async () => {
      move();
      vi.advanceTimersByTime(120);
    });
    const second = notify.mock.calls.at(-1)![0];
    const down = new MouseEvent("pointerdown", {
      clientX: 30,
      clientY: 20,
      bubbles: true,
      cancelable: true,
      altKey: true,
    });
    await act(async () => el.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    expect(notify.mock.calls.at(-1)![0]).toBe(second);
    expect(notify).toHaveBeenLastCalledWith(second, true);
    await act(async () =>
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" })),
    );
    expect(notify).toHaveBeenLastCalledWith(second, true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Reflect.deleteProperty(document, "caretRangeFromPoint");
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
