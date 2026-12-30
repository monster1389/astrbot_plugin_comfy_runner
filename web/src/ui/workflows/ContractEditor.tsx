import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-preact";
import type { InputType, OutputType, WorkflowNode } from "../../domain/bridge.ts";
import {
  INPUT_TYPES,
  OUTPUT_FIELD_PRESETS,
  OUTPUT_NODE_DEFAULTS,
  OUTPUT_TYPES,
  findNode,
  findOriginalFieldValue,
  formatPreviewValue,
  hasInputConstraints,
  summarizeConstraints,
  supportsDefaultValue,
  supportsEnum,
  supportsNumberBounds,
  supportsTextLength,
  type ContractDraft,
  type ValidationIssue,
} from "../../domain/contract.ts";
import type { WorkflowStoreState, WorkflowsStore } from "../../domain/workflows.ts";
import { Badge, Button, Switch } from "../shared/components.tsx";

function rowHasIssue(
  issues: readonly ValidationIssue[],
  section: "input" | "output" | "lora",
  key: string,
  index: number,
): boolean {
  const trimmed = key.trim();
  return issues.some((issue) => {
    const t = issue.target;
    if (!t || t.section !== section) return false;
    if (t.index !== undefined && t.index === index) return true;
    if (t.key !== undefined && trimmed && t.key === trimmed) return true;
    return false;
  });
}

function SectionCard({
  title,
  count,
  actions,
  children,
}: {
  title: string;
  count?: number;
  actions?: preact.ComponentChildren;
  children: preact.ComponentChildren;
}) {
  return (
    <section class="rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5">
        <div class="flex items-center gap-2">
          <h3 class="text-[13.5px] font-semibold text-[var(--text)]">{title}</h3>
          {count !== undefined && <Badge tone="muted">{count}</Badge>}
        </div>
        {actions && <div class="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      <div class="p-4">{children}</div>
    </section>
  );
}

export function ContractEditor({
  store,
  state,
  draft,
  nodes,
  issues,
}: {
  store: WorkflowsStore;
  state: WorkflowStoreState;
  draft: ContractDraft;
  nodes: readonly WorkflowNode[];
  issues: readonly ValidationIssue[];
}) {
  const loraNodes = nodes.filter((n) => n.lora_supported);
  const sortedOutputNodes = [...nodes].sort((a, b) => {
    const aOut = a.remote?.output_node || OUTPUT_NODE_DEFAULTS[a.class_type] ? 0 : 1;
    const bOut = b.remote?.output_node || OUTPUT_NODE_DEFAULTS[b.class_type] ? 0 : 1;
    return aOut - bOut;
  });

  return (
    <div class="space-y-4">
      <SectionCard title="基础信息">
        <div class="space-y-3">
          <div>
            <label
              for="wf-tool-name"
              class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              工具名称
            </label>
            <input
              id="wf-tool-name"
              type="text"
              value={draft.name}
              placeholder="例如：comfy_moss_t2i"
              onInput={(ev) =>
                store.updateBasics({ name: (ev.currentTarget as HTMLInputElement).value })
              }
              class="field-control font-mono-code"
            />
          </div>
          <div>
            <label
              for="wf-tool-desc"
              class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              工具描述（供模型判断是否调用此工作流工具）
            </label>
            <textarea
              id="wf-tool-desc"
              rows={2}
              value={draft.description}
              placeholder="简洁说明这个工作流的用途与风格特点..."
              onInput={(ev) =>
                store.updateBasics({
                  description: (ev.currentTarget as HTMLTextAreaElement).value,
                })
              }
              class="field-control resize-y min-h-[64px]"
            />
          </div>
        </div>
      </SectionCard>

      <SectionCard
        title="参数映射"
        count={draft.inputs.length}
        actions={
          <>
            {draft.inputs.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => store.setAllInputsExpanded(true)}
                  class="text-[12px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                >
                  全部展开
                </button>
                <button
                  type="button"
                  onClick={() => store.setAllInputsExpanded(false)}
                  class="text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] hover:underline cursor-pointer"
                >
                  全部收起
                </button>
              </>
            )}
            <Button size="sm" onClick={() => store.addInputRow()}>
              <Plus class="w-3.5 h-3.5" />
              <span>手动添加</span>
            </Button>
          </>
        }
      >
        {draft.inputs.length === 0 ? (
          <div class="rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--surface-subtle)] px-4 py-6 text-center text-[12.5px] text-[var(--muted)]">
            尚未配置任何输入参数。点击右上角「节点浏览器」挑选字段，或点「手动添加」。
          </div>
        ) : (
          <div class="space-y-2">
            {draft.inputs.map((row, index) => {
              const expanded = state.expandedInputUids.has(row.uid);
              const constraintsOpen = state.expandedConstraintUids.has(row.uid);
              const hasErr = rowHasIssue(issues, "input", row.key, index);
              const targetNode = findNode(nodes, row.node);
              const remoteField = targetNode?.remote?.fields?.[row.field];
              const orig = findOriginalFieldValue(nodes, row.node, row.field);
              const summaryPreview = supportsDefaultValue(row.type)
                ? row.hasDefault
                  ? row.defaultText
                  : orig.exists
                    ? formatPreviewValue(orig.value)
                    : ""
                : "";
              const constraintText = summarizeConstraints(row);
              const canHaveConstraints =
                supportsEnum(row.type) ||
                supportsTextLength(row.type) ||
                supportsNumberBounds(row.type);

              return (
                <div
                  key={row.uid}
                  data-input-uid={row.uid}
                  class={`rounded-lg border transition-colors ${
                    hasErr
                      ? "border-[var(--danger-border)] bg-[var(--danger-soft)]/20"
                      : "border-[var(--border)] bg-[var(--surface-subtle)]"
                  }`}
                >
                  <div class="flex min-w-0 items-center gap-2 px-3 py-2">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => store.toggleInputExpanded(row.uid)}
                      class="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      {expanded ? (
                        <ChevronDown class="w-4 h-4 shrink-0 text-[var(--muted)]" />
                      ) : (
                        <ChevronRight class="w-4 h-4 shrink-0 text-[var(--muted)]" />
                      )}
                      <span
                        class="max-w-[160px] shrink-0 truncate font-mono-code text-[13px] font-semibold text-[var(--text)]"
                        title={row.key || "未命名参数"}
                      >
                        {row.key || "未命名参数"}
                      </span>
                      <Badge tone="primary">{row.type}</Badge>
                      {row.node && row.field && (
                        <span
                          class="hidden sm:inline max-w-[140px] shrink-0 truncate font-mono-code text-[11.5px] text-[var(--muted)]"
                          title={`${row.node}.${row.field}`}
                        >
                          {row.node}.{row.field}
                        </span>
                      )}
                      {summaryPreview && (
                        <span
                          class="hidden md:inline min-w-0 flex-1 truncate rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 font-mono-code text-[11.5px] text-[var(--text-secondary)]"
                          title={summaryPreview}
                        >
                          {summaryPreview}
                        </span>
                      )}
                      <span class="ml-auto flex shrink-0 items-center gap-1">
                        {!row.visible && <Badge tone="warn">隐藏</Badge>}
                        {row.visible && row.required && <Badge tone="danger">必填</Badge>}
                        {row.hasDefault && <Badge tone="accent">已覆盖</Badge>}
                        {hasErr && <Badge tone="danger">待完善</Badge>}
                      </span>
                    </button>

                    <div class="flex shrink-0 items-center gap-0.5 border-l border-[var(--border)] pl-1.5">
                      <button
                        type="button"
                        disabled={index === 0}
                        title="上移"
                        aria-label="上移参数"
                        onClick={() => store.moveInputRow(row.uid, -1)}
                        class="inline-flex h-6.5 w-6.5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] disabled:opacity-30 cursor-pointer"
                      >
                        <ChevronUp class="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={index === draft.inputs.length - 1}
                        title="下移"
                        aria-label="下移参数"
                        onClick={() => store.moveInputRow(row.uid, 1)}
                        class="inline-flex h-6.5 w-6.5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] disabled:opacity-30 cursor-pointer"
                      >
                        <ChevronDown class="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        title="删除参数"
                        aria-label="删除参数"
                        onClick={() => store.removeInputRow(row.uid)}
                        class="inline-flex h-6.5 w-6.5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                      >
                        <Trash2 class="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <div class="space-y-3 border-t border-[var(--border)] bg-[var(--surface)] p-3.5 rounded-b-lg">
                      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                            参数名
                          </label>
                          <input
                            type="text"
                            value={row.key}
                            placeholder="例如：prompt"
                            onInput={(ev) =>
                              store.updateInputRow(row.uid, {
                                key: (ev.currentTarget as HTMLInputElement).value,
                              })
                            }
                            class="field-control font-mono-code"
                          />
                        </div>
                        <div>
                          <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                            类型
                          </label>
                          <select
                            value={row.type}
                            onChange={(ev) =>
                              store.updateInputRow(row.uid, {
                                type: (ev.currentTarget as HTMLSelectElement).value as InputType,
                              })
                            }
                            class="field-control"
                          >
                            {INPUT_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                            映射节点
                          </label>
                          <select
                            value={row.node}
                            onChange={(ev) =>
                              store.updateInputRow(row.uid, {
                                node: (ev.currentTarget as HTMLSelectElement).value,
                              })
                            }
                            class="field-control"
                          >
                            <option value="">未选择节点</option>
                            {row.node && !targetNode && (
                              <option value={row.node}>#{row.node}（工作流中不存在）</option>
                            )}
                            {nodes.map((node) => (
                              <option key={node.id} value={String(node.id)}>
                                {node.id} · {node.title} ({node.class_type})
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                            映射字段
                          </label>
                          <select
                            value={row.field}
                            onChange={(ev) =>
                              store.updateInputRow(row.uid, {
                                field: (ev.currentTarget as HTMLSelectElement).value,
                              })
                            }
                            class="field-control"
                          >
                            <option value="">未选择字段</option>
                            {row.field &&
                              (!targetNode ||
                                !targetNode.fields.some((f) => f.name === row.field)) && (
                                <option value={row.field}>{row.field}（节点中不存在）</option>
                              )}
                            {(targetNode?.fields ?? [])
                              .filter((f) => !f.is_link || f.name === row.field)
                              .map((f) => {
                                const labelVal = f.is_link
                                  ? "[连线不可写]"
                                  : formatPreviewValue(f.value);
                                return (
                                  <option key={f.name} value={f.name}>
                                    {f.name} ({labelVal})
                                  </option>
                                );
                              })}
                          </select>
                        </div>
                      </div>

                      <div>
                        <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                          参数描述
                        </label>
                        <input
                          type="text"
                          value={row.description}
                          placeholder="给模型看的清晰参数说明..."
                          onInput={(ev) =>
                            store.updateInputRow(row.uid, {
                              description: (ev.currentTarget as HTMLInputElement).value,
                            })
                          }
                          class="field-control"
                        />
                      </div>

                      <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2">
                        <div class="flex flex-wrap items-center gap-4">
                          <Switch
                            checked={row.visible}
                            onChange={(v) => store.updateInputRow(row.uid, { visible: v })}
                            label="对模型可见"
                          />
                          <Switch
                            checked={row.required}
                            disabled={!row.visible}
                            onChange={(v) => store.updateInputRow(row.uid, { required: v })}
                            label="必填参数"
                          />
                        </div>
                        {remoteField && (
                          <Button
                            size="xs"
                            variant="default"
                            onClick={() => store.applyRemoteField(row.uid)}
                          >
                            <Sparkles class="w-3 h-3 text-[var(--primary)]" />
                            <span>同步远端约束</span>
                          </Button>
                        )}
                      </div>

                      {supportsDefaultValue(row.type) && (
                        <div>
                          <div class="mb-1 flex items-center justify-between gap-2">
                            <label class="text-[12px] font-medium text-[var(--text-secondary)]">
                              {row.visible ? "默认值（不改则沿用工作流原值）" : "固定注入值（支持 %date:yyyy-MM-dd% 模板）"}
                            </label>
                            {row.hasDefault && (
                              <button
                                type="button"
                                onClick={() => store.resetInputDefault(row.uid)}
                                class="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                              >
                                <RotateCcw class="w-3 h-3" />
                                <span>恢复原值</span>
                              </button>
                            )}
                          </div>
                          {row.type === "boolean" ? (
                            <select
                              value={row.defaultText}
                              onChange={(ev) =>
                                store.updateInputRow(row.uid, {
                                  defaultText: (ev.currentTarget as HTMLSelectElement).value,
                                })
                              }
                              class="field-control"
                            >
                              {!orig.exists && <option value="">未指定</option>}
                              <option value="true">true</option>
                              <option value="false">false</option>
                            </select>
                          ) : row.type === "string" && row.defaultText.length > 60 ? (
                            <textarea
                              rows={3}
                              value={row.defaultText}
                              onInput={(ev) =>
                                store.updateInputRow(row.uid, {
                                  defaultText: (ev.currentTarget as HTMLTextAreaElement).value,
                                })
                              }
                              class="field-control font-mono-code resize-y"
                            />
                          ) : (
                            <input
                              type="text"
                              value={row.defaultText}
                              placeholder={orig.exists ? `工作流原值: ${String(orig.value)}` : "留空则不覆盖"}
                              onInput={(ev) =>
                                store.updateInputRow(row.uid, {
                                  defaultText: (ev.currentTarget as HTMLInputElement).value,
                                })
                              }
                              class="field-control font-mono-code"
                            />
                          )}
                        </div>
                      )}

                      {canHaveConstraints && (
                        <div class="rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)]">
                          <button
                            type="button"
                            aria-expanded={constraintsOpen}
                            onClick={() => store.toggleConstraintExpanded(row.uid)}
                            class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                          >
                            <span class="flex items-center gap-1.5">
                              {constraintsOpen ? (
                                <ChevronDown class="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight class="w-3.5 h-3.5" />
                              )}
                              <span>高级约束</span>
                              {hasInputConstraints(row) && (
                                <Badge tone="primary">{constraintText}</Badge>
                              )}
                            </span>
                            <span class="text-[11px] text-[var(--muted)]">
                              {constraintsOpen ? "收起" : "配置枚举 / 范围"}
                            </span>
                          </button>

                          {constraintsOpen && (
                            <div class="space-y-3 border-t border-[var(--border)] p-3">
                              {supportsEnum(row.type) && (
                                <div>
                                  <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                                    枚举可选值（每行一项，支持项内含逗号）
                                  </label>
                                  <textarea
                                    rows={3}
                                    value={row.enumText}
                                    placeholder={"每行写一个可选值\n例如：16:9 (Widescreen)"}
                                    onInput={(ev) =>
                                      store.updateInputRow(row.uid, {
                                        enumText: (ev.currentTarget as HTMLTextAreaElement).value,
                                      })
                                    }
                                    class="field-control font-mono-code resize-y"
                                  />
                                </div>
                              )}
                              {supportsTextLength(row.type) && (
                                <div class="grid grid-cols-2 gap-3">
                                  <div>
                                    <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                                      最小长度 (minLength)
                                    </label>
                                    <input
                                      type="text"
                                      inputMode="numeric"
                                      value={row.minLength}
                                      placeholder="留空不限"
                                      onInput={(ev) =>
                                        store.updateInputRow(row.uid, {
                                          minLength: (ev.currentTarget as HTMLInputElement).value,
                                        })
                                      }
                                      class="field-control font-mono-code"
                                    />
                                  </div>
                                  <div>
                                    <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                                      最大长度 (maxLength)
                                    </label>
                                    <input
                                      type="text"
                                      inputMode="numeric"
                                      value={row.maxLength}
                                      placeholder="留空不限"
                                      onInput={(ev) =>
                                        store.updateInputRow(row.uid, {
                                          maxLength: (ev.currentTarget as HTMLInputElement).value,
                                        })
                                      }
                                      class="field-control font-mono-code"
                                    />
                                  </div>
                                </div>
                              )}
                              {supportsNumberBounds(row.type) && (
                                <div class="grid grid-cols-2 gap-3">
                                  <div>
                                    <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                                      最小值 (minimum)
                                    </label>
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      value={row.minimum}
                                      placeholder="留空不限"
                                      onInput={(ev) =>
                                        store.updateInputRow(row.uid, {
                                          minimum: (ev.currentTarget as HTMLInputElement).value,
                                        })
                                      }
                                      class="field-control font-mono-code"
                                    />
                                  </div>
                                  <div>
                                    <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                                      最大值 (maximum)
                                    </label>
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      value={row.maximum}
                                      placeholder="留空不限"
                                      onInput={(ev) =>
                                        store.updateInputRow(row.uid, {
                                          maximum: (ev.currentTarget as HTMLInputElement).value,
                                        })
                                      }
                                      class="field-control font-mono-code"
                                    />
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="LoRA 映射"
        count={draft.loras.length}
        actions={
          <Button size="sm" onClick={() => store.addLoraRow()}>
            <Plus class="w-3.5 h-3.5" />
            <span>添加挂载点</span>
          </Button>
        }
      >
        {draft.loras.length === 0 ? (
          <div class="rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface-subtle)] px-4 py-4 text-center text-[12.5px] text-[var(--muted)]">
            可选配置：为工作流绑定一个或多个 LoRA 节点（支持 Power Lora Loader、LoraLoaderModelOnly、LoraLoader）。
          </div>
        ) : (
          <div class="space-y-3">
            {draft.loras.map((row, index) => {
              const hasErr = rowHasIssue(issues, "lora", row.key, index);
              return (
                <div
                  key={row.uid}
                  data-lora-uid={row.uid}
                  class={`rounded-lg border p-3.5 space-y-3 ${
                    hasErr
                      ? "border-[var(--danger-border)] bg-[var(--danger-soft)]/15"
                      : "border-[var(--border)] bg-[var(--surface-subtle)]"
                  }`}
                >
                  <div class="flex items-center justify-between">
                    <span class="text-[12.5px] font-semibold text-[var(--text)]">
                      LoRA 挂载点 #{index + 1}
                    </span>
                    <button
                      type="button"
                      aria-label="删除 LoRA 挂载点"
                      onClick={() => store.removeLoraRow(row.uid)}
                      class="inline-flex h-6.5 w-6.5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                    >
                      <Trash2 class="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        挂载点名称
                      </label>
                      <input
                        type="text"
                        value={row.key}
                        onInput={(ev) =>
                          store.updateLoraRow(row.uid, {
                            key: (ev.currentTarget as HTMLInputElement).value,
                          })
                        }
                        class="field-control font-mono-code"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        目标 LoRA 节点
                      </label>
                      <select
                        value={row.node}
                        onChange={(ev) =>
                          store.updateLoraRow(row.uid, {
                            node: (ev.currentTarget as HTMLSelectElement).value,
                          })
                        }
                        class="field-control"
                      >
                        <option value="">选择 LoRA 节点</option>
                        {row.node && !loraNodes.some((n) => String(n.id) === row.node) && (
                          <option value={row.node}>#{row.node}（不支持或不存在）</option>
                        )}
                        {loraNodes.map((n) => (
                          <option key={n.id} value={String(n.id)}>
                            {n.id} · {n.title} ({n.class_type})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      说明
                    </label>
                    <input
                      type="text"
                      value={row.description}
                      onInput={(ev) =>
                        store.updateLoraRow(row.uid, {
                          description: (ev.currentTarget as HTMLInputElement).value,
                        })
                      }
                      class="field-control"
                    />
                  </div>
                  <div>
                    <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      允许范围白名单（可选，每行一条前缀或文件名，留空不限）
                    </label>
                    <textarea
                      rows={2}
                      value={row.allowText}
                      placeholder={"例如：\nanima/\nflux/style_v1.safetensors"}
                      onInput={(ev) =>
                        store.updateLoraRow(row.uid, {
                          allowText: (ev.currentTarget as HTMLTextAreaElement).value,
                        })
                      }
                      class="field-control font-mono-code resize-y"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="输出映射"
        count={draft.outputs.length}
        actions={
          <Button size="sm" onClick={() => store.addOutputRow()}>
            <Plus class="w-3.5 h-3.5" />
            <span>手动添加</span>
          </Button>
        }
      >
        {draft.outputs.length === 0 ? (
          <div class="rounded-lg border border-dashed border-[var(--danger-border)] bg-[var(--danger-soft)]/15 px-4 py-5 text-center text-[12.5px] text-[var(--danger)]">
            至少需要配置 1 个输出映射。可在「节点浏览器」中点击输出节点，或点右上角「手动添加」。
          </div>
        ) : (
          <div class="space-y-3">
            {draft.outputs.map((row, index) => {
              const hasErr = rowHasIssue(issues, "output", row.key, index);
              return (
                <div
                  key={row.uid}
                  data-output-uid={row.uid}
                  class={`rounded-lg border p-3.5 space-y-3 ${
                    hasErr
                      ? "border-[var(--danger-border)] bg-[var(--danger-soft)]/15"
                      : "border-[var(--border)] bg-[var(--surface-subtle)]"
                  }`}
                >
                  <div class="flex items-center justify-between">
                    <span class="text-[12.5px] font-semibold text-[var(--text)]">
                      输出 #{index + 1}
                    </span>
                    <button
                      type="button"
                      aria-label="删除输出"
                      onClick={() => store.removeOutputRow(row.uid)}
                      class="inline-flex h-6.5 w-6.5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                    >
                      <Trash2 class="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        产物名
                      </label>
                      <input
                        type="text"
                        value={row.key}
                        onInput={(ev) =>
                          store.updateOutputRow(row.uid, {
                            key: (ev.currentTarget as HTMLInputElement).value,
                          })
                        }
                        class="field-control font-mono-code"
                      />
                    </div>
                    <div>
                      <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        产物类型
                      </label>
                      <select
                        value={row.type}
                        onChange={(ev) =>
                          store.updateOutputRow(row.uid, {
                            type: (ev.currentTarget as HTMLSelectElement).value as OutputType,
                          })
                        }
                        class="field-control"
                      >
                        {OUTPUT_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        输出节点
                      </label>
                      <select
                        value={row.node}
                        onChange={(ev) =>
                          store.updateOutputRow(row.uid, {
                            node: (ev.currentTarget as HTMLSelectElement).value,
                          })
                        }
                        class="field-control"
                      >
                        <option value="">未选择节点</option>
                        {row.node && !nodes.some((n) => String(n.id) === row.node) && (
                          <option value={row.node}>#{row.node}（工作流中不存在）</option>
                        )}
                        {sortedOutputNodes.map((n) => {
                          const isOut =
                            n.remote?.output_node || OUTPUT_NODE_DEFAULTS[n.class_type];
                          return (
                            <option key={n.id} value={String(n.id)}>
                              {n.id} · {n.title} ({n.class_type})
                              {isOut ? " [输出节点]" : ""}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    <div>
                      <label class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        输出字段
                      </label>
                      <input
                        type="text"
                        value={row.field}
                        onInput={(ev) =>
                          store.updateOutputRow(row.uid, {
                            field: (ev.currentTarget as HTMLInputElement).value,
                          })
                        }
                        class="field-control font-mono-code"
                      />
                    </div>
                  </div>

                  <div class="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--muted)]">
                    <span>常用字段：</span>
                    {OUTPUT_FIELD_PRESETS.map((preset) => {
                      const active = row.field === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => store.updateOutputRow(row.uid, { field: preset })}
                          class={`rounded-full border px-2 py-0.5 font-mono-code transition-colors cursor-pointer ${
                            active
                              ? "border-[var(--primary)] bg-[var(--primary-soft)] text-[var(--primary)]"
                              : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text)]"
                          }`}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>
    </div>
  );
}
