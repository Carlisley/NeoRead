// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import type { ImageAttachment } from "@neoread/core";
import { toast } from "sonner";
import { ChatCommandInput } from "./ChatCommandInput";
import {
  ChatAttachmentList,
  ChatAttachmentPicker,
  ChatTextAttachmentPreview,
  useChatAttachmentDrop,
  useChatAttachments,
} from "./ChatAttachments";

vi.mock("@neoread/api", async (original) => ({
  ...(await original<typeof import("@neoread/api")>()),
  api: {
    uploadChatAttachment: vi.fn(),
    readChatAttachmentText: vi.fn(),
    deleteChatAttachment: vi.fn(),
  },
}));
vi.mock("./custom-prompts", () => ({
  useCustomPrompts: () => ({ prompts: [], loading: false }),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn() },
}));

let host: HTMLDivElement;
let root: Root;
const globalDrop = vi.fn();
const uploaded = (
  name: string,
  kind: "image" | "text" | "pdf",
): ImageAttachment => ({
  id: "fixture-" + name,
  label: kind,
  kind,
  name,
  page: kind === "pdf" ? 12 : 0,
});
const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
function eventWithData(type: string, key: string, data: object) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, key, { value: data });
  return event;
}
function Composer({ draft = "a" }: { draft?: string }) {
  const attachments = useChatAttachments("doc", draft);
  const drop = useChatAttachmentDrop(attachments.addFiles);
  const input = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState<ImageAttachment>();
  return (
    <div onDrop={globalDrop}>
      <section {...drop.handlers} data-over={drop.over || undefined}>
        <ChatCommandInput
          documentId="doc"
          inputRef={input}
          value=""
          onChange={() => {}}
          onSkillChange={() => {}}
          onNew={() => {}}
          onExit={() => {}}
          onSend={() => {}}
          onPasteFiles={attachments.addFiles}
        />
        <ChatAttachmentPicker disabled={false} onFiles={attachments.addFiles} />
        <ChatAttachmentList
          documentId="doc"
          items={attachments.items}
          uploads={attachments.uploads}
          onPreview={setPreview}
          onRemove={attachments.remove}
          onCancel={attachments.cancel}
        />
        <button
          aria-label="发送问题"
          disabled={attachments.hasPending() || !attachments.items.length}
        />
      </section>
      {preview && (
        <ChatTextAttachmentPreview
          documentId="doc"
          item={preview}
          onClose={() => setPreview(undefined)}
        />
      )}
    </div>
  );
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.mocked(api.deleteChatAttachment).mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("adds a pasted screenshot but leaves ordinary text paste to the textarea", async () => {
  const shot = new File(["png"], "截图.png", { type: "image/png" });
  vi.mocked(api.uploadChatAttachment).mockResolvedValue(
    uploaded(shot.name, "image"),
  );
  await act(async () => root.render(<Composer />));
  const input = host.querySelector("textarea")!;
  const file = eventWithData("paste", "clipboardData", {
    files: [],
    items: [{ kind: "file", getAsFile: () => shot }],
  });
  const text = eventWithData("paste", "clipboardData", {
    files: [],
    items: [{ kind: "string" }],
  });
  await act(async () => {
    input.dispatchEvent(file);
    input.dispatchEvent(text);
  });
  expect(file.defaultPrevented).toBe(true);
  expect(text.defaultPrevented).toBe(false);
  expect(api.uploadChatAttachment).toHaveBeenCalledTimes(1);
  expect(api.uploadChatAttachment).toHaveBeenCalledWith(
    "doc",
    shot,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(
    button("查看附件：截图.png")?.querySelector("img")?.getAttribute("src"),
  ).toContain("/neoread-chat-images/");
});

it("stops a mixed file drop from reaching the library and previews the extracted PDF as text", async () => {
  const files = [
    new File(["pdf"], "paper.pdf"),
    new File(["source"], "notes.py"),
  ];
  const pdf = uploaded(files[0].name, "pdf");
  vi.mocked(api.uploadChatAttachment)
    .mockResolvedValueOnce(pdf)
    .mockResolvedValueOnce(uploaded(files[1].name, "text"));
  vi.mocked(api.readChatAttachmentText).mockResolvedValue({
    id: pdf.id,
    kind: "pdf",
    name: files[0].name,
    pages: 12,
    extractedPages: 12,
    text: "<img src=unsafe> Extracted text",
    truncated: false,
    charCount: 31,
  });
  await act(async () => root.render(<Composer />));
  const target = host.querySelector("textarea")!;
  const transfer = { files, types: ["Files"], dropEffect: "none" };
  await act(async () =>
    target.dispatchEvent(eventWithData("dragover", "dataTransfer", transfer)),
  );
  expect(transfer.dropEffect).toBe("copy");
  expect(host.querySelector("section")?.hasAttribute("data-over")).toBe(true);
  await act(async () =>
    target.dispatchEvent(eventWithData("drop", "dataTransfer", transfer)),
  );
  expect(globalDrop).not.toHaveBeenCalled();
  expect(host.textContent).toContain("PDF · 12 页");
  expect(host.textContent).toContain("notes.py");
  await act(async () => button("查看附件：paper.pdf")?.click());
  expect(document.body.querySelector("pre")?.textContent).toBe(
    "<img src=unsafe> Extracted text",
  );
  expect(document.body.querySelector("pre img")).toBeNull();
});

it("does not send pending uploads, keeps them on their own session, and removes discarded drafts", async () => {
  const file = new File(["pdf"], "paper.pdf");
  const pdf = uploaded(file.name, "pdf");
  let finish!: (item: ImageAttachment) => void;
  vi.mocked(api.uploadChatAttachment).mockImplementationOnce(
    (_id, _file, options) => {
      options?.onProgress?.(1);
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  );
  await act(async () => root.render(<Composer />));
  const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(picker.multiple).toBe(true);
  expect(picker.accept).toContain(".pdf");
  Object.defineProperty(picker, "files", { configurable: true, value: [file] });
  await act(async () =>
    picker.dispatchEvent(new Event("change", { bubbles: true })),
  );
  expect(button("发送问题")?.disabled).toBe(true);
  expect(host.textContent).toContain("正在读取文件");
  await act(async () => root.render(<Composer draft="b" />));
  await act(async () => finish(pdf));
  expect(button("查看附件：paper.pdf")).toBeNull();
  await act(async () => root.render(<Composer draft="a" />));
  expect(button("发送问题")?.disabled).toBe(false);
  await act(async () => button("移除附件：paper.pdf")?.click());
  expect(api.deleteChatAttachment).toHaveBeenCalledWith("doc", pdf.id);
  expect(button("查看附件：paper.pdf")).toBeNull();
});

it("discards excess uploads without removing accepted attachments", async () => {
  const files = Array.from(
    { length: 5 },
    (_, index) => new File(["file"], index + ".md"),
  );
  vi.mocked(api.uploadChatAttachment).mockImplementation(async (_id, file) =>
    uploaded(file.name, "text"),
  );
  await act(async () => root.render(<Composer />));
  await act(async () =>
    host
      .querySelector("section")!
      .dispatchEvent(
        eventWithData("drop", "dataTransfer", { files, types: ["Files"] }),
      ),
  );
  expect(host.querySelectorAll(".chat-file-attachment")).toHaveLength(4);
  expect(toast.info).toHaveBeenCalledWith("每次最多附加 4 个文件");
  expect(api.deleteChatAttachment).toHaveBeenCalledWith("doc", "fixture-4.md");
});

it("removes a cancelled upload and cleans up a late save response", async () => {
  const file = new File(["a"], "cancel.txt");
  let signal: AbortSignal | undefined;
  let finish!: (item: ImageAttachment) => void;
  vi.mocked(api.uploadChatAttachment).mockImplementationOnce(
    (_id, _file, options) => {
      signal = options?.signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  );
  await act(async () => root.render(<Composer />));
  await act(async () =>
    host
      .querySelector("section")!
      .dispatchEvent(
        eventWithData("drop", "dataTransfer", {
          files: [file],
          types: ["Files"],
        }),
      ),
  );
  await act(async () => button("取消上传：cancel.txt")?.click());
  expect(signal?.aborted).toBe(true);
  expect(button("取消上传：cancel.txt")).toBeNull();
  const saved = uploaded(file.name, "text");
  await act(async () => finish(saved));
  expect(api.deleteChatAttachment).toHaveBeenCalledWith("doc", saved.id);
  expect(button("查看附件：cancel.txt")).toBeNull();
});

it("keeps existing illustrations and new file previews side by side in history", async () => {
  const block = { id: "p5-b8", page: 5, label: "figure" };
  const file = uploaded("method.tex", "text");
  const preview = vi.fn();
  await act(async () =>
    root.render(
      <ChatAttachmentList
        documentId="doc"
        items={[block, file]}
        onPreview={preview}
      />,
    ),
  );
  expect(host.querySelector("img")?.getAttribute("src")).toContain(
    "/doc/assets/p5-b8.png",
  );
  expect(host.querySelector("[aria-label^='移除附件']")).toBeNull();
  await act(async () => button("查看附件：method.tex")?.click());
  expect(preview).toHaveBeenCalledWith(file);
});

it("gives unnamed or blob pasted screenshots a readable filename", async () => {
  vi.mocked(api.uploadChatAttachment).mockImplementation(async (_id, file) =>
    uploaded(file.name, "image"),
  );
  await act(async () => root.render(<Composer />));
  const area = host.querySelector<HTMLTextAreaElement>("textarea")!;
  const unnamed = new File(["png"], "", { type: "image/png" });
  const blobNamed = new File(["jpg"], "blob", { type: "image/jpeg" });
  await act(async () =>
    area.dispatchEvent(
      eventWithData("paste", "clipboardData", {
        files: [unnamed, blobNamed],
        items: [],
      }),
    ),
  );
  expect(
    vi.mocked(api.uploadChatAttachment).mock.calls.map(([, f]) => f.name),
  ).toEqual(["截图.png", "截图.jpg"]);
});

it("prunes drafts for deleted sessions and clears hasDrafts", async () => {
  let apiRef!: ReturnType<typeof useChatAttachments>;
  function Harness({ draft }: { draft: string }) {
    apiRef = useChatAttachments("doc", draft);
    return null;
  }
  const saved = uploaded("draft.md", "text");
  vi.mocked(api.uploadChatAttachment).mockResolvedValueOnce(saved);
  await act(async () => root.render(<Harness draft="doc:s1" />));
  await act(async () => {
    apiRef.addFiles([new File(["hello"], "draft.md")]);
  });
  expect(apiRef.hasDrafts()).toBe(true);
  await act(async () => root.render(<Harness draft="doc:s2" />));
  await act(async () => {
    apiRef.prune(new Set(["doc:s2"]));
  });
  expect(api.deleteChatAttachment).toHaveBeenCalledWith("doc", saved.id);
  expect(apiRef.hasDrafts()).toBe(false);
});
