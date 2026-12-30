import {
  ROUTES,
  type LoraApiItem,
  type LoraCatalogResponse,
  type PluginBridge,
} from "./bridge.ts";
import type { ToastNotice } from "./workflows.ts";

export type LoraStatusFilter = "all" | "configured" | "unconfigured" | "missing";

export interface LoraDraftItem {
  name: string;
  existsRemote: boolean;
  description: string;
  triggerText: string;
  strengthText: string;
}

export type LoraDeleteConfirm =
  | null
  | { mode: "single"; name: string; existsRemote: boolean }
  | { mode: "missing"; names: string[] };

export interface LorasStoreState {
  loaded: boolean;
  loading: boolean;
  refreshingRemote: boolean;
  saving: boolean;
  deleting: boolean;
  remoteAvailable: boolean;
  remoteError: string;
  items: LoraDraftItem[];
  selectedName: string | null;
  query: string;
  statusFilter: LoraStatusFilter;
  confirmDelete: LoraDeleteConfirm;
  confirmRefresh: boolean;
  toast: ToastNotice | null;
}

export function isLoraConfigured(item: LoraDraftItem): boolean {
  return Boolean(
    item.description.trim() || item.triggerText.trim() || item.strengthText.trim(),
  );
}

export function loraItemSnapshot(item: LoraDraftItem): string {
  return JSON.stringify({
    description: item.description,
    triggerText: item.triggerText,
    strengthText: item.strengthText,
  });
}

export function parseLoraApiItems(raw: readonly LoraApiItem[]): LoraDraftItem[] {
  return raw.map((item) => ({
    name: String(item.name),
    existsRemote: Boolean(item.exists_remote),
    description: String(item.description ?? ""),
    triggerText: String(item.trigger_words ?? ""),
    strengthText:
      item.default_strength !== null && item.default_strength !== undefined
        ? String(item.default_strength)
        : "",
  }));
}

export function filterLoraItems(
  items: readonly LoraDraftItem[],
  query: string,
  statusFilter: LoraStatusFilter,
  remoteAvailable: boolean,
): LoraDraftItem[] {
  const kw = query.trim().toLowerCase();
  return items.filter((item) => {
    if (statusFilter === "configured" && !isLoraConfigured(item)) return false;
    if (statusFilter === "unconfigured" && isLoraConfigured(item)) return false;
    if (statusFilter === "missing" && !(remoteAvailable && !item.existsRemote)) {
      return false;
    }
    if (!kw) return true;
    return [item.name, item.description, item.triggerText].some((part) =>
      part.toLowerCase().includes(kw),
    );
  });
}

export function countLoraStatuses(
  items: readonly LoraDraftItem[],
  remoteAvailable: boolean,
): Record<LoraStatusFilter, number> {
  return {
    all: items.length,
    configured: items.filter(isLoraConfigured).length,
    unconfigured: items.filter((item) => !isLoraConfigured(item)).length,
    missing: remoteAvailable ? items.filter((item) => !item.existsRemote).length : 0,
  };
}

function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function serializeLoras(items: readonly LoraDraftItem[]): {
  payload: Array<{
    name: string;
    description: string;
    trigger_words: string;
    default_strength: number | null;
  }>;
  normalized: LoraDraftItem[];
} {
  const payload: Array<{
    name: string;
    description: string;
    trigger_words: string;
    default_strength: number | null;
  }> = [];
  const normalized: LoraDraftItem[] = [];

  for (const item of items) {
    const desc = normalizeText(item.description);
    const triggers = normalizeText(item.triggerText);
    const rawStrength = item.strengthText.trim();
    let strength: number | null = null;
    if (rawStrength) {
      const parsed = Number(rawStrength);
      if (!Number.isFinite(parsed)) {
        throw new Error(`LoRA ${item.name} 的推荐强度必须是合法数字`);
      }
      strength = parsed;
    }
    payload.push({
      name: item.name,
      description: desc,
      trigger_words: triggers,
      default_strength: strength,
    });
    normalized.push({
      ...item,
      description: desc,
      triggerText: triggers,
      strengthText: strength !== null ? String(strength) : "",
    });
  }
  return { payload, normalized };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "操作失败");
}

export class LorasStore {
  private readonly bridge: PluginBridge;
  private readonly listeners = new Set<() => void>();
  private readonly baselineMap = new Map<string, string>();
  private loadSeq = 0;
  private toastSeq = 0;
  private state: LorasStoreState;

  constructor(bridge: PluginBridge) {
    this.bridge = bridge;
    this.state = {
      loaded: false,
      loading: false,
      refreshingRemote: false,
      saving: false,
      deleting: false,
      remoteAvailable: false,
      remoteError: "",
      items: [],
      selectedName: null,
      query: "",
      statusFilter: "all",
      confirmDelete: null,
      confirmRefresh: false,
      toast: null,
    };
  }

  getState(): LorasStoreState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private patch(next: Partial<LorasStoreState>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) {
      listener();
    }
  }

  showToast(message: string, kind: ToastNotice["kind"] = "ok"): void {
    this.toastSeq += 1;
    this.patch({ toast: { id: this.toastSeq, kind, message } });
  }

  clearToast(): void {
    if (this.state.toast !== null) {
      this.patch({ toast: null });
    }
  }

  isItemDirty(item: LoraDraftItem): boolean {
    const baseline = this.baselineMap.get(item.name);
    if (baseline === undefined) return false;
    return loraItemSnapshot(item) !== baseline;
  }

  isDirty(): boolean {
    return this.state.items.some((item) => this.isItemDirty(item));
  }

  isBusy(): boolean {
    return (
      this.state.loading ||
      this.state.saving ||
      this.state.deleting
    );
  }

  async ensureLoaded(): Promise<void> {
    if (this.state.loaded || this.state.loading) return;
    await this.loadCatalog({ remote: false, mode: "initial" });
    void this.loadCatalog({ remote: true, mode: "merge" });
  }

  requestRefreshRemote(): void {
    if (this.isBusy() || this.state.refreshingRemote) return;
    if (this.isDirty()) {
      this.patch({ confirmRefresh: true });
      return;
    }
    void this.loadCatalog({ remote: true, mode: "replace" });
  }

  resolveRefreshConfirm(confirm: boolean): void {
    this.patch({ confirmRefresh: false });
    if (confirm) {
      void this.loadCatalog({ remote: true, mode: "replace" });
    }
  }

  async loadCatalog(options: {
    remote: boolean;
    mode: "initial" | "merge" | "replace";
  }): Promise<boolean> {
    const seq = ++this.loadSeq;
    const { remote, mode } = options;

    if (mode === "initial") {
      this.patch({ loading: true, confirmDelete: null, confirmRefresh: false });
    } else {
      this.patch({ refreshingRemote: true, confirmRefresh: false });
    }

    try {
      const data = await this.bridge.apiGet<LoraCatalogResponse>(ROUTES.LORAS, {
        remote: remote ? "true" : "false",
      });
      if (seq !== this.loadSeq) return false;

      const incoming = parseLoraApiItems(Array.isArray(data.items) ? data.items : []);
      const remoteAvailable = Boolean(data.remote_available);
      const remoteError = String(data.remote_error ?? "");

      let nextItems: LoraDraftItem[];
      if (mode === "merge") {
        const dirtyByName = new Map(
          this.state.items
            .filter((item) => this.isItemDirty(item))
            .map((item) => [item.name, item]),
        );
        nextItems = incoming.map((fresh) => {
          this.baselineMap.set(fresh.name, loraItemSnapshot(fresh));
          const dirty = dirtyByName.get(fresh.name);
          if (dirty) {
            return { ...dirty, existsRemote: fresh.existsRemote };
          }
          return fresh;
        });
      } else {
        this.baselineMap.clear();
        for (const item of incoming) {
          this.baselineMap.set(item.name, loraItemSnapshot(item));
        }
        nextItems = incoming;
      }

      const prevSelected = this.state.selectedName;
      const selectedName =
        prevSelected && nextItems.some((item) => item.name === prevSelected)
          ? prevSelected
          : (nextItems[0]?.name ?? null);

      this.patch({
        loaded: true,
        loading: false,
        refreshingRemote: false,
        remoteAvailable,
        remoteError,
        items: nextItems,
        selectedName,
        ...(mode !== "merge" ? { confirmDelete: null } : {}),
      });

      if (mode === "replace") {
        if (remoteAvailable) {
          this.showToast(`已刷新远端 LoRA 列表（共 ${nextItems.length} 项）`, "ok");
        } else {
          this.showToast("ComfyUI 远端不可达，当前显示本地已保存记录", "warn");
        }
      }
      return true;
    } catch (error) {
      if (seq !== this.loadSeq) return false;
      const msg = errorMessage(error);
      this.patch({
        loaded: true,
        loading: false,
        refreshingRemote: false,
        ...(remote ? { remoteAvailable: false, remoteError: msg } : {}),
      });
      if (mode !== "merge") {
        this.showToast(msg, "err");
      }
      return false;
    }
  }

  selectLora(name: string): void {
    if (name === this.state.selectedName) return;
    this.patch({ selectedName: name, confirmDelete: null });
  }

  setQuery(query: string): void {
    this.patch({ query });
  }

  setStatusFilter(statusFilter: LoraStatusFilter): void {
    this.patch({ statusFilter });
  }

  updateSelected(
    patch: Partial<Pick<LoraDraftItem, "description" | "triggerText" | "strengthText">>,
  ): void {
    const selected = this.state.selectedName;
    if (!selected) return;
    this.patch({
      items: this.state.items.map((item) =>
        item.name === selected ? { ...item, ...patch } : item,
      ),
    });
  }

  revertSelected(): void {
    const selected = this.state.selectedName;
    if (!selected) return;
    const baseline = this.baselineMap.get(selected);
    if (baseline === undefined) return;
    const parsed = JSON.parse(baseline) as {
      description: string;
      triggerText: string;
      strengthText: string;
    };
    this.patch({
      items: this.state.items.map((item) =>
        item.name === selected
          ? {
              ...item,
              description: parsed.description,
              triggerText: parsed.triggerText,
              strengthText: parsed.strengthText,
            }
          : item,
      ),
    });
    this.showToast("已还原当前 LoRA 编辑", "ok");
  }

  requestDeleteSelected(): void {
    if (this.isBusy()) return;
    const item = this.state.items.find((x) => x.name === this.state.selectedName);
    if (!item) return;
    this.patch({
      confirmDelete: {
        mode: "single",
        name: item.name,
        existsRemote: item.existsRemote,
      },
    });
  }

  requestCleanMissing(): void {
    if (this.isBusy() || !this.state.remoteAvailable) return;
    const missingNames = this.state.items
      .filter((item) => !item.existsRemote)
      .map((item) => item.name);
    if (missingNames.length === 0) return;
    this.patch({
      confirmDelete: { mode: "missing", names: missingNames },
    });
  }

  cancelDelete(): void {
    this.patch({ confirmDelete: null });
  }

  async confirmDelete(): Promise<boolean> {
    const pending = this.state.confirmDelete;
    if (!pending || this.isBusy()) return false;

    const targetNames =
      pending.mode === "missing" ? pending.names : [pending.name];
    if (targetNames.length === 0) return false;

    this.loadSeq += 1;
    this.patch({ deleting: true, refreshingRemote: false });
    try {
      await this.bridge.apiPost<{ deleted: number }>(ROUTES.LORAS_DELETE, {
        names: targetNames,
      });

      const targetSet = new Set(targetNames);
      const nextItems: LoraDraftItem[] = [];
      for (const item of this.state.items) {
        if (!targetSet.has(item.name)) {
          nextItems.push(item);
          continue;
        }
        if (this.state.remoteAvailable && item.existsRemote) {
          const cleared: LoraDraftItem = {
            ...item,
            description: "",
            triggerText: "",
            strengthText: "",
          };
          nextItems.push(cleared);
          this.baselineMap.set(cleared.name, loraItemSnapshot(cleared));
        } else {
          this.baselineMap.delete(item.name);
        }
      }

      const prevSelected = this.state.selectedName;
      const selectedName =
        prevSelected && nextItems.some((item) => item.name === prevSelected)
          ? prevSelected
          : (nextItems[0]?.name ?? null);

      this.patch({
        deleting: false,
        confirmDelete: null,
        items: nextItems,
        selectedName,
      });
      this.showToast(
        pending.mode === "missing"
          ? `已清理 ${targetNames.length} 条远端缺失记录`
          : this.state.remoteAvailable && pending.existsRemote
            ? "已清空当前 LoRA 元数据"
            : "已删除当前 LoRA 本地记录",
        "ok",
      );
      return true;
    } catch (error) {
      this.patch({ deleting: false });
      this.showToast(errorMessage(error), "err");
      return false;
    }
  }

  async saveAll(): Promise<boolean> {
    if (this.isBusy() || !this.isDirty()) return false;

    let serialized: ReturnType<typeof serializeLoras>;
    try {
      serialized = serializeLoras(this.state.items);
    } catch (error) {
      this.showToast(errorMessage(error), "err");
      return false;
    }

    this.loadSeq += 1;
    this.patch({ saving: true, refreshingRemote: false });
    try {
      await this.bridge.apiPost<{ saved: number }>(ROUTES.LORAS, {
        items: serialized.payload,
      });

      const remaining: LoraDraftItem[] = [];
      this.baselineMap.clear();
      for (const item of serialized.normalized) {
        if (!item.existsRemote && !isLoraConfigured(item)) {
          continue;
        }
        remaining.push(item);
        this.baselineMap.set(item.name, loraItemSnapshot(item));
      }

      const prevSelected = this.state.selectedName;
      const selectedName =
        prevSelected && remaining.some((item) => item.name === prevSelected)
          ? prevSelected
          : (remaining[0]?.name ?? null);

      this.patch({
        saving: false,
        items: remaining,
        selectedName,
      });
      this.showToast("LoRA 元数据已保存", "ok");
      return true;
    } catch (error) {
      this.patch({ saving: false });
      this.showToast(errorMessage(error), "err");
      return false;
    }
  }
}
