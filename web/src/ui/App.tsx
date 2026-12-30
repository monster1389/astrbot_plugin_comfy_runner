import { useEffect, useRef, useState } from "preact/hooks";
import { RefreshCw, Save, Trash2, Upload } from "lucide-preact";
import type { PluginBridge } from "../domain/bridge.ts";
import { LorasStore } from "../domain/loras.ts";
import { WorkflowsStore } from "../domain/workflows.ts";
import { LorasView } from "./loras/LorasView.tsx";
import { Button, Toast } from "./shared/components.tsx";
import { useStore, useThemeSync } from "./shared/hooks.ts";
import { WorkflowModals } from "./workflows/WorkflowModals.tsx";
import { WorkflowSidebar } from "./workflows/WorkflowSidebar.tsx";
import { WorkflowWorkspace } from "./workflows/WorkflowWorkspace.tsx";

type MainView = "workflows" | "loras";

export function App({
  bridge,
  workflowsStore,
  lorasStore,
}: {
  bridge: PluginBridge | null;
  workflowsStore: WorkflowsStore | null;
  lorasStore: LorasStore | null;
}) {
  useThemeSync(bridge);
  const [activeView, setActiveView] = useState<MainView>("workflows");
  const [draggingFile, setDraggingFile] = useState(false);
  const dragDepthRef = useRef(0);

  if (!bridge || !workflowsStore || !lorasStore) {
    return (
      <div class="flex h-full items-center justify-center p-6">
        <div class="max-w-md rounded-xl border border-[var(--danger-border)] bg-[var(--surface)] p-6 text-center shadow-[var(--shadow-sm)]">
          <h1 class="text-[15px] font-semibold text-[var(--danger)]">
            未检测到 AstrBot 插件视图环境
          </h1>
          <p class="mt-2 text-[13px] text-[var(--text-secondary)]">
            请从 AstrBot Dashboard 的插件视图入口打开本页面。
          </p>
        </div>
      </div>
    );
  }

  return (
    <ConnectedApp
      activeView={activeView}
      setActiveView={setActiveView}
      draggingFile={draggingFile}
      setDraggingFile={setDraggingFile}
      dragDepthRef={dragDepthRef}
      workflowsStore={workflowsStore}
      lorasStore={lorasStore}
    />
  );
}

function ConnectedApp({
  activeView,
  setActiveView,
  draggingFile,
  setDraggingFile,
  dragDepthRef,
  workflowsStore,
  lorasStore,
}: {
  activeView: MainView;
  setActiveView: (view: MainView) => void;
  draggingFile: boolean;
  setDraggingFile: (dragging: boolean) => void;
  dragDepthRef: preact.RefObject<number>;
  workflowsStore: WorkflowsStore;
  lorasStore: LorasStore;
}) {
  const wfState = useStore(workflowsStore);
  const loraState = useStore(lorasStore);
  const wfDirty = workflowsStore.isDirty();
  const loraDirty = lorasStore.isDirty();
  const wfIssues = workflowsStore.getValidationIssues();

  const activeToast = activeView === "workflows" ? wfState.toast : loraState.toast;

  useEffect(() => {
    if (!activeToast) return;
    const timer = setTimeout(() => {
      if (activeView === "workflows") workflowsStore.clearToast();
      else lorasStore.clearToast();
    }, 3200);
    return () => clearTimeout(timer);
  }, [activeToast?.id, activeView, workflowsStore, lorasStore]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
        ev.preventDefault();
        if (activeView === "workflows") {
          if (wfState.modal) return;
          if (wfState.selectedStem && wfState.detail?.has_workflow) {
            void workflowsStore.saveContract();
          }
        } else if (lorasStore.isDirty() && !lorasStore.isBusy()) {
          void lorasStore.saveAll();
        }
        return;
      }

      if (ev.key === "Escape") {
        if (activeView === "workflows") {
          if (wfState.modal) {
            if (wfState.modal.kind === "unsaved" && !wfState.modal.saving) {
              void workflowsStore.resolveUnsaved("cancel");
            } else if (wfState.modal.kind === "import" && !wfState.modal.submitting) {
              workflowsStore.closeModal();
            }
          } else if (wfState.deleteConfirmOpen) {
            workflowsStore.setDeleteConfirmOpen(false);
          } else if (wfState.nodeBrowserOpen && window.innerWidth < 1120) {
            workflowsStore.toggleNodeBrowser(false);
          }
        } else {
          if (loraState.confirmRefresh) lorasStore.resolveRefreshConfirm(false);
          else if (loraState.confirmDelete) lorasStore.cancelDelete();
        }
      }
    };

    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      if (workflowsStore.isDirty() || lorasStore.isDirty()) {
        ev.preventDefault();
        ev.returnValue = "";
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [
    activeView,
    wfState.modal,
    wfState.selectedStem,
    wfState.detail?.has_workflow,
    wfState.deleteConfirmOpen,
    wfState.nodeBrowserOpen,
    loraState.confirmRefresh,
    loraState.confirmDelete,
    workflowsStore,
    lorasStore,
  ]);

  useEffect(() => {
    const onDragEnter = (ev: DragEvent) => {
      if (activeView !== "workflows") return;
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
      dragDepthRef.current = (dragDepthRef.current ?? 0) + 1;
      setDraggingFile(true);
    };
    const onDragOver = (ev: DragEvent) => {
      if (activeView !== "workflows") return;
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
    };
    const onDragLeave = () => {
      dragDepthRef.current = Math.max(0, (dragDepthRef.current ?? 0) - 1);
      if (dragDepthRef.current === 0) setDraggingFile(false);
    };
    const onDrop = (ev: DragEvent) => {
      if (activeView !== "workflows") return;
      ev.preventDefault();
      dragDepthRef.current = 0;
      setDraggingFile(false);
      const file = ev.dataTransfer?.files?.[0];
      if (!file) return;
      workflowsStore.closeModal();
      workflowsStore.requestUploadFile(file);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [activeView, dragDepthRef, setDraggingFile, workflowsStore]);

  const missingLoraCount = loraState.remoteAvailable
    ? loraState.items.filter((item) => !item.existsRemote).length
    : 0;

  function switchMainView(view: MainView) {
    setActiveView(view);
    if (view === "loras") {
      void lorasStore.ensureLoaded();
    }
  }

  return (
    <div class="flex h-full w-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <header class="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)] px-3.5">
        <nav
          class="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-0.5"
          role="tablist"
          aria-label="主视图切换"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeView === "workflows"}
            onClick={() => switchMainView("workflows")}
            class={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12.5px] font-medium transition-colors cursor-pointer ${
              activeView === "workflows"
                ? "bg-[var(--surface)] text-[var(--text)] shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text)]"
            }`}
          >
            <span>工作流</span>
            <span class="rounded-full bg-[var(--primary-soft)] px-1.5 py-0.2 text-[11px] font-semibold text-[var(--primary)] tabular-nums">
              {wfState.items.length}
            </span>
            {wfDirty && (
              <span
                class="h-1.5 w-1.5 rounded-full bg-[var(--primary)]"
                title="工作流契约有未保存更改"
              />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeView === "loras"}
            onClick={() => switchMainView("loras")}
            class={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12.5px] font-medium transition-colors cursor-pointer ${
              activeView === "loras"
                ? "bg-[var(--surface)] text-[var(--text)] shadow-xs"
                : "text-[var(--text-secondary)] hover:text-[var(--text)]"
            }`}
          >
            <span>LoRA 元数据</span>
            {loraState.loaded && (
              <span class="rounded-full bg-[var(--surface-elevated)] px-1.5 py-0.2 text-[11px] text-[var(--text-secondary)] tabular-nums">
                {loraState.items.length}
              </span>
            )}
            {loraDirty && (
              <span
                class="h-1.5 w-1.5 rounded-full bg-[var(--primary)]"
                title="LoRA 元数据有未保存更改"
              />
            )}
          </button>
        </nav>

        <div class="flex items-center gap-2">
          {activeView === "workflows" ? (
            <Button
              variant="primary"
              size="sm"
              loading={wfState.busyAction === "upload"}
              onClick={() => workflowsStore.openImportModal("upload")}
            >
              {wfState.busyAction !== "upload" && <Upload class="w-3.5 h-3.5" />}
              <span>导入工作流</span>
            </Button>
          ) : (
            <>
              {missingLoraCount > 0 && (
                <Button
                  size="sm"
                  variant="dangerGhost"
                  disabled={lorasStore.isBusy()}
                  onClick={() => lorasStore.requestCleanMissing()}
                >
                  <Trash2 class="w-3.5 h-3.5" />
                  <span>清理远端缺失 ({missingLoraCount})</span>
                </Button>
              )}
              <Button
                size="sm"
                loading={loraState.refreshingRemote}
                disabled={lorasStore.isBusy()}
                onClick={() => lorasStore.requestRefreshRemote()}
              >
                {!loraState.refreshingRemote && <RefreshCw class="w-3.5 h-3.5" />}
                <span>刷新远端列表</span>
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={loraState.saving}
                disabled={!loraDirty || lorasStore.isBusy()}
                onClick={() => void lorasStore.saveAll()}
                title="保存全部 LoRA 元数据更改 (Ctrl+S)"
              >
                {!loraState.saving && <Save class="w-3.5 h-3.5" />}
                <span>保存更改</span>
              </Button>
            </>
          )}
        </div>
      </header>

      <Toast
        toast={activeToast}
        onClose={() => {
          if (activeView === "workflows") workflowsStore.clearToast();
          else lorasStore.clearToast();
        }}
      />

      {activeView === "workflows" ? (
        <main class="flex flex-1 min-h-0 min-w-0 overflow-hidden">
          <WorkflowSidebar
            store={workflowsStore}
            state={wfState}
            isDirty={wfDirty}
          />
          <WorkflowWorkspace
            store={workflowsStore}
            state={wfState}
            isDirty={wfDirty}
            issues={wfIssues}
          />
        </main>
      ) : (
        <LorasView store={lorasStore} state={loraState} />
      )}

      <WorkflowModals store={workflowsStore} modal={wfState.modal} />

      {draggingFile && (
        <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-xs">
          <div class="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-[var(--primary)] bg-[var(--surface)] px-12 py-10 text-center shadow-[var(--shadow-md)]">
            <Upload class="w-9 h-9 text-[var(--primary)]" />
            <p class="text-[14px] font-medium text-[var(--text)]">
              松开以上传 ComfyUI API 格式工作流（.json）
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
