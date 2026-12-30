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

const LORA_FILTERS: ReadonlyArray<[LoraStatusFilter, string, boolean]> = [
  ["all", "全部", true],
  ["configured", "已配置", true],
  ["unconfigured", "未配置", true],
  ["missing", "远端缺失", false],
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
  const visibleFilters = LORA_FILTERS.filter(
    ([key, , alwaysShow]) => alwaysShow || counts[key] > 0 || state.statusFilter === key,
  );
  const selected = state.items.find((item) => item.name === state.selectedName) ?? null;
  const selectedDirty = selected ? store.isItemDirty(selected) : false;
  const isBusy = store.isBusy();

  return (
    <main class="flex flex-1 min-h-0 min-w-0 overflow-hidden">
      <aside class="flex h-full w-[280px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] max-md:w-[236px]">
        <div class="flex flex-col gap-3 border-b border-[var(--border)] p-3.5">
          <SearchInput
            value={state.query}
            onInput={(v) => store.setQuery(v)}
            placeholder="搜索 LoRA..."
          />
          <div class="flex flex-wrap gap-1.5" role="tablist" aria-label="按 LoRA 状态筛选">
            {visibleFilters.map(([key, label]) => {
              const active = state.statusFilter === key;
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
                  <span class="opacity-70 tabular-nums">{counts[key]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div class="flex-1 overflow-y-auto p-2.5 space-y-1">
          {state.loading && state.items.length === 0 ? (
            <div class="py-12 text-center text-[13.5px] text-[var(--muted)]">
              正在读取 LoRA 列表...
            </div>
          ) : matched.length === 0 ? (
            <div class="py-12 text-center text-[13.5px] text-[var(--muted)]">
              没有匹配的 LoRA
            </div>
          ) : (
            matched.map((item) => {
              const active = item.name === state.selectedName;
              const dirty = store.isItemDirty(item);
              const configured = isLoraConfigured(item);
              const isMissing = state.remoteAvailable && !item.existsRemote;
              const baseName = item.name.split(/[\\/]/).pop() || item.name;
              const preview = item.description.trim() || item.triggerText.trim();
              const tooltip = preview ? `${item.name}
${preview}` : item.name;
              const dotClass = isMissing
                ? "bg-[var(--warning)]"
                : configured
                  ? "bg-[var(--success)]"
                  : "bg-[var(--muted)]";

              return (
                <button
                  key={item.name}
                  type="button"
                  title={tooltip}
                  onClick={() => store.selectLora(item.name)}
                  class={`flex h-10 w-full items-center justify-between gap-2 rounded-lg px-3 text-left transition-colors cursor-pointer ${
                    active
                      ? "bg-[var(--primary-soft)] text-[var(--text)]"
                      : "hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  <div class="flex min-w-0 flex-1 items-center gap-2.5">
                    <span class={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
                    <span
                      class={`min-w-0 flex-1 truncate text-[14px] ${
                        active
                          ? "font-semibold text-[var(--primary)]"
                          : "font-medium text-[var(--text)]"
                      }`}
                    >
                      {baseName}
                    </span>
                  </div>
                  <div class="flex shrink-0 items-center gap-1.5">
                    {dirty && <Badge tone="primary">未保存</Badge>}
                    {isMissing && <Badge tone="warn">缺失</Badge>}
                    {!dirty && !isMissing && item.strengthText.trim() && (
                      <span class="font-mono-code text-[12px] text-[var(--muted)] tabular-nums">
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
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 animate-fade-in">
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
              当前有未保存的 LoRA 修改，强制刷新会覆盖这些编辑，确认继续？
            </Banner>
          </div>
        )}

        {!state.remoteAvailable && state.remoteError && (
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5">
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
              <span class="font-medium">ComfyUI 远端暂不可达，以下仅展示本地记录。</span>
              <span class="ml-2 text-[12.5px] text-[var(--text-secondary)] break-all">
                {state.remoteError}
              </span>
            </Banner>
          </div>
        )}

        {state.confirmDelete && (
          <div class="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 animate-fade-in">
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
                ? `确认清理全部 ${state.confirmDelete.names.length} 条远端缺失的 LoRA 记录？此操作不可撤销。`
                : state.remoteAvailable && state.confirmDelete.existsRemote
                  ? `确认清空 ${state.confirmDelete.name} 的本地说明、触发词与推荐强度？不会影响 ComfyUI 服务端文件。`
                  : `确认删除 ${state.confirmDelete.name} 的本地记录？不会影响 ComfyUI 服务端文件。`}
            </Banner>
          </div>
        )}

        {!selected ? (
          <div class="flex flex-1 items-center justify-center p-6">
            <div class="flex max-w-md flex-col items-center gap-3.5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-10 py-10 text-center shadow-[var(--shadow-sm)]">
              <div class="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--primary-soft)] text-[var(--primary)]">
                <Layers class="w-6 h-6" />
              </div>
              <h2 class="text-[16px] font-semibold text-[var(--text)]">
                选择一个 LoRA 开始编辑
              </h2>
              <p class="text-[13.5px] text-[var(--text-secondary)]">
                为常用 LoRA 补充说明、触发词和推荐强度，方便模型检索与搭配。
              </p>
            </div>
          </div>
        ) : (
          <>
            <div class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-3">
              <div class="flex min-w-0 flex-1 items-center gap-2.5">
                <h2
                  class="min-w-0 truncate text-[16px] font-semibold text-[var(--text)]"
                  title={selected.name}
                >
                  {selected.name.split(/[\\/]/).pop() || selected.name}
                </h2>
                {selectedDirty && <Badge tone="primary">未保存</Badge>}
                {state.remoteAvailable ? (
                  !selected.existsRemote && <Badge tone="warn">远端缺失</Badge>
                ) : (
                  <Badge tone="muted">仅本地</Badge>
                )}
              </div>

              <div class="flex flex-wrap items-center gap-2.5">
                <Button
                  size="sm"
                  disabled={!selectedDirty || isBusy}
                  onClick={() => store.revertSelected()}
                >
                  <RotateCcw class="w-4 h-4" />
                  <span>还原当前</span>
                </Button>
                <Button
                  size="sm"
                  variant="dangerGhost"
                  disabled={isBusy}
                  onClick={() => store.requestDeleteSelected()}
                >
                  <Trash2 class="w-4 h-4" />
                  <span>
                    {state.remoteAvailable && selected.existsRemote ? "清空信息" : "删除记录"}
                  </span>
                </Button>
              </div>
            </div>

            <div class="flex-1 overflow-y-auto p-5">
              <div class="mx-auto max-w-3xl rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--shadow-sm)] space-y-4">
                <div>
                  <label
                    for="lora-full-name"
                    class="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]"
                  >
                    完整文件名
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
                    class="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]"
                  >
                    说明
                  </label>
                  <textarea
                    id="lora-desc"
                    rows={3}
                    value={selected.description}
                    placeholder="描述角色特征、画风或适用场景..."
                    onInput={(ev) =>
                      store.updateSelected({
                        description: (ev.currentTarget as HTMLTextAreaElement).value,
                      })
                    }
                    class="field-control resize-y min-h-[88px]"
                  />
                </div>

                <div>
                  <label
                    for="lora-triggers"
                    class="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]"
                  >
                    触发词
                  </label>
                  <textarea
                    id="lora-triggers"
                    rows={5}
                    value={selected.triggerText}
                    placeholder="保留换行，可按服装或用途分组，例如：@anifr, cinematic lighting"
                    onInput={(ev) =>
                      store.updateSelected({
                        triggerText: (ev.currentTarget as HTMLTextAreaElement).value,
                      })
                    }
                    class="field-control font-mono-code resize-y min-h-[128px] leading-relaxed"
                  />
                </div>

                <div class="max-w-xs">
                  <label
                    for="lora-strength"
                    class="mb-1.5 block text-[13px] font-medium text-[var(--text-secondary)]"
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
                  <p class="mt-1.5 text-[12.5px] text-[var(--muted)]">
                    未显式指定强度时参考此数值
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
