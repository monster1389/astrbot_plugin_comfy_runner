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

const STATUS_FILTERS: ReadonlyArray<[WorkflowStatusFilter, string, boolean]> = [
  ["all", "全部", true],
  ["model_visible", "模型可见", true],
  ["command_only", "仅命令", true],
  ["error", "有问题", false],
  ["unconfigured", "无契约", false],
];

function itemStatusMeta(item: WorkflowListItem): {
  dotClass: string;
  dotTitle: string;
  badge?: { text: string; tone: "danger" | "warn" };
} {
  if (!item.has_workflow) {
    return {
      dotClass: "bg-[var(--danger)]",
      dotTitle: "缺少工作流文件",
      badge: { text: "缺文件", tone: "danger" },
    };
  }
  if (!item.has_contract) {
    return {
      dotClass: "bg-[var(--warning)]",
      dotTitle: "未配置工具契约",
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
      dotTitle: "仅命令可用",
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
  const visibleFilters = STATUS_FILTERS.filter(
    ([key, , alwaysShow]) => alwaysShow || counts[key] > 0 || state.statusFilter === key,
  );

  return (
    <aside class="flex h-full w-[280px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] max-md:w-[236px]">
      <div class="flex flex-col gap-3 border-b border-[var(--border)] p-3.5">
        <div class="flex items-center gap-2">
          <SearchInput
            class="flex-1"
            value={state.filterText}
            onInput={(v) => store.setFilterText(v)}
            placeholder="搜索工作流..."
          />
          <button
            type="button"
            disabled={state.checkingAllRemote}
            onClick={() => void store.loadWorkflows({ remote: true, refresh: true })}
            title="全部远端核对"
            aria-label="全部远端核对"
            class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer transition-colors"
          >
            <RefreshCw
              class={`w-4 h-4 ${state.checkingAllRemote ? "animate-spin text-[var(--primary)]" : ""}`}
            />
          </button>
        </div>

        <div class="flex flex-wrap gap-1.5" role="tablist" aria-label="按状态筛选">
          {visibleFilters.map(([key, label]) => {
            const active = state.statusFilter === key;
            const count = counts[key];
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => store.setStatusFilter(key)}
                class={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--primary-soft)] text-[var(--primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                }`}
              >
                <span>{label}</span>
                <span class="opacity-70 tabular-nums">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div class="flex-1 overflow-y-auto p-2.5 space-y-1">
        {state.loadingList && state.items.length === 0 ? (
          <div class="py-12 text-center text-[13.5px] text-[var(--muted)]">
            正在读取工作流列表...
          </div>
        ) : matched.length === 0 ? (
          <div class="py-12 text-center text-[13.5px] text-[var(--muted)]">
            {state.items.length === 0 ? "暂无工作流，请先导入" : "没有匹配的工作流"}
          </div>
        ) : (
          matched.map((item) => {
            const active = item.stem === state.selectedStem;
            const itemDirty = active && isDirty;
            const status = itemStatusMeta(item);
            const errCount = Array.isArray(item.errors) ? item.errors.length : 0;
            const tooltip =
              item.tool_name && item.tool_name !== item.stem
                ? `${item.stem} · ${item.tool_name}`
                : item.stem;

            return (
              <button
                key={item.stem}
                type="button"
                title={tooltip}
                onClick={() => store.requestSelectWorkflow(item.stem)}
                class={`group flex h-10 w-full items-center justify-between gap-2 rounded-lg px-3 text-left transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--primary-soft)] text-[var(--text)]"
                    : "hover:bg-[var(--surface-hover)]"
                }`}
              >
                <div class="flex min-w-0 flex-1 items-center gap-2.5">
                  <span
                    class={`h-2 w-2 shrink-0 rounded-full ${status.dotClass}`}
                    title={status.dotTitle}
                  />
                  <span
                    class={`min-w-0 flex-1 truncate text-[14px] ${
                      active
                        ? "font-semibold text-[var(--primary)]"
                        : "font-medium text-[var(--text)]"
                    }`}
                  >
                    {item.stem}
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-1.5">
                  {itemDirty && <Badge tone="primary">未保存</Badge>}
                  {status.badge ? (
                    <Badge tone={status.badge.tone}>{status.badge.text}</Badge>
                  ) : errCount > 0 ? (
                    <Badge tone="danger">{errCount}</Badge>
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
