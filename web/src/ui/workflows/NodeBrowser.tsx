import { ArrowUpRight, Plus, X } from "lucide-preact";
import type { NodeField, WorkflowNode } from "../../domain/bridge.ts";
import {
  OUTPUT_NODE_DEFAULTS,
  formatPreviewValue,
  type ContractDraft,
} from "../../domain/contract.ts";
import type {
  BrowserFilter,
  WorkflowStoreState,
  WorkflowsStore,
} from "../../domain/workflows.ts";
import { Badge, SearchInput, Switch } from "../shared/components.tsx";
import { useMediaQuery } from "../shared/hooks.ts";

const BROWSER_FILTERS: ReadonlyArray<[BrowserFilter, string]> = [
  ["adjustable", "可调输入"],
  ["output", "输出节点"],
  ["all", "全部节点"],
];

function isOutputNode(node: WorkflowNode): boolean {
  return Boolean(node.remote?.output_node || OUTPUT_NODE_DEFAULTS[node.class_type]);
}

function fieldMatchesQuery(node: WorkflowNode, field: NodeField, query: string): boolean {
  if (!query) return true;
  if (
    String(node.id).toLowerCase().includes(query) ||
    node.title.toLowerCase().includes(query) ||
    node.class_type.toLowerCase().includes(query)
  ) {
    return true;
  }
  return field.name.toLowerCase().includes(query);
}

export function NodeBrowser({
  store,
  state,
  nodes,
  draft,
  onJumpToInput,
  onJumpToOutput,
}: {
  store: WorkflowsStore;
  state: WorkflowStoreState;
  nodes: readonly WorkflowNode[];
  draft: ContractDraft;
  onJumpToInput: (uid: string) => void;
  onJumpToOutput: (uid: string) => void;
}) {
  const isDocked = useMediaQuery("(min-width: 1120px)");
  const query = state.browserSearch.trim().toLowerCase();

  const mappedInputs = new Map<string, { uid: string; key: string }>();
  for (const row of draft.inputs) {
    if (row.node && row.field) {
      mappedInputs.set(`${row.node}::${row.field}`, { uid: row.uid, key: row.key || "未命名" });
    }
  }
  const mappedOutputs = new Map<string, { uid: string; key: string }>();
  for (const row of draft.outputs) {
    if (row.node) {
      mappedOutputs.set(row.node, { uid: row.uid, key: row.key || "未命名" });
    }
  }

  const visibleNodes = nodes.filter((node) => {
    const out = isOutputNode(node);
    const hasAdjustable = node.fields.some((f) => !f.is_link);
    if (state.browserFilter === "output" && !out) return false;
    if (state.browserFilter === "adjustable" && !hasAdjustable) return false;
    if (!query) return true;
    if (
      String(node.id).toLowerCase().includes(query) ||
      node.title.toLowerCase().includes(query) ||
      node.class_type.toLowerCase().includes(query)
    ) {
      return true;
    }
    return node.fields.some((f) => f.name.toLowerCase().includes(query));
  });

  const panel = (
    <aside class="flex h-full w-[360px] max-w-[90vw] shrink-0 flex-col border-l border-[var(--border)] bg-[var(--surface)] min-w-0">
      <div class="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-4 py-3">
        <div class="min-w-0">
          <h3 class="text-[14.5px] font-semibold text-[var(--text)]">节点浏览器</h3>
          <p class="text-[12.5px] text-[var(--muted)]">点击字段一键添加到契约参数</p>
        </div>
        <button
          type="button"
          aria-label="关闭节点浏览器"
          onClick={() => store.toggleNodeBrowser(false)}
          class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
        >
          <X class="w-4 h-4" />
        </button>
      </div>

      <div class="flex shrink-0 flex-col gap-2.5 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-4 py-3">
        <SearchInput
          value={state.browserSearch}
          onInput={(v) => store.setBrowserSearch(v)}
          placeholder="搜索节点或字段..."
        />
        <div class="flex flex-wrap gap-1.5">
          {BROWSER_FILTERS.map(([key, label]) => {
            const active = state.browserFilter === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => store.setBrowserFilter(key)}
                class={`rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--primary-soft)] text-[var(--primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
        <Switch
          checked={state.showLinkedFields}
          onChange={(v) => store.setShowLinkedFields(v)}
          label="显示连线字段"
        />
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3">
        {visibleNodes.length === 0 ? (
          <div class="py-12 text-center text-[13.5px] text-[var(--muted)]">
            没有匹配的节点
          </div>
        ) : (
          visibleNodes.map((node) => {
            const out = isOutputNode(node);
            const mappedOut = mappedOutputs.get(String(node.id));
            const shownFields = node.fields.filter((f) => {
              if (!state.showLinkedFields && f.is_link) return false;
              return fieldMatchesQuery(node, f, query);
            });

            return (
              <div
                key={node.id}
                class="shrink-0 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)]"
              >
                <div class="flex flex-col gap-1.5 border-b border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
                  <div class="flex min-w-0 items-center justify-between gap-2">
                    <div class="flex min-w-0 flex-1 items-center gap-2">
                      <span class="shrink-0 font-mono-code text-[12.5px] font-semibold text-[var(--primary)]">
                        #{node.id}
                      </span>
                      <span
                        class="min-w-0 flex-1 truncate text-[13.5px] font-medium text-[var(--text)]"
                        title={node.title}
                      >
                        {node.title}
                      </span>
                    </div>
                    {out && <Badge tone="muted">输出</Badge>}
                  </div>

                  <div class="flex min-w-0 items-center justify-between gap-2">
                    <code
                      class="min-w-0 flex-1 truncate font-mono-code text-[12px] text-[var(--muted)]"
                      title={node.class_type}
                    >
                      {node.class_type}
                    </code>
                    {mappedOut ? (
                      <button
                        type="button"
                        onClick={() => onJumpToOutput(mappedOut.uid)}
                        class="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--primary-soft)] px-2 py-1 text-[12px] font-medium text-[var(--primary)] hover:opacity-85 cursor-pointer"
                      >
                        <span>{mappedOut.key}</span>
                        <ArrowUpRight class="w-3.5 h-3.5" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          const uid = store.addOutputFromNode(node);
                          if (uid) onJumpToOutput(uid);
                        }}
                        class="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] px-2 py-1 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text)] cursor-pointer"
                      >
                        <Plus class="w-3.5 h-3.5" />
                        <span>设为输出</span>
                      </button>
                    )}
                  </div>
                </div>

                {shownFields.length > 0 ? (
                  <div class="divide-y divide-[var(--border)]">
                    {shownFields.map((field) => {
                      const mapped = mappedInputs.get(`${node.id}::${field.name}`);
                      const preview = field.is_link
                        ? `连线 <- #${Array.isArray(field.link) ? String(field.link[0]) : "?"}`
                        : formatPreviewValue(field.value);

                      return (
                        <div
                          key={field.name}
                          class="flex min-w-0 items-center justify-between gap-2.5 px-3.5 py-2 hover:bg-[var(--surface-hover)]/60"
                        >
                          <div class="min-w-0 flex-1">
                            <div
                              class="truncate font-mono-code text-[13px] text-[var(--text)]"
                              title={field.name}
                            >
                              {field.name}
                            </div>
                            <div
                              class="truncate text-[12px] text-[var(--muted)]"
                              title={preview}
                            >
                              {preview}
                            </div>
                          </div>
                          {field.is_link ? (
                            <Badge tone="muted">连线</Badge>
                          ) : mapped ? (
                            <button
                              type="button"
                              onClick={() => onJumpToInput(mapped.uid)}
                              title={`定位到参数 ${mapped.key}`}
                              class="inline-flex max-w-[130px] shrink-0 items-center gap-1 rounded-md bg-[var(--primary-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--primary)] hover:opacity-85 cursor-pointer"
                            >
                              <span class="truncate">{mapped.key}</span>
                              <ArrowUpRight class="w-3.5 h-3.5 shrink-0" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                const uid = store.addInputFromNodeField(node, field);
                                if (uid) onJumpToInput(uid);
                              }}
                              class="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--text)] hover:border-[var(--primary)] hover:text-[var(--primary)] cursor-pointer transition-colors"
                            >
                              <Plus class="w-3.5 h-3.5" />
                              <span>添加</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div class="px-3.5 py-2.5 text-[12.5px] text-[var(--muted)]">
                    无可调常量字段
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );

  if (isDocked) {
    return <div class="flex h-full shrink-0">{panel}</div>;
  }

  return (
    <div
      class="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-[1px]"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) store.toggleNodeBrowser(false);
      }}
    >
      <div class="h-full shadow-[var(--shadow-md)]">{panel}</div>
    </div>
  );
}
