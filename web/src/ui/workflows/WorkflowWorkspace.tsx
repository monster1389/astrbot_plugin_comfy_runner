import { useEffect, useRef, useState } from "preact/hooks";
import {
  AlertTriangle,
  Copy,
  Download,
  FileCode2,
  MoreHorizontal,
  Network,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  Upload,
} from "lucide-preact";
import {
  draftToSafeContract,
  type ValidationIssue,
} from "../../domain/contract.ts";
import type {
  WorkflowStoreState,
  WorkflowsStore,
  WorkspaceTab,
} from "../../domain/workflows.ts";
import { Badge, Banner, Button, Switch } from "../shared/components.tsx";
import { copyToClipboard } from "../shared/hooks.ts";
import { ContractEditor } from "./ContractEditor.tsx";
import { JsonSourceView } from "./JsonSourceView.tsx";
import { ModelInspectView } from "./ModelInspectView.tsx";
import { NodeBrowser } from "./NodeBrowser.tsx";

const TABS: ReadonlyArray<[WorkspaceTab, string]> = [
  ["form", "契约编辑"],
  ["inspect", "模型公开视图"],
  ["json", "JSON 源码"],
];

export function WorkflowWorkspace({
  store,
  state,
  isDirty,
  issues,
}: {
  store: WorkflowsStore;
  state: WorkflowStoreState;
  isDirty: boolean;
  issues: readonly ValidationIssue[];
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const mainScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMenuOpen(false);
  }, [state.selectedStem]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  function scrollAndPulse(selector: string) {
    requestAnimationFrame(() => {
      const el = mainScrollRef.current?.querySelector<HTMLElement>(selector);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("ring-2", "ring-[var(--primary)]");
      setTimeout(() => {
        el.classList.remove("ring-2", "ring-[var(--primary)]");
      }, 1200);
    });
  }

  function handleJumpToInput(uid: string) {
    if (!store.switchTab("form")) return;
    if (!state.expandedInputUids.has(uid)) {
      store.toggleInputExpanded(uid);
    }
    scrollAndPulse(`[data-input-uid="${uid}"]`);
  }

  function handleJumpToOutput(uid: string) {
    if (!store.switchTab("form")) return;
    scrollAndPulse(`[data-output-uid="${uid}"]`);
  }

  function handleFocusIssue(issue: ValidationIssue) {
    const target = issue.target;
    const draft = state.draft;
    if (!target || !draft) return;
    if (!store.switchTab("form")) return;

    if (target.section === "basics") {
      const id = target.field === "name" ? "#wf-tool-name" : "#wf-tool-desc";
      requestAnimationFrame(() => {
        const el = mainScrollRef.current?.querySelector<HTMLElement>(id);
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
        el?.focus();
      });
      return;
    }
    if (target.section === "input") {
      const row =
        (target.key
          ? draft.inputs.find((r) => r.key.trim() === target.key)
          : undefined) ??
        (target.index !== undefined ? draft.inputs[target.index] : undefined);
      if (row) handleJumpToInput(row.uid);
      return;
    }
    if (target.section === "output") {
      const row =
        (target.key
          ? draft.outputs.find((r) => r.key.trim() === target.key)
          : undefined) ??
        (target.index !== undefined ? draft.outputs[target.index] : undefined);
      if (row) handleJumpToOutput(row.uid);
      return;
    }
    if (target.section === "lora") {
      const row =
        (target.key
          ? draft.loras.find((r) => r.key.trim() === target.key)
          : undefined) ??
        (target.index !== undefined ? draft.loras[target.index] : undefined);
      if (row) scrollAndPulse(`[data-lora-uid="${row.uid}"]`);
    }
  }

  async function handleCopyJson() {
    if (!state.draft) return;
    setMenuOpen(false);
    const text = state.rawJson.dirty
      ? state.rawJson.text
      : JSON.stringify(draftToSafeContract(state.draft), null, 2);
    const ok = await copyToClipboard(text);
    store.showToast(ok ? "已复制契约 JSON" : "复制失败", ok ? "ok" : "err");
  }

  function handleExportJson() {
    if (!state.draft || !state.selectedStem) return;
    setMenuOpen(false);
    const text = state.rawJson.dirty
      ? state.rawJson.text
      : JSON.stringify(draftToSafeContract(state.draft), null, 2);
    const blob = new Blob([`${text}\n`], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${state.selectedStem}.tool.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  if (state.loadingDetail && !state.detail) {
    return (
      <section class="flex flex-1 min-w-0 items-center justify-center bg-[var(--bg)]">
        <div class="flex items-center gap-2.5 text-[14px] text-[var(--muted)]">
          <RefreshCw class="w-4 h-4 animate-spin text-[var(--primary)]" />
          <span>正在加载工作流详情...</span>
        </div>
      </section>
    );
  }

  if (!state.detail || !state.draft) {
    return (
      <section class="flex flex-1 min-w-0 flex-col bg-[var(--bg)] overflow-hidden">
        {state.remoteState.kind === "unreachable" && (
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5">
            <Banner
              tone="warn"
              actions={
                <Button
                  size="xs"
                  loading={state.checkingAllRemote}
                  onClick={() => void store.loadWorkflows({ remote: true, refresh: true })}
                >
                  重新核对
                </Button>
              }
            >
              <span class="font-medium">ComfyUI 远端暂不可达，当前展示本地校验结果。</span>
              <span class="ml-2 text-[12.5px] text-[var(--text-secondary)] break-all">
                {state.remoteState.error}
              </span>
            </Banner>
          </div>
        )}
        <div class="flex flex-1 items-center justify-center p-6">
          <div class="flex max-w-md flex-col items-center gap-3.5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-10 py-10 text-center shadow-[var(--shadow-sm)]">
            <div class="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--primary-soft)] text-[var(--primary)]">
              <FileCode2 class="w-6 h-6" />
            </div>
            <h2 class="text-[16px] font-semibold text-[var(--text)]">
              选择一个工作流开始配置
            </h2>
            <p class="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
              从左侧列表挑选工作流，或直接将 ComfyUI API 格式的 JSON 文件拖入页面。
            </p>
            <Button
              variant="primary"
              size="md"
              class="mt-1"
              onClick={() => store.openImportModal("upload")}
            >
              <Upload class="w-4 h-4" />
              <span>导入工作流</span>
            </Button>
          </div>
        </div>
      </section>
    );
  }

  const { detail, draft } = state;
  const nodes = detail.nodes ?? [];
  const isBusy = state.busyAction !== null;
  const showBrowser = state.activeTab === "form" && state.nodeBrowserOpen;

  return (
    <section class="flex flex-1 min-w-0 flex-col bg-[var(--bg)] overflow-hidden">
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-3">
        <div class="flex min-w-0 flex-1 items-center gap-2.5">
          <h2
            class="min-w-0 truncate text-[16px] font-semibold text-[var(--text)]"
            title={detail.stem}
          >
            {detail.stem}
          </h2>
          {isDirty && <Badge tone="primary">未保存</Badge>}
          {!detail.has_workflow && <Badge tone="danger">缺工作流文件</Badge>}
          {!detail.has_contract && <Badge tone="warn">未建契约</Badge>}
        </div>

        <div class="flex flex-wrap items-center gap-2.5">
          <Switch
            checked={draft.model_visible}
            onChange={(v) => store.updateBasics({ model_visible: v })}
            label="模型可见"
          />

          <div class="h-5 w-px bg-[var(--border)] hidden sm:block" />

          <Button
            size="sm"
            loading={state.busyAction === "remote"}
            disabled={isBusy}
            onClick={() => void store.checkRemoteCurrent()}
            title="从 ComfyUI 核对当前工作流节点定义"
          >
            {state.busyAction !== "remote" && <RefreshCw class="w-4 h-4" />}
            <span>
              {state.remoteState.kind === "available" ? "已核对远端" : "核对远端"}
            </span>
          </Button>

          <Button
            size="sm"
            variant="primary"
            loading={state.busyAction === "save"}
            disabled={isBusy || !detail.has_workflow}
            onClick={() => void store.saveContract()}
            title="保存并热刷新契约 (Ctrl+S)"
          >
            {state.busyAction !== "save" && <Save class="w-4 h-4" />}
            <span>保存契约</span>
          </Button>

          <div class="relative" ref={menuRef}>
            <Button
              size="sm"
              aria-label="更多操作"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
              class="w-8.5 px-0"
            >
              <MoreHorizontal class="w-4 h-4" />
            </Button>
            {menuOpen && (
              <div class="animate-fade-in absolute right-0 top-full z-30 mt-1.5 w-48 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] py-1.5 shadow-[var(--shadow-md)]">
                <button
                  type="button"
                  disabled={!isDirty || isBusy}
                  onClick={() => {
                    setMenuOpen(false);
                    store.revertDraft();
                  }}
                  class="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13.5px] text-[var(--text)] hover:bg-[var(--surface-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <RotateCcw class="w-4 h-4 text-[var(--muted)]" />
                  <span>还原更改</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyJson()}
                  class="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13.5px] text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <Copy class="w-4 h-4 text-[var(--muted)]" />
                  <span>复制契约 JSON</span>
                </button>
                <button
                  type="button"
                  onClick={handleExportJson}
                  class="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13.5px] text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <Download class="w-4 h-4 text-[var(--muted)]" />
                  <span>导出契约文件</span>
                </button>
                <div class="my-1 border-t border-[var(--border)]" />
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    setMenuOpen(false);
                    store.setDeleteConfirmOpen(!state.deleteConfirmOpen);
                  }}
                  class="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[13.5px] text-[var(--danger)] hover:bg-[var(--danger-soft)] disabled:opacity-40 cursor-pointer"
                >
                  <Trash2 class="w-4 h-4" />
                  <span>删除</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {state.remoteState.kind === "unreachable" && (
        <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5">
          <Banner
            tone="warn"
            actions={
              <Button
                size="xs"
                loading={state.busyAction === "remote" || state.checkingAllRemote}
                onClick={() => void store.checkRemoteCurrent()}
              >
                重新核对
              </Button>
            }
          >
            <span class="font-medium">ComfyUI 远端暂不可达，当前展示本地校验结果。</span>
            <span class="ml-2 text-[12.5px] text-[var(--text-secondary)] break-all">
              {state.remoteState.error}
            </span>
          </Banner>
        </div>
      )}

      {state.deleteConfirmOpen && (
        <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 animate-fade-in">
          <Banner
            tone="danger"
            actions={
              <>
                {detail.has_contract && (
                  <Button
                    size="xs"
                    variant="dangerGhost"
                    loading={state.busyAction === "delete"}
                    onClick={() => void store.deleteSelected("contract")}
                  >
                    仅删除工具契约
                  </Button>
                )}
                {detail.has_workflow && (
                  <Button
                    size="xs"
                    variant="danger"
                    loading={state.busyAction === "delete"}
                    onClick={() => void store.deleteSelected("all")}
                  >
                    删除工作流与契约
                  </Button>
                )}
                <Button
                  size="xs"
                  disabled={state.busyAction === "delete"}
                  onClick={() => store.setDeleteConfirmOpen(false)}
                >
                  取消
                </Button>
              </>
            }
          >
            {detail.has_contract
              ? "仅删工具契约会保留原工作流文件以便重配；删除工作流与契约不可撤销。"
              : "确认删除该工作流文件？此操作不可撤销。"}
          </Banner>
        </div>
      )}

      {issues.length > 0 && (
        <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5">
          <div class="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-[13.5px] font-medium text-[var(--danger)]">
                <AlertTriangle class="w-4 h-4 shrink-0" />
                <span>发现 {issues.length} 个校验问题</span>
              </div>
              <button
                type="button"
                onClick={() => store.toggleValidationExpanded()}
                class="text-[13px] font-medium text-[var(--danger)] hover:underline cursor-pointer"
              >
                {state.validationExpanded ? "收起" : "查看详情"}
              </button>
            </div>
            {state.validationExpanded && (
              <ul class="mt-2.5 max-h-32 space-y-1.5 overflow-y-auto pr-1">
                {issues.map((issue, idx) => (
                  <li key={`${issue.source}-${idx}-${issue.message}`}>
                    {issue.target ? (
                      <button
                        type="button"
                        onClick={() => handleFocusIssue(issue)}
                        class="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-[var(--text)] hover:bg-[var(--danger-soft)] cursor-pointer"
                      >
                        <Badge tone={issue.source === "本地" ? "danger" : "warn"}>
                          {issue.source}
                        </Badge>
                        <span class="min-w-0 flex-1 break-words">{issue.message}</span>
                      </button>
                    ) : (
                      <div class="flex items-start gap-2 px-2 py-1.5 text-[13px] text-[var(--text)]">
                        <Badge tone={issue.source === "本地" ? "danger" : "warn"}>
                          {issue.source}
                        </Badge>
                        <span class="min-w-0 flex-1 break-words">{issue.message}</span>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <div class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-5">
        <div class="flex items-center gap-2" role="tablist" aria-label="工作区视图">
          {TABS.map(([id, label]) => {
            const active = state.activeTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => store.switchTab(id)}
                class={`relative px-3 py-3 text-[14px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "text-[var(--primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text)]"
                }`}
              >
                <span>{label}</span>
                {id === "json" && state.rawJson.dirty && (
                  <span class="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-[var(--warning)] align-middle" />
                )}
                {active && (
                  <span class="absolute right-2 bottom-0 left-2 h-0.5 rounded-full bg-[var(--primary)]" />
                )}
              </button>
            );
          })}
        </div>

        {state.activeTab === "form" && (
          <Button
            size="sm"
            variant={state.nodeBrowserOpen ? "primary" : "default"}
            onClick={() => store.toggleNodeBrowser()}
            class="my-1.5"
          >
            <Network class="w-4 h-4" />
            <span>节点浏览器</span>
            <span class="opacity-75 tabular-nums">{nodes.length}</span>
          </Button>
        )}
      </div>

      <div class="flex flex-1 min-h-0 min-w-0 overflow-hidden">
        <div ref={mainScrollRef} class="flex-1 min-w-0 overflow-y-auto p-5">
          <div class="mx-auto max-w-4xl h-full">
            {state.activeTab === "form" && (
              <ContractEditor
                store={store}
                state={state}
                draft={draft}
                nodes={nodes}
                issues={issues}
              />
            )}
            {state.activeTab === "inspect" && (
              <ModelInspectView
                store={store}
                state={state}
                draft={draft}
                nodes={nodes}
                isDirty={isDirty}
              />
            )}
            {state.activeTab === "json" && (
              <JsonSourceView store={store} state={state} />
            )}
          </div>
        </div>

        {showBrowser && (
          <NodeBrowser
            store={store}
            state={state}
            nodes={nodes}
            draft={draft}
            onJumpToInput={handleJumpToInput}
            onJumpToOutput={handleJumpToOutput}
          />
        )}
      </div>
    </section>
  );
}
