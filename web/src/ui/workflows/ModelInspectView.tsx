import { ChevronDown, ChevronRight, Copy } from "lucide-preact";
import type { WorkflowNode } from "../../domain/bridge.ts";
import {
  buildInspectPreview,
  formatPreviewValue,
  type ContractDraft,
} from "../../domain/contract.ts";
import type { WorkflowStoreState, WorkflowsStore } from "../../domain/workflows.ts";
import { Badge, Button } from "../shared/components.tsx";
import { copyToClipboard } from "../shared/hooks.ts";

export function ModelInspectView({
  store,
  state,
  draft,
  nodes,
  isDirty,
}: {
  store: WorkflowsStore;
  state: WorkflowStoreState;
  draft: ContractDraft;
  nodes: readonly WorkflowNode[];
  isDirty: boolean;
}) {
  const localPreview = buildInspectPreview(draft, nodes);
  const syncedWithServer = Boolean(state.inspectPreview && !isDirty);
  const effectiveSchema = syncedWithServer ? state.inspectPreview! : localPreview.schema;

  async function handleCopySchema() {
    const ok = await copyToClipboard(JSON.stringify(effectiveSchema, null, 2));
    store.showToast(ok ? "已复制模型公开 Schema" : "复制失败，请手动选中复制", ok ? "ok" : "err");
  }

  return (
    <div class="space-y-5">
      <section class="rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
        <div class="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border)] px-5 py-3.5">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-[14.5px] font-semibold text-[var(--text)]">模型工具签名</h3>
            {!syncedWithServer && <Badge tone="muted">本地预览</Badge>}
          </div>
          <Button size="sm" onClick={() => void handleCopySchema()}>
            <Copy class="w-4 h-4" />
            <span>复制 Schema</span>
          </Button>
        </div>

        <div class="space-y-5 p-5">
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-2.5">
              <code class="font-mono-code text-[15px] font-semibold text-[var(--text)] break-all">
                {draft.name.trim() || "未命名工具"}
              </code>
              <Badge tone={draft.model_visible ? "success" : "muted"}>
                {draft.model_visible ? "模型可见" : "仅命令可用"}
              </Badge>
            </div>
            <p class="text-[14px] text-[var(--text-secondary)]">
              {draft.description.trim() || "尚未填写工具描述"}
            </p>
          </div>

          <div class="space-y-2.5">
            <div class="flex items-center gap-2">
              <h4 class="text-[13.5px] font-semibold text-[var(--text-secondary)]">
                可见参数
              </h4>
              <span class="text-[13px] text-[var(--muted)] tabular-nums">
                {localPreview.visibleRows.length}
              </span>
            </div>
            {localPreview.visibleRows.length === 0 ? (
              <div class="rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface-subtle)] px-4 py-6 text-center text-[13.5px] text-[var(--muted)]">
                没有对模型可见的输入参数
              </div>
            ) : (
              <div class="overflow-x-auto rounded-lg border border-[var(--border)]">
                <table class="w-full min-w-[600px] border-collapse text-left text-[13.5px]">
                  <thead>
                    <tr class="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-[12.5px] font-medium text-[var(--muted)]">
                      <th class="px-3.5 py-2.5">参数名</th>
                      <th class="px-3.5 py-2.5">类型</th>
                      <th class="px-3.5 py-2.5 whitespace-nowrap">必填</th>
                      <th class="px-3.5 py-2.5">默认值</th>
                      <th class="px-3.5 py-2.5">约束</th>
                      <th class="px-3.5 py-2.5">描述</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-[var(--border)]">
                    {localPreview.visibleRows.map((row) => (
                      <tr key={row.key} class="hover:bg-[var(--surface-subtle)]/70">
                        <td class="px-3.5 py-2.5 font-mono-code font-medium text-[var(--text)] whitespace-nowrap">
                          {row.key}
                        </td>
                        <td class="px-3.5 py-2.5 whitespace-nowrap">
                          <Badge tone="primary" class="font-mono-code">
                            {row.type}
                          </Badge>
                        </td>
                        <td class="px-3.5 py-2.5 whitespace-nowrap">
                          {row.required ? (
                            <Badge tone="danger">必填</Badge>
                          ) : (
                            <span class="text-[var(--muted)]">—</span>
                          )}
                        </td>
                        <td class="max-w-[200px] px-3.5 py-2.5 font-mono-code text-[12.5px] text-[var(--text-secondary)] break-all">
                          {row.hasDefault ? formatPreviewValue(row.defaultValue) : "—"}
                        </td>
                        <td class="px-3.5 py-2.5 text-[12.5px] text-[var(--text-secondary)] whitespace-nowrap">
                          {row.constraints || "—"}
                        </td>
                        <td class="min-w-[180px] px-3.5 py-2.5 text-[var(--text)]">
                          {row.description || "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div class="space-y-2.5">
            <h4 class="text-[13.5px] font-semibold text-[var(--text-secondary)]">
              交付产物
            </h4>
            <div class="flex flex-wrap gap-2">
              {draft.outputs.length === 0 ? (
                <span class="text-[13.5px] text-[var(--muted)]">未配置输出映射</span>
              ) : (
                draft.outputs.map((out) => (
                  <span
                    key={out.uid}
                    class="inline-flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 font-mono-code text-[13px] text-[var(--text)]"
                  >
                    <span class="font-medium">{out.key || "未命名"}</span>
                    <span class="text-[12px] text-[var(--muted)]">{out.type}</span>
                  </span>
                ))
              )}
            </div>
          </div>
        </div>
      </section>

      <section class="rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
        <button
          type="button"
          onClick={() => store.toggleRawSchemaExpanded()}
          class="flex w-full items-center justify-between px-5 py-3.5 text-left cursor-pointer"
        >
          <span class="flex items-center gap-2 text-[14px] font-semibold text-[var(--text)]">
            {state.rawSchemaExpanded ? (
              <ChevronDown class="w-4 h-4 text-[var(--muted)]" />
            ) : (
              <ChevronRight class="w-4 h-4 text-[var(--muted)]" />
            )}
            <span>模型公开 JSON Schema</span>
          </span>
          <span class="text-[13px] font-medium text-[var(--primary)]">
            {state.rawSchemaExpanded ? "收起" : "展开查看"}
          </span>
        </button>
        {state.rawSchemaExpanded && (
          <div class="border-t border-[var(--border)] p-5">
            <pre class="max-h-[420px] overflow-auto rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-4 font-mono-code text-[12.5px] leading-relaxed text-[var(--text)]">
              {JSON.stringify(effectiveSchema, null, 2)}
            </pre>
          </div>
        )}
      </section>
    </div>
  );
}
