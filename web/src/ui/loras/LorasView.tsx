import { Layers, RotateCcw, Trash2 } from "lucide-preact";
import {
  countLoraStatuses,
  filterLoraItems,
  isLoraConfigured,
  type LoraStatusFilter,
  type LorasStore,
  type LorasStoreState,
} from "../../domain/loras.ts";
import { Badge, Banner, Button, SearchInput } from "../shared/components.tsx";

const LORA_FILTERS: ReadonlyArray<[LoraStatusFilter, string]> = [
  ["all", "全部"],
  ["configured", "已配置"],
  ["unconfigured", "未配置"],
  ["missing", "远端缺失"],
];

export function LorasView({
  store,
  state,
}: {
  store: LorasStore;
  state: LorasStoreState;
}) {
  const counts = countLoraStatuses(state.items, state.remoteAvailable);
  const matched = filterLoraItems(
    state.items,
    state.query,
    state.statusFilter,
    state.remoteAvailable,
  );
  const selected = state.items.find((item) => item.name === state.selectedName) ?? null;
  const selectedDirty = selected ? store.isItemDirty(selected) : false;
  const isBusy = store.isBusy();

  return (
    <main class="flex flex-1 min-h-0 min-w-0 overflow-hidden">
      <aside class="flex h-full w-[264px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] max-md:w-[220px]">
        <div class="flex flex-col gap-2.5 border-b border-[var(--border)] p-3">
          <SearchInput
            value={state.query}
            onInput={(v) => store.setQuery(v)}
            placeholder="搜索 LoRA 名称、说明或触发词..."
          />
          <div class="flex flex-wrap gap-1" role="tablist" aria-label="按 LoRA 状态筛选">
            {LORA_FILTERS.map(([key, label]) => {
              const active = state.statusFilter === key;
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
                  <span class="opacity-75 tabular-nums">{counts[key]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div class="flex-1 overflow-y-auto p-2 space-y-1">
          {state.loading && state.items.length === 0 ? (
            <div class="py-10 text-center text-[12.5px] text-[var(--muted)]">
              正在读取 LoRA 列表...
            </div>
          ) : matched.length === 0 ? (
            <div class="py-10 text-center text-[12.5px] text-[var(--muted)]">
              没有匹配的 LoRA
            </div>
          ) : (
            matched.map((item) => {
              const active = item.name === state.selectedName;
              const dirty = store.isItemDirty(item);
              const configured = isLoraConfigured(item);
              const isMissing = state.remoteAvailable && !item.existsRemote;
              const baseName = item.name.split(/[\\/]/).pop() || item.name;
              const preview =
                item.description.trim() || item.triggerText.trim() || "未填写说明";
              const dotClass = isMissing
                ? "bg-[var(--warning)]"
                : configured
                  ? "bg-[var(--success)]"
                  : "bg-[var(--muted)]";

              return (
                <button
                  key={item.name}
                  type="button"
                  onClick={() => store.selectLora(item.name)}
                  class={`flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                    active
                      ? "border-[var(--primary)] bg-[var(--primary-soft)]"
                      : "border-transparent hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  <div class="flex min-w-0 items-center justify-between gap-2">
                    <div class="flex min-w-0 flex-1 items-center gap-1.5" title={item.name}>
                      <span class={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
                      <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--text)]">
                        {baseName}
                      </span>
                    </div>
                    <div class="flex shrink-0 items-center gap-1">
                      {dirty && <Badge tone="primary">未保存</Badge>}
                      {isMissing && <Badge tone="warn">远端缺失</Badge>}
                    </div>
                  </div>
                  <div class="flex min-w-0 items-center justify-between gap-2 text-[11.5px] text-[var(--muted)]">
                    <span class="min-w-0 flex-1 truncate" title={preview}>
                      {preview}
                    </span>
                    {item.strengthText.trim() && (
                      <span class="shrink-0 font-mono-code tabular-nums">
                        {item.strengthText.trim()}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section class="flex flex-1 min-w-0 flex-col bg-[var(--bg)] overflow-hidden">
        {state.confirmRefresh && (
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2 animate-fade-in">
            <Banner
              tone="warn"
              actions={
                <>
                  <Button
                    size="xs"
                    variant="dangerGhost"
                    onClick={() => store.resolveRefreshConfirm(true)}
                  >
                    放弃改动并刷新
                  </Button>
                  <Button
                    size="xs"
                    onClick={() => store.resolveRefreshConfirm(false)}
                  >
                    取消
                  </Button>
                </>
              }
            >
              当前有尚未保存的 LoRA 元数据修改，强制刷新远端列表会覆盖这些编辑，确认继续？
            </Banner>
          </div>
        )}

        {!state.remoteAvailable && state.remoteError && (
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2">
            <Banner
              tone="warn"
              actions={
                <Button
                  size="xs"
                  loading={state.refreshingRemote}
                  onClick={() => store.requestRefreshRemote()}
                >
                  重新拉取
                </Button>
              }
            >
              <span class="font-medium">ComfyUI 远端暂不可达，以下仅展示本地已保存元数据。</span>
              <span class="ml-1.5 text-[11.5px] text-[var(--text-secondary)] break-all">
                {state.remoteError}
              </span>
            </Banner>
          </div>
        )}

        {state.confirmDelete && (
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2 animate-fade-in">
            <Banner
              tone="danger"
              actions={
                <>
                  <Button
                    size="xs"
                    variant="danger"
                    loading={state.deleting}
                    onClick={() => void store.confirmDelete()}
                  >
                    {state.confirmDelete.mode === "missing"
                      ? "确认清理"
                      : state.remoteAvailable && state.confirmDelete.existsRemote
                        ? "确认清空"
                        : "确认删除"}
                  </Button>
                  <Button
                    size="xs"
                    disabled={state.deleting}
                    onClick={() => store.cancelDelete()}
                  >
                    取消
                  </Button>
                </>
              }
            >
              {state.confirmDelete.mode === "missing"
                ? `确认清理全部 ${state.confirmDelete.names.length} 条远端缺失的 LoRA 元数据记录？此操作不可撤销。`
                : state.remoteAvailable && state.confirmDelete.existsRemote
                  ? `确认清空 ${state.confirmDelete.name} 的本地说明、触发词与推荐强度？不会影响 ComfyUI 服务端文件。`
                  : `确认删除 ${state.confirmDelete.name} 的本地元数据记录？不会影响 ComfyUI 服务端文件。`}
            </Banner>
          </div>
        )}

        {!selected ? (
          <div class="flex flex-1 items-center justify-center p-6">
            <div class="flex max-w-md flex-col items-center gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-8 py-9 text-center shadow-[var(--shadow-sm)]">
              <div class="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--primary-soft)] text-[var(--primary)]">
                <Layers class="w-6 h-6" />
              </div>
              <h2 class="text-[15px] font-semibold text-[var(--text)]">
                选择一个 LoRA 编辑元数据
              </h2>
              <p class="text-[12.5px] text-[var(--text-secondary)]">
                为常用 LoRA 补充说明、触发词和推荐强度，方便模型在调用时准确检索与搭配。
              </p>
            </div>
          </div>
        ) : (
          <>
            <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-2.5">
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <h2
                  class="min-w-0 truncate text-[15px] font-semibold text-[var(--text)]"
                  title={selected.name}
                >
                  {selected.name.split(/[\\/]/).pop() || selected.name}
                </h2>
                {selectedDirty && <Badge tone="primary">未保存</Badge>}
                {state.remoteAvailable ? (
                  selected.existsRemote ? (
                    <Badge tone="success">远端存在</Badge>
                  ) : (
                    <Badge tone="warn">远端缺失</Badge>
                  )
                ) : (
                  <Badge tone="muted">仅本地记录</Badge>
                )}
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={!selectedDirty || isBusy}
                  onClick={() => store.revertSelected()}
                >
                  <RotateCcw class="w-3.5 h-3.5" />
                  <span>还原当前</span>
                </Button>
                <Button
                  size="sm"
                  variant="dangerGhost"
                  disabled={isBusy}
                  onClick={() => store.requestDeleteSelected()}
                >
                  <Trash2 class="w-3.5 h-3.5" />
                  <span>
                    {state.remoteAvailable && selected.existsRemote ? "清空元数据" : "删除记录"}
                  </span>
                </Button>
              </div>
            </div>

            <div class="flex-1 overflow-y-auto p-4">
              <div class="mx-auto max-w-3xl rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--shadow-sm)] space-y-4">
                <div>
                  <label
                    for="lora-full-name"
                    class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    完整文件名（只读）
                  </label>
                  <input
                    id="lora-full-name"
                    type="text"
                    readOnly
                    value={selected.name}
                    class="field-control font-mono-code bg-[var(--surface-elevated)] text-[var(--text-secondary)]"
                  />
                </div>

                <div>
                  <label
                    for="lora-desc"
                    class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    说明（角色、画风或适用场景）
                  </label>
                  <textarea
                    id="lora-desc"
                    rows={3}
                    value={selected.description}
                    placeholder="描述这个 LoRA 的核心画风、角色特征或适用题材..."
                    onInput={(ev) =>
                      store.updateSelected({
                        description: (ev.currentTarget as HTMLTextAreaElement).value,
                      })
                    }
                    class="field-control resize-y min-h-[84px]"
                  />
                </div>

                <div>
                  <label
                    for="lora-triggers"
                    class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    触发词（保留换行，可按服装或用途分组）
                  </label>
                  <textarea
                    id="lora-triggers"
                    rows={5}
                    value={selected.triggerText}
                    placeholder="例如：@anifr, photo_background, cinematic lighting"
                    onInput={(ev) =>
                      store.updateSelected({
                        triggerText: (ev.currentTarget as HTMLTextAreaElement).value,
                      })
                    }
                    class="field-control font-mono-code resize-y min-h-[120px] leading-relaxed"
                  />
                </div>

                <div class="max-w-xs">
                  <label
                    for="lora-strength"
                    class="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    推荐强度
                  </label>
                  <input
                    id="lora-strength"
                    type="text"
                    inputMode="decimal"
                    value={selected.strengthText}
                    placeholder="例如：0.8"
                    onInput={(ev) =>
                      store.updateSelected({
                        strengthText: (ev.currentTarget as HTMLInputElement).value,
                      })
                    }
                    class="field-control font-mono-code"
                  />
                  <p class="mt-1 text-[11.5px] text-[var(--muted)]">
                    模型或用户未显式指定强度时参考此数值。
                  </p>
                </div>
              </div>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
