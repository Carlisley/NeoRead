import { useEffect, useReducer, useRef, useState, type DragEvent } from "react";
import { FileText, Paperclip, X } from "lucide-react";
import {
  api,
  blockImageURL,
  chatAttachmentURL,
  RequestError,
  type ChatAttachmentText,
} from "@neoread/api";
import type { ImageAttachment } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@neoread/ui/components/dialog";
import { toast } from "sonner";
import { imageLabel } from "../ImagePreview";

const groupLimit = 4;
const allowedExtensions =
  "png jpg jpeg webp gif pdf txt md markdown tex bib csv tsv json yaml yml xml html css js jsx ts tsx py go rs java c cc cpp h hpp sh sql log toml ini r m";
const accept = allowedExtensions
  .split(" ")
  .map((ext) => "." + ext)
  .join(",");

export function isChatFile(a: ImageAttachment) {
  return a.kind === "text" || a.kind === "pdf";
}
export function chatImageURL(documentId: string, a: ImageAttachment) {
  return a.kind === "image"
    ? chatAttachmentURL(documentId, a.id)
    : blockImageURL(documentId, a.id);
}
export function chatAttachmentName(a: ImageAttachment) {
  return a.name || imageLabel(a);
}

type Upload = {
  name: string;
  progress: number;
  abort: AbortController;
  key: string;
};
type Slot = { key: string; item: ImageAttachment } | Upload;

function fileGroupFull(slots: Slot[], file: boolean) {
  return (
    slots.filter((slot) => "item" in slot && isChatFile(slot.item) === file)
      .length >= groupLimit
  );
}

export function useChatAttachments(documentId: string, draftKey: string) {
  const drafts = useRef(new Map<string, Slot[]>());
  const counter = useRef(0);
  const [, refresh] = useReducer((v: number) => v + 1, 0);
  const get = () => drafts.current.get(draftKey) ?? [];
  const change = (slots: Slot[]) => {
    if (slots.length) drafts.current.set(draftKey, slots);
    else drafts.current.delete(draftKey);
    refresh();
  };
  function deleteDraft(item: ImageAttachment) {
    if (!item.kind || item.kind === "block") return;
    void api.deleteChatAttachment(documentId, item.id).catch((error) => {
      // A question can be saved even if the provider failed to answer it.
      if (
        error instanceof RequestError &&
        (error.status === 409 || error.status === 404)
      )
        return;
      toast.error("未能清理附件草稿，下次启动时会回收过期草稿");
    });
  }
  useEffect(
    () => () => {
      for (const slots of drafts.current.values()) {
        for (const slot of slots) {
          if ("abort" in slot) slot.abort.abort();
        }
      }
      drafts.current.clear();
    },
    [],
  );

  function addFiles(files: File[]) {
    const jobs: { file: File; upload: Upload }[] = [];
    const slots = get().slice();
    for (const file of files) {
      if (slots.length >= groupLimit * 2) {
        toast.info("每次最多附加 4 张图片和 4 个文件");
        break;
      }
      if (file.size > 20 * 1024 * 1024) {
        toast.error(`${file.name}：附件不能超过 20 MiB`);
        continue;
      }
      const upload = {
        key: `upload-${++counter.current}`,
        abort: new AbortController(),
        name: file.name,
        progress: 0,
      };
      slots.push(upload);
      jobs.push({ file, upload });
    }
    if (!jobs.length) return;
    change(slots);
    for (const { file, upload } of jobs) {
      const { key, abort } = upload;
      const update = (next?: Slot) => {
        if (!get().some((slot) => slot.key === key)) return;
        change(
          get().flatMap((slot) =>
            slot.key !== key ? [slot] : next ? [next] : [],
          ),
        );
      };
      void api
        .uploadChatAttachment(documentId, file, {
          signal: abort.signal,
          onProgress: (progress) => update({ ...upload, progress }),
        })
        .then(
          (item) => {
            if (!get().some((slot) => slot.key === key)) {
              deleteDraft(item);
              return;
            }
            if (fileGroupFull(get(), isChatFile(item))) {
              toast.info(
                isChatFile(item)
                  ? "每次最多附加 4 个文件"
                  : "每次最多附加 4 张图片",
              );
              deleteDraft(item);
              update();
              return;
            }
            update({ key, item });
          },
          (error: Error) => {
            if (!abort.signal.aborted) {
              toast.error(`${file.name}：${error.message}`);
              update();
            }
          },
        );
    }
  }
  function addBlock(item: ImageAttachment) {
    const slots = get();
    if (slots.some((slot) => "item" in slot && slot.item.id === item.id))
      return;
    if (slots.length >= groupLimit * 2 || fileGroupFull(slots, false)) {
      toast.info("每次最多附加 4 张图片");
      return;
    }
    change([...slots, { key: item.id, item }]);
  }
  function remove(item: ImageAttachment) {
    change(
      get().filter((slot) => !("item" in slot) || slot.item.id !== item.id),
    );
    deleteDraft(item);
  }
  function cancel(key: string) {
    const slots = get();
    const item = slots.find((slot) => slot.key === key);
    if (!item || !("abort" in item)) return;
    item.abort.abort();
    change(slots.filter((slot) => slot.key !== key));
  }
  function confirmSent(items: ImageAttachment[]) {
    if (!items.length) return;
    change(
      get().filter(
        (slot) =>
          !("item" in slot) || !items.some((item) => slot.item.id === item.id),
      ),
    );
  }
  function prune(validKeys: ReadonlySet<string>) {
    let changed = false;
    for (const [key, slots] of drafts.current) {
      if (key === draftKey || validKeys.has(key)) continue;
      for (const slot of slots) {
        if ("abort" in slot) slot.abort.abort();
        else deleteDraft(slot.item);
      }
      drafts.current.delete(key);
      changed = true;
    }
    if (changed) refresh();
  }

  const slots = get();
  return {
    items: slots.flatMap((slot) => ("item" in slot ? [slot.item] : [])),
    uploads: slots.flatMap((slot) => ("abort" in slot ? [slot] : [])),
    hasPending: () => get().some((slot) => "abort" in slot),
    hasDrafts: () => drafts.current.size > 0,
    addFiles,
    addBlock,
    remove,
    cancel,
    confirmSent,
    prune,
  };
}

/** Stop file drops at the reader boundary, not ordinary text/selection drags. */
export function useChatAttachmentDrop(
  addFiles: (files: File[]) => void,
  disabled = false,
) {
  const [over, setOver] = useState(false);
  const take = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  return {
    over: over && !disabled,
    handlers: {
      onDragEnter(event: DragEvent) {
        if (take(event) && !disabled) setOver(true);
      },
      onDragOver(event: DragEvent) {
        if (take(event)) {
          event.dataTransfer.dropEffect = disabled ? "none" : "copy";
          if (!disabled) setOver(true);
        }
      },
      onDragLeave(event: DragEvent) {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOver(false);
      },
      onDrop(event: DragEvent) {
        if (!take(event)) return;
        setOver(false);
        if (!disabled) addFiles(Array.from(event.dataTransfer.files));
      },
    },
  };
}
export function ChatAttachmentPicker({
  disabled,
  onFiles,
}: {
  disabled: boolean;
  onFiles: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={accept}
        multiple
        hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (!disabled && files.length) onFiles(files);
        }}
      />
      <Button
        variant="ghost"
        size="icon-sm"
        disabled={disabled}
        aria-label="添加图片或文件"
        title="添加图片、PDF 或文本文件"
        onClick={() => input.current?.click()}
      >
        <Paperclip className="size-4" />
      </Button>
    </>
  );
}
function kindLabel(a: ImageAttachment) {
  const format = a.kind === "pdf" ? `PDF · ${a.page} 页` : "文本文件";
  return a.truncated ? `${format} · 已截断` : format;
}

export function ChatAttachmentList({
  documentId,
  items,
  uploads = [],
  onPreview,
  onRemove,
  onCancel,
}: {
  documentId: string;
  items: ImageAttachment[];
  uploads?: Upload[];
  onPreview: (item: ImageAttachment) => void;
  onRemove?: (item: ImageAttachment) => void;
  onCancel?: (key: string) => void;
}) {
  if (!items.length && !uploads.length) return null;
  return (
    <div className="image-attachments">
      {items.map((item) => {
        const name = chatAttachmentName(item);
        const file = isChatFile(item);
        return (
          <div
            key={item.id}
            className={file ? "chat-file-attachment" : "image-attachment"}
            data-removable={!!onRemove}
          >
            <Button
              className="attachment-preview"
              variant="ghost"
              title={name}
              aria-label={`查看附件：${name}`}
              onClick={() => onPreview(item)}
            >
              {file ? (
                <>
                  <FileText className="size-4 shrink-0 text-muted-foreground" />
                  <div className="chat-file-name">
                    <span>{name}</span>
                    <small>{kindLabel(item)}</small>
                  </div>
                </>
              ) : (
                <>
                  <img src={chatImageURL(documentId, item)} alt="" />
                  <span>{name}</span>
                </>
              )}
            </Button>
            {onRemove && (
              <Button
                className="attachment-remove"
                variant="ghost"
                size="icon-xs"
                aria-label={`移除附件：${name}`}
                onClick={() => onRemove(item)}
              >
                <X />
              </Button>
            )}
          </div>
        );
      })}
      {uploads.map(({ name, key, progress }) => (
        <div key={key} className="chat-file-attachment" data-removable="true">
          <div className="attachment-preview">
            <FileText className="size-4 shrink-0 text-muted-foreground" />
            <div className="chat-file-name">
              <span title={name}>{name}</span>
              <small role="status">
                {progress < 1
                  ? `上传中 · ${Math.floor(progress * 100)}%`
                  : "正在读取文件…"}
              </small>
            </div>
          </div>
          <Button
            className="attachment-remove"
            variant="ghost"
            size="icon-xs"
            aria-label={`取消上传：${name}`}
            onClick={() => onCancel?.(key)}
          >
            <X />
          </Button>
        </div>
      ))}
    </div>
  );
}

export function ChatTextAttachmentPreview({
  documentId,
  item,
  onClose,
}: {
  documentId: string;
  item: ImageAttachment;
  onClose: () => void;
}) {
  const [data, setData] = useState<ChatAttachmentText>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    void api.readChatAttachmentText(documentId, item.id, abort.signal).then(
      (result) => {
        if (!abort.signal.aborted) setData(result);
      },
      (error: Error) => {
        if (!abort.signal.aborted) setError(error.message);
      },
    );
    return () => abort.abort();
  }, [documentId, item.id]);
  const status =
    data?.kind === "pdf"
      ? `PDF · 共 ${data.pages} 页，读取前 ${data.extractedPages} 页`
      : "文本文件";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="chat-text-preview">
        <DialogHeader className="min-w-0 pr-7">
          <DialogTitle className="break-all">
            {chatAttachmentName(item)}
          </DialogTitle>
          <DialogDescription>
            {status}
            {data && ` · ${data.charCount.toLocaleString()} 字符`}
            {data?.truncated
              ? " · 预览已截断"
              : item.truncated
                ? " · 对话只使用了部分正文"
                : ""}
          </DialogDescription>
        </DialogHeader>
        {data ? (
          <pre tabIndex={0}>{data.text}</pre>
        ) : error ? (
          <div role="alert">{error}</div>
        ) : (
          <div role="status">正在读取附件…</div>
        )}
      </DialogContent>
    </Dialog>
  );
}
