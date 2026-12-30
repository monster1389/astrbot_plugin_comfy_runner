import {
  ROUTES,
  type ContractData,
  type DeleteWorkflowResponse,
  type InputType,
  type InspectPreview,
  type NodeField,
  type OutputType,
  type PluginBridge,
  type PreviewResponse,
  type WorkflowDetail,
  type WorkflowListItem,
  type WorkflowListResponse,
  type WorkflowNode,
} from "./bridge.ts";
import {
  applyRemoteFieldToRow,
  buildInputRowFromField,
  buildOutputRowFromNode,
  collectLocalDraftIssues,
  contractToDraft,
  draftSnapshot,
  draftToContract,
  draftToSafeContract,
  findNode,
  mergeValidationItems,
  newInputRow,
  newLoraRow,
  newOutputRow,
  resetRowDefaultToOriginal,
  syncRowAfterTargetChange,
  syncRowAfterTypeChange,
  updateRowDefaultText,
  type ContractDraft,
  type InputDraftRow,
  type LoraDraftRow,
  type OutputDraftRow,
  type ValidationIssue,
} from "./contract.ts";

export type WorkflowStatusFilter =
  | "all"
  | "model_visible"
  | "command_only"
  | "error"
  | "unconfigured";

export type WorkspaceTab = "form" | "inspect" | "json";
export type BrowserFilter = "adjustable" | "output" | "all";

export type RemoteState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available" }
  | { kind: "unreachable"; error: string };

export interface RawJsonState {
  text: string;
  dirty: boolean;
  parseError: string | null;
}

export interface ImportModalState {
  kind: "import";
  tab: "upload" | "paste";
  stem: string;
  jsonText: string;
  error: string | null;
  submitting: boolean;
}

export interface UnsavedModalState {
  kind: "unsaved";
  stem: string;
  saving: boolean;
}

export type WorkflowModalState = ImportModalState | UnsavedModalState | null;

export interface ToastNotice {
  id: number;
  kind: "ok" | "warn" | "err";
  message: string;
}

export interface WorkflowStoreState {
  items: WorkflowListItem[];
  loadingList: boolean;
  checkingAllRemote: boolean;
  selectedStem: string | null;
  loadingDetail: boolean;
  detail: WorkflowDetail | null;
  draft: ContractDraft | null;
  baselineSnapshot: string;
  rawJson: RawJsonState;
  serverErrors: string[];
  inspectPreview: InspectPreview | null;
  remoteState: RemoteState;
  busyAction: null | "save" | "delete" | "upload" | "remote";
  filterText: string;
  statusFilter: WorkflowStatusFilter;
  activeTab: WorkspaceTab;
  nodeBrowserOpen: boolean;
  browserSearch: string;
  browserFilter: BrowserFilter;
  showLinkedFields: boolean;
  expandedInputUids: ReadonlySet<string>;
  expandedConstraintUids: ReadonlySet<string>;
  validationExpanded: boolean;
  rawSchemaExpanded: boolean;
  deleteConfirmOpen: boolean;
  modal: WorkflowModalState;
  toast: ToastNotice | null;
}

export function matchesWorkflowStatus(
  item: WorkflowListItem,
  filter: WorkflowStatusFilter,
): boolean {
  switch (filter) {
    case "model_visible":
      return item.has_workflow && item.has_contract && item.ok && item.model_visible;
    case "command_only":
      return item.has_workflow && item.has_contract && item.ok && !item.model_visible;
    case "error":
      return !item.has_workflow || (item.has_contract && !item.ok);
    case "unconfigured":
      return item.has_workflow && !item.has_contract;
    default:
      return true;
  }
}

export function filterWorkflowItems(
  items: readonly WorkflowListItem[],
  filterText: string,
  statusFilter: WorkflowStatusFilter,
): WorkflowListItem[] {
  const keyword = filterText.trim().toLowerCase();
  return items.filter((item) => {
    if (!matchesWorkflowStatus(item, statusFilter)) return false;
    if (!keyword) return true;
    return [item.stem, item.tool_name, item.description].some(
      (part) => typeof part === "string" && part.toLowerCase().includes(keyword),
    );
  });
}

export function countWorkflowStatuses(
  items: readonly WorkflowListItem[],
): Record<WorkflowStatusFilter, number> {
  return {
    all: items.length,
    model_visible: items.filter((item) => matchesWorkflowStatus(item, "model_visible")).length,
    command_only: items.filter((item) => matchesWorkflowStatus(item, "command_only")).length,
    error: items.filter((item) => matchesWorkflowStatus(item, "error")).length,
    unconfigured: items.filter((item) => matchesWorkflowStatus(item, "unconfigured")).length,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "操作失败");
}

function formatJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

export class WorkflowsStore {
  private readonly bridge: PluginBridge;
  private readonly previewDelayMs: number;
  private readonly listeners = new Set<() => void>();
  private listSeq = 0;
  private detailSeq = 0;
  private previewSeq = 0;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private toastSeq = 0;
  private pendingAction: (() => Promise<unknown> | unknown) | null = null;
  private state: WorkflowStoreState;

  constructor(bridge: PluginBridge, options?: { previewDelayMs?: number }) {
    this.bridge = bridge;
    this.previewDelayMs = options?.previewDelayMs ?? 260;
    this.state = {
      items: [],
      loadingList: false,
      checkingAllRemote: false,
      selectedStem: null,
      loadingDetail: false,
      detail: null,
      draft: null,
      baselineSnapshot: "",
      rawJson: { text: "", dirty: false, parseError: null },
      serverErrors: [],
      inspectPreview: null,
      remoteState: { kind: "idle" },
      busyAction: null,
      filterText: "",
      statusFilter: "all",
      activeTab: "form",
      nodeBrowserOpen: false,
      browserSearch: "",
      browserFilter: "adjustable",
      showLinkedFields: false,
      expandedInputUids: new Set(),
      expandedConstraintUids: new Set(),
      validationExpanded: true,
      rawSchemaExpanded: false,
      deleteConfirmOpen: false,
      modal: null,
      toast: null,
    };
  }

  getState(): WorkflowStoreState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private patch(next: Partial<WorkflowStoreState>): void {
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

  isDirty(): boolean {
    if (!this.state.draft) return false;
    if (this.state.rawJson.dirty) return true;
    return draftSnapshot(this.state.draft) !== this.state.baselineSnapshot;
  }

  getValidationIssues(): ValidationIssue[] {
    if (!this.state.draft) return [];
    const local = collectLocalDraftIssues(
      this.state.draft,
      this.state.detail?.nodes ?? [],
    );
    return mergeValidationItems(local, this.state.serverErrors);
  }

  private cancelPreviewTimer(): void {
    if (this.previewTimer !== null) {
      clearTimeout(this.previewTimer);
      this.previewTimer = null;
    }
    this.previewSeq += 1;
  }

  async bootstrap(): Promise<void> {
    await this.loadWorkflows({ remote: false });
    void this.loadWorkflows({ remote: true, background: true });
  }

  async loadWorkflows(options?: {
    remote?: boolean;
    refresh?: boolean;
    background?: boolean;
  }): Promise<WorkflowListResponse | null> {
    const remote = Boolean(options?.remote);
    const refresh = Boolean(options?.refresh);
    const background = Boolean(options?.background);
    const seq = ++this.listSeq;

    if (!background && !remote) {
      this.patch({ loadingList: true });
    }
    if (remote && !background) {
      this.patch({ checkingAllRemote: true, remoteState: { kind: "checking" } });
    }

    try {
      const params: Record<string, string> = {};
      if (remote) params.remote = "true";
      if (refresh) params.refresh = "true";
      const data = await this.bridge.apiGet<WorkflowListResponse>(ROUTES.LIST, params);
      if (seq !== this.listSeq) return null;

      const items = Array.isArray(data.items) ? data.items : [];
      const nextRemoteState: RemoteState = remote
        ? data.remote_available
          ? { kind: "available" }
          : { kind: "unreachable", error: data.remote_error || "无法连接 ComfyUI 远端服务" }
        : this.state.remoteState;

      const patch: Partial<WorkflowStoreState> = {
        items,
        loadingList: false,
        checkingAllRemote: false,
        remoteState: nextRemoteState,
      };

      const selected = this.state.selectedStem;
      if (selected !== null) {
        const listed = items.find((item) => item.stem === selected);
        if (!listed && !background) {
          this.cancelPreviewTimer();
          Object.assign(patch, this.emptySelectionPatch());
        } else if (listed && remote && !this.isDirty()) {
          patch.serverErrors = Array.isArray(listed.errors) ? listed.errors : [];
        }
      }

      this.patch(patch);

      if (remote && !background) {
        if (!data.remote_available) {
          this.showToast("ComfyUI 远端暂不可达，已保留本地校验结果", "warn");
        } else {
          const failed = items.filter((item) => !item.ok).length;
          this.showToast(
            `全部远端核对完成：${items.length} 个工作流，${failed} 个存在问题`,
            failed > 0 ? "warn" : "ok",
          );
          if (this.state.selectedStem && !this.isDirty()) {
            void this.refreshDetailRemote(false, true);
          }
        }
      }
      return data;
    } catch (error) {
      if (seq !== this.listSeq) return null;
      const msg = errorMessage(error);
      this.patch({
        loadingList: false,
        checkingAllRemote: false,
        ...(remote ? { remoteState: { kind: "unreachable", error: msg } } : {}),
      });
      if (!background) {
        this.showToast(msg, "err");
      }
      return null;
    }
  }

  private emptySelectionPatch(): Partial<WorkflowStoreState> {
    return {
      selectedStem: null,
      detail: null,
      draft: null,
      baselineSnapshot: "",
      rawJson: { text: "", dirty: false, parseError: null },
      serverErrors: [],
      inspectPreview: null,
      deleteConfirmOpen: false,
      expandedInputUids: new Set(),
      expandedConstraintUids: new Set(),
    };
  }

  requestSelectWorkflow(stem: string): void {
    if (!stem || stem === this.state.selectedStem) return;
    if (this.state.rawJson.dirty) {
      if (!this.applyRawJson()) return;
    }
    this.guardUnsaved(() => this.selectWorkflow(stem));
  }

  async selectWorkflow(stem: string): Promise<void> {
    if (!stem) return;
    const seq = ++this.detailSeq;
    this.cancelPreviewTimer();
    const useRemote = this.state.remoteState.kind === "available";
    this.patch({
      loadingDetail: true,
      deleteConfirmOpen: false,
      browserSearch: "",
      ...(this.state.busyAction === "remote" ? { busyAction: null } : {}),
    });
    try {
      const params: Record<string, string> = { stem };
      if (useRemote) params.remote = "true";
      const detail = await this.bridge.apiGet<WorkflowDetail>(ROUTES.DETAIL, params);
      if (seq !== this.detailSeq) return;
      this.applyDetail(detail, { resetUi: true, fromRemote: useRemote });
    } catch (error) {
      if (seq !== this.detailSeq) return;
      this.patch({ loadingDetail: false });
      this.showToast(errorMessage(error), "err");
    }
  }

  private syncListItemFromDetail(detail: WorkflowDetail): WorkflowListItem[] {
    const errors = Array.isArray(detail.errors) ? detail.errors : [];
    const contract = detail.contract;
    const inputEntries = contract?.inputs ? Object.entries(contract.inputs) : [];
    const hiddenInputs = inputEntries
      .filter(([, spec]) => spec.visible === false)
      .map(([k]) => k)
      .sort();
    return this.state.items.map((item) => {
      if (item.stem !== detail.stem) return item;
      return {
        ...item,
        has_workflow: detail.has_workflow,
        has_contract: detail.has_contract,
        model_visible: contract ? Boolean(contract.model_visible) : false,
        tool_name: contract ? contract.name : null,
        description: contract ? contract.description : null,
        ok: errors.length === 0,
        errors,
        input_count: inputEntries.length,
        visible_input_count: inputEntries.length - hiddenInputs.length,
        hidden_inputs: hiddenInputs,
        output_count: contract?.outputs ? Object.keys(contract.outputs).length : 0,
      };
    });
  }

  private applyDetail(
    detail: WorkflowDetail,
    options?: { resetUi?: boolean; fromRemote?: boolean },
  ): void {
    this.cancelPreviewTimer();
    const nodes = Array.isArray(detail.nodes) ? detail.nodes : [];
    const resetUi = Boolean(options?.resetUi);
    const prevDraft = !resetUi && this.state.selectedStem === detail.stem ? this.state.draft : null;
    const draft = contractToDraft(detail.contract, detail.stem, nodes, prevDraft);
    const baselineSnapshot = draftSnapshot(draft);
    const safeJson = formatJson(draftToSafeContract(draft));

    const validUids = new Set(draft.inputs.map((row) => row.uid));
    const expandedInputUids = resetUi
      ? new Set(
          !detail.has_contract && draft.inputs.length <= 2
            ? draft.inputs.map((row) => row.uid)
            : [],
        )
      : new Set([...this.state.expandedInputUids].filter((uid) => validUids.has(uid)));
    const expandedConstraintUids = resetUi
      ? new Set<string>()
      : new Set([...this.state.expandedConstraintUids].filter((uid) => validUids.has(uid)));

    const nextRemoteState: RemoteState = options?.fromRemote
      ? detail.remote_available
        ? { kind: "available" }
        : detail.remote_error
          ? { kind: "unreachable", error: detail.remote_error }
          : this.state.remoteState
      : this.state.remoteState;

    this.patch({
      items: this.syncListItemFromDetail(detail),
      selectedStem: detail.stem,
      loadingDetail: false,
      detail,
      draft,
      baselineSnapshot,
      rawJson: { text: safeJson, dirty: false, parseError: null },
      serverErrors: Array.isArray(detail.errors) ? detail.errors : [],
      inspectPreview: detail.inspect_preview ?? null,
      remoteState: nextRemoteState,
      deleteConfirmOpen: false,
      expandedInputUids,
      expandedConstraintUids,
    });
  }

  async checkRemoteCurrent(): Promise<void> {
    await this.refreshDetailRemote(true, false);
  }

  private async refreshDetailRemote(refresh: boolean, silent: boolean): Promise<void> {
    const stem = this.state.selectedStem;
    if (!stem) return;
    if (this.state.busyAction === "remote") return;
    const seq = ++this.detailSeq;
    const acquiredBusy = !silent;
    if (acquiredBusy) {
      this.patch({ busyAction: "remote", remoteState: { kind: "checking" } });
    }
    try {
      const params: Record<string, string> = { stem, remote: "true" };
      if (refresh) params.refresh = "true";
      const fresh = await this.bridge.apiGet<WorkflowDetail>(ROUTES.DETAIL, params);
      if (seq !== this.detailSeq || this.state.selectedStem !== stem) return;

      const nextRemoteState: RemoteState = fresh.remote_available
        ? { kind: "available" }
        : {
            kind: "unreachable",
            error: fresh.remote_error || "ComfyUI 远端服务不可达",
          };

      const nextDetail: WorkflowDetail = {
        ...(this.state.detail ?? fresh),
        nodes: Array.isArray(fresh.nodes) ? fresh.nodes : [],
        has_workflow: fresh.has_workflow,
        has_contract: fresh.has_contract,
        ok: fresh.ok,
        errors: Array.isArray(fresh.errors) ? fresh.errors : [],
        remote_available: fresh.remote_available,
        remote_error: fresh.remote_error,
      };

      const dirtyNow = this.isDirty();
      this.patch({
        items: this.syncListItemFromDetail(nextDetail),
        detail: nextDetail,
        remoteState: nextRemoteState,
        ...(!dirtyNow
          ? {
              serverErrors: nextDetail.errors,
              inspectPreview: fresh.inspect_preview ?? null,
            }
          : {}),
      });

      if (dirtyNow && fresh.remote_available) {
        await this.runServerPreview(true);
      }
      if (!silent) {
        if (fresh.remote_available) {
          this.showToast("已完成 ComfyUI 远端节点定义核对", "ok");
        } else {
          this.showToast("ComfyUI 离线或节点定义不可达，当前保留本地校验", "warn");
        }
      }
    } catch (error) {
      if (seq !== this.detailSeq) return;
      const msg = errorMessage(error);
      this.patch({
        remoteState: { kind: "unreachable", error: msg },
      });
      if (!silent) {
        this.showToast(`远端核对失败：${msg}`, "warn");
      }
    } finally {
      if (acquiredBusy && this.getState().busyAction === "remote") {
        this.patch({ busyAction: null });
      }
    }
  }

  guardUnsaved(action: () => Promise<unknown> | unknown): void {
    if (!this.isDirty()) {
      void action();
      return;
    }
    this.pendingAction = action;
    this.patch({
      modal: {
        kind: "unsaved",
        stem: this.state.selectedStem ?? "",
        saving: false,
      },
    });
  }

  async resolveUnsaved(choice: "save" | "discard" | "cancel"): Promise<void> {
    const next = this.pendingAction;
    if (choice === "cancel") {
      this.pendingAction = null;
      this.patch({ modal: null });
      return;
    }
    if (choice === "discard") {
      this.pendingAction = null;
      this.patch({ modal: null });
      if (next) await next();
      return;
    }
    if (this.state.modal?.kind === "unsaved") {
      this.patch({ modal: { ...this.state.modal, saving: true } });
    }
    const saved = await this.saveContract();
    if (!saved) {
      if (this.state.modal?.kind === "unsaved") {
        this.patch({ modal: { ...this.state.modal, saving: false } });
      }
      return;
    }
    this.pendingAction = null;
    this.patch({ modal: null });
    if (next) await next();
  }

  async saveContract(): Promise<boolean> {
    if (!this.state.draft || !this.state.selectedStem) return false;
    if (this.state.busyAction === "save") return false;

    if (this.state.rawJson.dirty) {
      const applied = this.applyRawJson();
      if (!applied) return false;
    }

    let contract: ContractData;
    try {
      contract = draftToContract(this.state.draft);
    } catch (error) {
      this.showToast(errorMessage(error), "err");
      return false;
    }

    const stem = this.state.selectedStem;
    const prevRemoteNodes = new Map(
      (this.state.detail?.nodes ?? [])
        .filter((node) => node.remote)
        .map((node) => [String(node.id), node.remote!]),
    );
    const keepRemoteAvailable = this.state.remoteState.kind === "available";

    this.cancelPreviewTimer();
    this.patch({ busyAction: "save" });

    try {
      const detail = await this.bridge.apiPost<WorkflowDetail>(ROUTES.SAVE, {
        stem,
        contract,
      });

      if (keepRemoteAvailable && prevRemoteNodes.size > 0) {
        for (const node of detail.nodes) {
          const cached = prevRemoteNodes.get(String(node.id));
          if (cached && !node.remote) {
            node.remote = cached;
          }
        }
      }

      this.applyDetail(detail, { resetUi: false, fromRemote: false });
      this.patch({ busyAction: null });
      void this.loadWorkflows({
        remote: keepRemoteAvailable,
        background: true,
      });
      this.showToast("工具契约已保存并热刷新生效", "ok");
      return true;
    } catch (error) {
      const msg = errorMessage(error);
      this.patch({
        busyAction: null,
        serverErrors: msg.split("\n").filter(Boolean),
        validationExpanded: true,
      });
      this.showToast("保存失败，请先修正校验问题", "err");
      return false;
    }
  }

  revertDraft(): void {
    if (!this.state.detail) return;
    this.applyDetail(this.state.detail, { resetUi: true, fromRemote: false });
    this.showToast("已还原到上次保存的内容", "ok");
  }

  setFilterText(text: string): void {
    this.patch({ filterText: text });
  }

  setStatusFilter(filter: WorkflowStatusFilter): void {
    this.patch({ statusFilter: filter });
  }

  switchTab(tab: WorkspaceTab): boolean {
    if (tab === this.state.activeTab) return true;
    if (this.state.activeTab === "json" && this.state.rawJson.dirty) {
      const applied = this.applyRawJson();
      if (!applied) return false;
    }
    this.patch({ activeTab: tab });
    return true;
  }

  toggleNodeBrowser(force?: boolean): void {
    const next = force !== undefined ? force : !this.state.nodeBrowserOpen;
    this.patch({ nodeBrowserOpen: next });
  }

  setBrowserSearch(text: string): void {
    this.patch({ browserSearch: text });
  }

  setBrowserFilter(filter: BrowserFilter): void {
    this.patch({ browserFilter: filter });
  }

  setShowLinkedFields(show: boolean): void {
    this.patch({ showLinkedFields: show });
  }

  toggleValidationExpanded(): void {
    this.patch({ validationExpanded: !this.state.validationExpanded });
  }

  toggleRawSchemaExpanded(): void {
    this.patch({ rawSchemaExpanded: !this.state.rawSchemaExpanded });
  }

  setDeleteConfirmOpen(open: boolean): void {
    this.patch({ deleteConfirmOpen: open });
  }

  async deleteSelected(scope: "contract" | "all"): Promise<boolean> {
    const stem = this.state.selectedStem;
    if (!stem || this.state.busyAction === "delete") return false;
    this.cancelPreviewTimer();
    this.patch({ busyAction: "delete" });
    try {
      await this.bridge.apiPost<DeleteWorkflowResponse>(ROUTES.DELETE, {
        stem,
        scope,
      });
      this.patch({ busyAction: null, deleteConfirmOpen: false });
      const keepRemote = this.state.remoteState.kind === "available";
      await this.loadWorkflows({ remote: keepRemote, background: true });
      if (scope === "all") {
        this.patch(this.emptySelectionPatch());
        this.showToast(`已删除工作流 ${stem} 及配套契约`, "ok");
      } else {
        await this.selectWorkflow(stem);
        this.showToast(`已删除 ${stem} 的工具契约`, "ok");
      }
      return true;
    } catch (error) {
      this.patch({ busyAction: null });
      this.showToast(errorMessage(error), "err");
      return false;
    }
  }

  openImportModal(tab: "upload" | "paste" = "upload"): void {
    this.patch({
      modal: {
        kind: "import",
        tab,
        stem: "",
        jsonText: "",
        error: null,
        submitting: false,
      },
    });
  }

  updateImportModal(patch: Partial<Omit<ImportModalState, "kind">>): void {
    if (this.state.modal?.kind !== "import") return;
    this.patch({ modal: { ...this.state.modal, ...patch } });
  }

  closeModal(): void {
    this.pendingAction = null;
    this.patch({ modal: null });
  }

  requestUploadFile(file: File): void {
    if (!file.name.endsWith(".json")) {
      this.showToast("请上传 .json 格式的 ComfyUI API 工作流文件", "err");
      return;
    }
    this.guardUnsaved(() => this.uploadWorkflowFile(file));
  }

  async submitPasteImport(): Promise<boolean> {
    const modal = this.state.modal;
    if (modal?.kind !== "import" || modal.submitting) return false;
    const stem = modal.stem.trim();
    const jsonText = modal.jsonText.trim();

    if (!stem) {
      this.updateImportModal({ error: "请填写工作流文件名（不含 .json）" });
      return false;
    }
    if (!jsonText) {
      this.updateImportModal({ error: "请粘贴 ComfyUI API 格式的 JSON 内容" });
      return false;
    }
    try {
      JSON.parse(jsonText);
    } catch (error) {
      this.updateImportModal({ error: `JSON 语法错误：${errorMessage(error)}` });
      return false;
    }

    const file = new File([jsonText], `${stem}.json`, { type: "application/json" });
    if (this.isDirty()) {
      this.guardUnsaved(async () => {
        const ok = await this.uploadWorkflowFile(file, { keepModalOnError: false });
        if (!ok) {
          this.patch({
            modal: {
              kind: "import",
              tab: "paste",
              stem,
              jsonText,
              error: this.state.toast?.kind === "err" ? this.state.toast.message : "导入失败",
              submitting: false,
            },
          });
        }
      });
      return false;
    }

    this.updateImportModal({ error: null, submitting: true });
    const ok = await this.uploadWorkflowFile(file, { keepModalOnError: true });
    if (ok) {
      this.patch({ modal: null });
    }
    return ok;
  }

  async uploadWorkflowFile(
    file: File,
    options?: { keepModalOnError?: boolean },
  ): Promise<boolean> {
    if (this.state.busyAction === "upload") return false;
    this.patch({ busyAction: "upload" });
    try {
      const detail = await this.bridge.upload<WorkflowDetail>(ROUTES.UPLOAD, file);
      this.patch({ busyAction: null });
      this.applyDetail(detail, { resetUi: true, fromRemote: false });
      const keepRemote = this.state.remoteState.kind === "available";
      void this.loadWorkflows({ remote: keepRemote, background: true });
      this.showToast(`已导入工作流 ${detail.stem}`, "ok");
      return true;
    } catch (error) {
      const msg = errorMessage(error);
      this.patch({ busyAction: null });
      if (options?.keepModalOnError && this.state.modal?.kind === "import") {
        this.updateImportModal({ error: msg, submitting: false });
      } else {
        this.showToast(msg, "err");
      }
      return false;
    }
  }

  private updateDraft(updater: (draft: ContractDraft) => ContractDraft): void {
    if (!this.state.draft) return;
    const nextDraft = updater(this.state.draft);
    const nextRawText = formatJson(draftToSafeContract(nextDraft));
    this.patch({
      draft: nextDraft,
      rawJson: { text: nextRawText, dirty: false, parseError: null },
    });
    this.scheduleLivePreview();
  }

  updateBasics(patch: Partial<Pick<ContractDraft, "name" | "description" | "model_visible">>): void {
    this.updateDraft((draft) => ({ ...draft, ...patch }));
  }

  toggleInputExpanded(uid: string): void {
    const next = new Set(this.state.expandedInputUids);
    if (next.has(uid)) next.delete(uid);
    else next.add(uid);
    this.patch({ expandedInputUids: next });
  }

  setAllInputsExpanded(expanded: boolean): void {
    if (!this.state.draft) return;
    const next = expanded
      ? new Set(this.state.draft.inputs.map((row) => row.uid))
      : new Set<string>();
    this.patch({ expandedInputUids: next });
  }

  toggleConstraintExpanded(uid: string): void {
    const next = new Set(this.state.expandedConstraintUids);
    if (next.has(uid)) next.delete(uid);
    else next.add(uid);
    this.patch({ expandedConstraintUids: next });
  }

  addInputRow(): void {
    if (!this.state.draft) return;
    const row = newInputRow(this.state.draft.inputs.map((item) => item.key));
    const expanded = new Set(this.state.expandedInputUids);
    expanded.add(row.uid);
    this.updateDraft((draft) => ({ ...draft, inputs: [...draft.inputs, row] }));
    this.patch({ expandedInputUids: expanded });
  }

  addInputFromNodeField(node: WorkflowNode, field: NodeField): string {
    if (!this.state.draft) return "";
    const existing = this.state.draft.inputs.find(
      (row) => row.node === String(node.id) && row.field === field.name,
    );
    if (existing) {
      const expanded = new Set(this.state.expandedInputUids);
      expanded.add(existing.uid);
      this.patch({ expandedInputUids: expanded, activeTab: "form" });
      return existing.uid;
    }
    const row = buildInputRowFromField(
      node,
      field,
      this.state.draft.inputs.map((item) => item.key),
    );
    const expanded = new Set(this.state.expandedInputUids);
    expanded.add(row.uid);
    this.updateDraft((draft) => ({ ...draft, inputs: [...draft.inputs, row] }));
    this.patch({ expandedInputUids: expanded, activeTab: "form" });
    this.showToast(`已添加参数 ${row.key}（${node.id}.${field.name}）`, "ok");
    return row.uid;
  }

  updateInputRow(
    uid: string,
    patch: Partial<Omit<InputDraftRow, "uid">>,
  ): void {
    const nodes = this.state.detail?.nodes ?? [];
    this.updateDraft((draft) => ({
      ...draft,
      inputs: draft.inputs.map((row) => {
        if (row.uid !== uid) return row;
        if (patch.type !== undefined && patch.type !== row.type) {
          return syncRowAfterTypeChange({ ...row, ...patch }, patch.type as InputType, nodes);
        }
        if (patch.defaultText !== undefined) {
          return updateRowDefaultText(row, patch.defaultText, nodes);
        }
        let next: InputDraftRow = { ...row, ...patch };
        if (patch.visible === false) {
          next.required = false;
        }
        if (patch.node !== undefined || patch.field !== undefined) {
          if (patch.node !== undefined && patch.field === undefined) {
            const targetNode = findNode(nodes, patch.node);
            const firstConst = targetNode?.fields.find((f) => !f.is_link);
            next.field = firstConst?.name ?? "";
          }
          next = syncRowAfterTargetChange(next, nodes);
        }
        return next;
      }),
    }));
  }

  resetInputDefault(uid: string): void {
    const nodes = this.state.detail?.nodes ?? [];
    this.updateDraft((draft) => ({
      ...draft,
      inputs: draft.inputs.map((row) =>
        row.uid === uid ? resetRowDefaultToOriginal(row, nodes) : row,
      ),
    }));
  }

  applyRemoteField(uid: string): void {
    const nodes = this.state.detail?.nodes ?? [];
    const row = this.state.draft?.inputs.find((item) => item.uid === uid);
    if (!row) return;
    const node = findNode(nodes, row.node);
    const remoteField = node?.remote?.fields?.[row.field];
    if (!remoteField) return;
    this.updateDraft((draft) => ({
      ...draft,
      inputs: draft.inputs.map((item) =>
        item.uid === uid ? applyRemoteFieldToRow(item, remoteField, nodes) : item,
      ),
    }));
    const expandedConstraints = new Set(this.state.expandedConstraintUids);
    expandedConstraints.add(uid);
    this.patch({ expandedConstraintUids: expandedConstraints });
    this.showToast(`已从远端同步参数 ${row.key || row.field} 的类型与约束`, "ok");
  }

  moveInputRow(uid: string, delta: -1 | 1): void {
    this.updateDraft((draft) => {
      const idx = draft.inputs.findIndex((row) => row.uid === uid);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= draft.inputs.length) return draft;
      const next = [...draft.inputs];
      const [moved] = next.splice(idx, 1);
      if (moved) next.splice(target, 0, moved);
      return { ...draft, inputs: next };
    });
  }

  removeInputRow(uid: string): void {
    const expanded = new Set(this.state.expandedInputUids);
    expanded.delete(uid);
    const constraints = new Set(this.state.expandedConstraintUids);
    constraints.delete(uid);
    this.updateDraft((draft) => ({
      ...draft,
      inputs: draft.inputs.filter((row) => row.uid !== uid),
    }));
    this.patch({
      expandedInputUids: expanded,
      expandedConstraintUids: constraints,
    });
  }

  addOutputRow(): void {
    if (!this.state.draft) return;
    const row = newOutputRow(this.state.draft.outputs.map((item) => item.key));
    this.updateDraft((draft) => ({ ...draft, outputs: [...draft.outputs, row] }));
  }

  addOutputFromNode(node: WorkflowNode): string {
    if (!this.state.draft) return "";
    const existing = this.state.draft.outputs.find(
      (row) => row.node === String(node.id),
    );
    if (existing) {
      this.patch({ activeTab: "form" });
      return existing.uid;
    }
    const row = buildOutputRowFromNode(
      node,
      this.state.draft.outputs.map((item) => item.key),
    );
    this.updateDraft((draft) => ({ ...draft, outputs: [...draft.outputs, row] }));
    this.patch({ activeTab: "form" });
    this.showToast(`已将节点 #${node.id} 设为输出 ${row.key}`, "ok");
    return row.uid;
  }

  updateOutputRow(
    uid: string,
    patch: Partial<Omit<OutputDraftRow, "uid">>,
  ): void {
    this.updateDraft((draft) => ({
      ...draft,
      outputs: draft.outputs.map((row) =>
        row.uid === uid
          ? {
              ...row,
              ...patch,
              ...(patch.type ? { type: patch.type as OutputType } : {}),
            }
          : row,
      ),
    }));
  }

  removeOutputRow(uid: string): void {
    this.updateDraft((draft) => ({
      ...draft,
      outputs: draft.outputs.filter((row) => row.uid !== uid),
    }));
  }

  addLoraRow(): void {
    if (!this.state.draft) return;
    const usedNodes = new Set(this.state.draft.loras.map((row) => String(row.node)));
    const candidate = (this.state.detail?.nodes ?? []).find(
      (node) => node.lora_supported && !usedNodes.has(String(node.id)),
    );
    const row = newLoraRow(
      this.state.draft.loras.map((item) => item.key),
      candidate ? String(candidate.id) : "",
    );
    this.updateDraft((draft) => ({ ...draft, loras: [...draft.loras, row] }));
  }

  updateLoraRow(uid: string, patch: Partial<Omit<LoraDraftRow, "uid">>): void {
    this.updateDraft((draft) => ({
      ...draft,
      loras: draft.loras.map((row) => (row.uid === uid ? { ...row, ...patch } : row)),
    }));
  }

  removeLoraRow(uid: string): void {
    this.updateDraft((draft) => ({
      ...draft,
      loras: draft.loras.filter((row) => row.uid !== uid),
    }));
  }

  setRawJsonText(text: string): void {
    let parseError: string | null = null;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        parseError = "工具契约顶层必须是 JSON 对象";
      }
    } catch (error) {
      parseError = errorMessage(error);
    }
    this.patch({
      rawJson: { text, dirty: true, parseError },
    });
  }

  formatRawJson(): boolean {
    try {
      const parsed = JSON.parse(this.state.rawJson.text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.patch({
          rawJson: { ...this.state.rawJson, parseError: "工具契约顶层必须是 JSON 对象" },
        });
        return false;
      }
      this.patch({
        rawJson: {
          text: formatJson(parsed),
          dirty: this.state.rawJson.dirty,
          parseError: null,
        },
      });
      return true;
    } catch (error) {
      this.patch({
        rawJson: { ...this.state.rawJson, parseError: errorMessage(error) },
      });
      this.showToast("JSON 语法有误，无法格式化", "err");
      return false;
    }
  }

  applyRawJson(): boolean {
    if (!this.state.selectedStem) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.state.rawJson.text);
    } catch (error) {
      const msg = errorMessage(error);
      this.patch({
        rawJson: { ...this.state.rawJson, parseError: msg },
      });
      this.showToast(`JSON 解析失败：${msg}`, "err");
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.patch({
        rawJson: { ...this.state.rawJson, parseError: "工具契约顶层必须是 JSON 对象" },
      });
      this.showToast("工具契约顶层必须是 JSON 对象", "err");
      return false;
    }
    const nodes = this.state.detail?.nodes ?? [];
    const nextDraft = contractToDraft(
      parsed as ContractData,
      this.state.selectedStem,
      nodes,
      this.state.draft,
    );
    const validUids = new Set(nextDraft.inputs.map((row) => row.uid));
    this.patch({
      draft: nextDraft,
      rawJson: {
        text: formatJson(draftToSafeContract(nextDraft)),
        dirty: false,
        parseError: null,
      },
      expandedInputUids: new Set(
        [...this.state.expandedInputUids].filter((uid) => validUids.has(uid)),
      ),
      expandedConstraintUids: new Set(
        [...this.state.expandedConstraintUids].filter((uid) => validUids.has(uid)),
      ),
    });
    this.scheduleLivePreview();
    return true;
  }

  scheduleLivePreview(): void {
    this.cancelPreviewTimer();
    const stem = this.state.selectedStem;
    if (!stem || !this.state.draft) return;
    const seq = this.previewSeq;
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      if (seq !== this.previewSeq || this.state.selectedStem !== stem) return;
      void this.runServerPreview(this.state.remoteState.kind === "available");
    }, this.previewDelayMs);
  }

  async runServerPreview(remote: boolean): Promise<void> {
    const stem = this.state.selectedStem;
    const draft = this.state.draft;
    if (!stem || !draft) return;

    const seq = ++this.previewSeq;
    let contract: ContractData;
    try {
      contract = draftToContract(draft);
    } catch {
      this.patch({ inspectPreview: null, serverErrors: [] });
      return;
    }

    try {
      const res = await this.bridge.apiPost<PreviewResponse>(ROUTES.PREVIEW, {
        stem,
        contract,
        remote,
      });
      if (seq !== this.previewSeq || this.state.selectedStem !== stem) return;
      this.patch({
        serverErrors: Array.isArray(res.errors) ? res.errors : [],
        inspectPreview: res.inspect_preview ?? null,
        ...(remote && !res.remote_available && res.remote_error
          ? { remoteState: { kind: "unreachable", error: res.remote_error } }
          : {}),
      });
    } catch (error) {
      if (seq !== this.previewSeq || this.state.selectedStem !== stem) return;
      this.patch({ inspectPreview: null });
      this.showToast(`实时校验请求失败：${errorMessage(error)}`, "warn");
    }
  }
}
