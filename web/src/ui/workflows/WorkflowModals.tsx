import { useRef } from "preact/hooks";
import { Upload } from "lucide-preact";
import type { WorkflowModalState, WorkflowsStore } from "../../domain/workflows.ts";
import { Banner, Button, ModalFrame } from "../shared/components.tsx";

export function WorkflowModals({
  store,
  modal,
}: {
  store: WorkflowsStore;
  modal: WorkflowModalState;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  if (!modal) return null;

  if (modal.kind === "unsaved") {
    return (
      <ModalFrame
        title="有未保存的更改"
        widthClass="max-w-md"
        onClose={() => {
          if (!modal.saving) void store.resolveUnsaved("cancel");
        }}
      >
        <div class="space-y-4">
          <p class="text-[14px] leading-relaxed text-[var(--text-secondary)]">
            工作流{" "}
            <code class="font-mono-code rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[13px] text-[var(--text)]">
              {modal.stem}
            </code>{" "}
            的工具契约尚未保存，继续操作将离开当前编辑。
          </p>
          <div class="flex flex-wrap justify-end gap-2.5 pt-1">
            <Button
              size="md"
              disabled={modal.saving}
              onClick={() => void store.resolveUnsaved("cancel")}
            >
              留在当前
            </Button>
            <Button
              size="md"
              variant="dangerGhost"
              disabled={modal.saving}
              onClick={() => void store.resolveUnsaved("discard")}
            >
              放弃更改
            </Button>
            <Button
              size="md"
              variant="primary"
              loading={modal.saving}
              onClick={() => void store.resolveUnsaved("save")}
            >
              保存并继续
            </Button>
          </div>
        </div>
      </ModalFrame>
    );
  }

  return (
    <ModalFrame
      title="导入 ComfyUI 工作流"
      widthClass="max-w-xl"
      onClose={() => {
        if (!modal.submitting) store.closeModal();
      }}
    >
      <div class="space-y-4">
        <div class="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-1">
          <button
            type="button"
            onClick={() => store.updateImportModal({ tab: "upload", error: null })}
            class={`rounded-md px-3.5 py-1.5 text-[13.5px] font-medium transition-colors cursor-pointer ${
              modal.tab === "upload"
                ? "bg-[var(--surface)] text-[var(--text)] shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text)]"
            }`}
          >
            上传文件
          </button>
          <button
            type="button"
            onClick={() => store.updateImportModal({ tab: "paste", error: null })}
            class={`rounded-md px-3.5 py-1.5 text-[13.5px] font-medium transition-colors cursor-pointer ${
              modal.tab === "paste"
                ? "bg-[var(--surface)] text-[var(--text)] shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text)]"
            }`}
          >
            粘贴 JSON
          </button>
        </div>

        {modal.error && <Banner tone="danger">{modal.error}</Banner>}

        {modal.tab === "upload" ? (
          <div class="space-y-3">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json"
              class="hidden"
              onChange={(ev) => {
                const input = ev.currentTarget as HTMLInputElement;
                const file = input.files?.[0];
                input.value = "";
                if (!file) return;
                store.closeModal();
                store.requestUploadFile(file);
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              class="flex w-full flex-col items-center justify-center gap-2.5 rounded-xl border-2 border-dashed border-[var(--border-strong)] bg-[var(--surface-subtle)] px-6 py-11 text-center transition-colors hover:border-[var(--primary)] hover:bg-[var(--primary-soft)]/30 cursor-pointer"
            >
              <Upload class="w-8 h-8 text-[var(--primary)]" />
              <span class="text-[14.5px] font-medium text-[var(--text)]">
                点击选择 ComfyUI API 格式工作流文件
              </span>
              <span class="text-[13px] text-[var(--muted)]">
                支持将 .json 文件直接拖入页面上传
              </span>
            </button>
          </div>
        ) : (
          <div class="space-y-4">
            <div>
              <label
                for="paste-stem"
                class="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]"
              >
                工作流文件名
              </label>
              <input
                id="paste-stem"
                type="text"
                value={modal.stem}
                placeholder="不含 .json 后缀，例如：flux_portrait"
                onInput={(ev) =>
                  store.updateImportModal({
                    stem: (ev.currentTarget as HTMLInputElement).value,
                    error: null,
                  })
                }
                class="field-control font-mono-code"
              />
            </div>

            <div>
              <label
                for="paste-json"
                class="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]"
              >
                工作流 JSON
              </label>
              <textarea
                id="paste-json"
                rows={10}
                spellcheck={false}
                value={modal.jsonText}
                placeholder="粘贴从 ComfyUI 导出的 API Format JSON..."
                onInput={(ev) =>
                  store.updateImportModal({
                    jsonText: (ev.currentTarget as HTMLTextAreaElement).value,
                    error: null,
                  })
                }
                class="field-control font-mono-code min-h-[220px] resize-y leading-relaxed text-[13px]"
              />
            </div>

            <div class="flex justify-end gap-2.5 pt-1">
              <Button
                size="md"
                disabled={modal.submitting}
                onClick={() => store.closeModal()}
              >
                取消
              </Button>
              <Button
                size="md"
                variant="primary"
                loading={modal.submitting}
                onClick={() => void store.submitPasteImport()}
              >
                导入工作流
              </Button>
            </div>
          </div>
        )}
      </div>
    </ModalFrame>
  );
}
