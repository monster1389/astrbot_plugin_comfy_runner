import { RefreshCw } from "lucide-preact";
import type { WorkflowListItem } from "../../domain/bridge.ts";
import {
  countWorkflowStatuses,
  filterWorkflowItems,
  type WorkflowStatusFilter,
  type WorkflowStoreState,
  type WorkflowsStore,
} from "../../domain/workflows.ts";
import { Badge, SearchInput } from "../shared/components.tsx";

const STATUS_FILTERS: ReadonlyArray<[WorkflowStatusFilter, string]> = [
  ["all", "全部"],
  ["model_visible", "模型可见"],
  ["command_only", "仅命令"],
  ["error", "有问题"],
  ["unconfigured", "无契约"],
];

function itemStatusMeta(item: WorkflowListItem): {
  dotClass: string;
  dotTitle: string;
  badge?: { text: string; tone: "danger" | "warn" | "success" | "muted" };
} {
  if (!item.has_workflow) {
    return {
      dotClass: "bg-[var(--danger)]",
      dotTitle: "缺少工作流 .json 文件",
      badge: { text: "缺文件", tone: "danger" },
    };
  }
  if (!item.has_contract) {
    return {
      dotClass: "bg-[var(--warning)]",
      dotTitle: "尚未配置工具契约",
      badge: { text: "无契约", tone: "warn" },
    };
  }
  if (!item.ok) {
    return {
      dotClass: "bg-[var(--danger)]",
      dotTitle: "工具契约存在校验异常",
      badge: { text: "异常", tone: "danger" },
    };
  }
  if (!item.model_visible) {
    return {
      dotClass: "bg-[var(--muted)]",
      dotTitle: "仅命令可用（模型不可见）",
    };
  }
  return {
    dotClass: "bg-[var(--success)]",
    dotTitle: "模型可见",
  };
}

export function WorkflowSidebar({
  store,
  state,
  isDirty,
}: {
  store: WorkflowsStore;
  state: WorkflowStoreState;
  isDirty: boolean;
}) {
  const counts = countWorkflowStatuses(state.items);
  const matched = filterWorkflowItems(state.items, state.filterText, state.statusFilter);

  return (
    <aside class="flex h-full w-[264px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] max-md:w-[220px]">
      <div class="flex flex-col gap-2.5 border-b border-[var(--border)] p-3">
        <div class="flex items-center gap-1.5">
          <SearchInput
            class="flex-1"
            value={state.filterText}
            onInput={(v) => store.setFilterText(v)}
            placeholder="搜索工作流、工具名或描述..."
          />
          <button
            type="button"
            disabled={state.checkingAllRemote}
            onClick={() => void store.loadWorkflows({ remote: true, refresh: true })}
            title="全部远端核对"
            aria-label="全部远端核对"
            class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer transition-colors"
          >
            <RefreshCw
              class={`w-3.5 h-3.5 ${state.checkingAllRemote ? "animate-spin text-[var(--primary)]" : ""}`}
            />
          </button>
        </div>

        <div class="flex flex-wrap gap-1" role="tablist" aria-label="按状态筛选">
          {STATUS_FILTERS.map(([key, label]) => {
            const active = state.statusFilter === key;
            const count = counts[key];
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => store.setStatusFilter(key)}
                class={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "border-[var(--primary)] bg-[var(--primary-soft)] text-[var(--primary)]"
                    : "border-[var(--border)] bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text)]"
                }`}
              >
                <span>{label}</span>
                <span class="opacity-75 tabular-nums">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div class="flex-1 overflow-y-auto p-2 space-y-1">
        {state.loadingList && state.items.length === 0 ? (
          <div class="py-10 text-center text-[12.5px] text-[var(--muted)]">
            正在读取工作流列表...
          </div>
        ) : matched.length === 0 ? (
          <div class="py-10 text-center text-[12.5px] text-[var(--muted)]">
            {state.items.length === 0 ? "暂无工作流，请先导入 .json" : "没有匹配的工作流"}
          </div>
        ) : (
          matched.map((item) => {
            const active = item.stem === state.selectedStem;
            const itemDirty = active && isDirty;
            const status = itemStatusMeta(item);
            const errCount = Array.isArray(item.errors) ? item.errors.length : 0;

            return (
              <button
                key={item.stem}
                type="button"
                onClick={() => store.requestSelectWorkflow(item.stem)}
                class={`group flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                  active
                    ? "border-[var(--primary)] bg-[var(--primary-soft)]"
                    : "border-transparent hover:bg-[var(--surface-hover)]"
                }`}
              >
                <div class="flex min-w-0 items-center justify-between gap-2">
                  <div class="flex min-w-0 flex-1 items-center gap-1.5" title={item.stem}>
                    <span
                      class={`h-2 w-2 shrink-0 rounded-full ${status.dotClass}`}
                      title={status.dotTitle}
                    />
                    <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text)]">
                      {item.stem}
                    </span>
                  </div>
                  <div class="flex shrink-0 items-center gap-1">
                    {itemDirty && (
                      <Badge tone="primary" title="有未保存更改">
                        未保存
                      </Badge>
                    )}
                    {status.badge && (
                      <Badge tone={status.badge.tone}>{status.badge.text}</Badge>
                    )}
                  </div>
                </div>

                <div class="flex min-w-0 items-center justify-between gap-2 text-[11.5px] text-[var(--muted)]">
                  <span
                    class="min-w-0 flex-1 truncate font-mono-code"
                    title={item.tool_name || "未配置工具契约"}
                  >
                    {item.tool_name || (item.has_contract ? "未命名工具" : "待配置契约")}
                  </span>
                  {errCount > 0 ? (
                    <span class="shrink-0 font-medium text-[var(--danger)] tabular-nums">
                      {errCount} 个问题
                    </span>
                  ) : item.has_contract ? (
                    <span class="shrink-0 tabular-nums">
                      {item.input_count}入 · {item.output_count}出
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
