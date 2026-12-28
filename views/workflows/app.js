/**
 * 工作流与 LoRA 视图的交互逻辑：视图切换、状态管理、防抖校验与 API 通信。
 *
 * 所有后端请求经 AstrBot bridge 转发给 comfy_runner/entries/web.py；
 * HTML 拼接由 render.js 负责，状态转换与本地校验由 state.js 负责。
 */

import {
  REMOTE_TYPE_MAP,
  buildInputRowFromField,
  buildOutputRowFromNode,
  collectLocalDraftIssues,
  contractToDraft,
  draftSnapshot,
  draftToContract,
  draftToSafeObject,
  findOriginalFieldValue,
  formatDefaultEditable,
  isSameAsOriginal,
  loraItemSnapshot,
  mergeValidationItems,
  newInputRow,
  newLoraRow,
  newOutputRow,
  parseLoraCatalogItems,
  serializeLoraCatalogItems,
  supportsDefaultValue,
} from "./state.js";
import {
  renderLoraFilters,
  renderLoraList,
  renderLoraWorkspace,
  renderModal,
  renderStatusFilters,
  renderValidationStripHtml,
  renderWorkflowList,
  renderWorkspace as renderWorkspaceHtml,
} from "./render.js";

const LIST_ROUTE = "workflows";
const DETAIL_ROUTE = "workflow";
const UPLOAD_ROUTE = "workflow/upload";
const SAVE_ROUTE = "workflow/contract";
const PREVIEW_ROUTE = "workflow/preview";
const DELETE_ROUTE = "workflow/delete";
const LORAS_ROUTE = "loras";
const LORAS_DELETE_ROUTE = "loras/delete";

const STRUCTURAL_INPUT_FIELDS = new Set(["type", "node", "field", "visible"]);
const EMPTY_WORKSPACE_HTML = document.getElementById("workspace")?.innerHTML ?? "";

const bridge = window.AstrBotPluginView || window.AstrBotPluginPage;

const state = {
  activeView: "workflows",
  items: [],
  selectedStem: null,
  detail: null,
  draft: null,
  baselineSnapshot: "",
  filterText: "",
  statusFilter: "all",
  uiState: {
    activeTab: "form",
    confirmDelete: null,
    moreMenuOpen: false,
    nodeBrowserOpen: false,
    browserSearch: "",
    browserFilter: "tunable",
    browserShowLinks: false,
    validationExpanded: true,
    showRawSchema: false,
    remoteStatus: "idle",
    expandedInputs: new Set(),
    localIssues: [],
    errors: [],
    inspectPreview: null,
    isDirty: false,
    busy: false,
  },
  loras: {
    loaded: false,
    loading: false,
    saving: false,
    deleting: false,
    confirmDelete: null,
    remoteAvailable: true,
    remoteError: "",
    error: "",
    query: "",
    statusFilter: "all",
    selectedName: null,
    items: [],
    baselineMap: new Map(),
    baselineSnapshot: "",
  },
  modal: null,
  pendingAction: null,
};

const elements = {
  toast: document.getElementById("global-toast"),
  navWorkflows: document.getElementById("nav-workflows"),
  navLoras: document.getElementById("nav-loras"),
  navWorkflowsCount: document.getElementById("nav-workflows-count"),
  navLorasDirty: document.getElementById("nav-loras-dirty"),
  topbarActionsWorkflows: document.getElementById("topbar-actions-workflows"),
  topbarActionsLoras: document.getElementById("topbar-actions-loras"),
  viewWorkflows: document.getElementById("view-workflows"),
  viewLoras: document.getElementById("view-loras"),
  statusFilters: document.getElementById("status-filters"),
  searchInput: document.getElementById("search-input"),
  workflowList: document.getElementById("workflow-list"),
  workspace: document.getElementById("workspace"),
  uploadInput: document.getElementById("upload-input"),
  importButton: document.getElementById("btn-import"),
  checkRemoteButton: document.getElementById("btn-check-remote"),
  loraCleanMissingButton: document.getElementById("btn-lora-clean-missing"),
  loraRefreshButton: document.getElementById("btn-lora-refresh"),
  loraSaveButton: document.getElementById("btn-lora-save"),
  loraSearchInput: document.getElementById("lora-search-input"),
  loraStatusFilters: document.getElementById("lora-status-filters"),
  loraList: document.getElementById("lora-list"),
  loraWorkspace: document.getElementById("lora-workspace"),
  modalRoot: document.getElementById("modal-root"),
  dropOverlay: document.getElementById("drop-overlay"),
};

let toastTimer = null;
let previewTimer = null;
let dragCounter = 0;

function syncTheme() {
  const params = new URLSearchParams(window.location.search);
  const urlTheme = params.get("theme");
  if (urlTheme === "dark" || urlTheme === "light") {
    document.documentElement.dataset.theme = urlTheme;
    return;
  }
  if (!document.documentElement.dataset.theme) {
    const dark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }
}

function showToast(message, kind = "ok") {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast toast-${kind}`;
  elements.toast.hidden = false;
  toastTimer = setTimeout(() => {
    elements.toast.hidden = true;
  }, kind === "err" ? 6000 : 3200);
}

function showError(error) {
  showToast(error instanceof Error ? error.message : String(error), "err");
}

function isDirty() {
  if (!state.draft) return false;
  return draftSnapshot(state.draft) !== state.baselineSnapshot;
}

function lorasSnapshot(items) {
  return JSON.stringify(
    (items ?? []).map((item) => ({
      name: item.name,
      description: String(item.description ?? ""),
      triggerText: String(item.triggerText ?? ""),
      strengthText: String(item.strengthText ?? ""),
    })),
  );
}

function isLorasDirty() {
  if (!state.loras.loaded) return false;
  return lorasSnapshot(state.loras.items) !== state.loras.baselineSnapshot;
}

function syncDirtyState() {
  const dirty = isDirty();
  state.uiState.isDirty = dirty;
  const badge = document.getElementById("dirty-badge");
  if (badge) badge.hidden = !dirty;
  const revertBtn = document.getElementById("btn-revert");
  if (revertBtn) revertBtn.disabled = !dirty;
  renderList();
}

function syncLorasDirtyState() {
  const dirty = isLorasDirty();
  elements.navLorasDirty.hidden = !dirty;
  elements.loraSaveButton.disabled =
    !dirty || state.loras.loading || state.loras.saving || state.loras.deleting;
  elements.loraSaveButton.textContent = state.loras.saving ? "保存中..." : "保存更改";

  const missingCount = state.loras.remoteAvailable
    ? state.loras.items.filter((i) => !i.existsRemote).length
    : 0;
  elements.loraCleanMissingButton.hidden =
    !state.loras.loaded || !state.loras.remoteAvailable || missingCount === 0;
  elements.loraCleanMissingButton.disabled =
    state.loras.loading || state.loras.saving || state.loras.deleting;
  elements.loraCleanMissingButton.textContent = `清理远端缺失 (${missingCount})`;

  const selected = state.loras.items.find((i) => i.name === state.loras.selectedName);
  const baseline = selected ? state.loras.baselineMap.get(selected.name) : undefined;
  const itemDirty = selected && baseline !== undefined && loraItemSnapshot(selected) !== baseline;
  const itemBadge = document.getElementById("lora-item-dirty");
  if (itemBadge) itemBadge.hidden = !itemDirty;
  const resetBtn = document.getElementById("btn-lora-reset-item");
  if (resetBtn) resetBtn.disabled = !itemDirty;
  const deleteBtn = document.getElementById("btn-lora-delete-item");
  if (deleteBtn && selected) {
    const canDelete =
      !state.loras.remoteAvailable ||
      !selected.existsRemote ||
      Boolean(
        selected.description.trim() ||
          selected.triggerText.trim() ||
          selected.strengthText.trim(),
      );
    deleteBtn.disabled = !canDelete || state.loras.deleting;
  }

  renderLorasSidebar();
}

function switchMainView(view) {
  if (view !== "workflows" && view !== "loras") return;
  state.activeView = view;
  const isWorkflows = view === "workflows";
  elements.navWorkflows.classList.toggle("is-active", isWorkflows);
  elements.navWorkflows.setAttribute("aria-selected", String(isWorkflows));
  elements.navLoras.classList.toggle("is-active", !isWorkflows);
  elements.navLoras.setAttribute("aria-selected", String(!isWorkflows));
  elements.topbarActionsWorkflows.hidden = !isWorkflows;
  elements.topbarActionsLoras.hidden = isWorkflows;
  elements.viewWorkflows.hidden = !isWorkflows;
  elements.viewLoras.hidden = isWorkflows;

  if (!isWorkflows && !state.loras.loaded && !state.loras.loading) {
    loadLorasCatalogThenRemote();
  } else if (!isWorkflows) {
    renderLorasView();
  }
}

function renderTopbar() {
  elements.navWorkflowsCount.textContent = String(state.items.length);
  elements.statusFilters.innerHTML = renderStatusFilters(state.items, state.statusFilter);
}

function renderList() {
  const dirtyStem = state.uiState.isDirty ? state.selectedStem : null;
  elements.workflowList.innerHTML = renderWorkflowList(
    state.items,
    state.selectedStem,
    state.filterText,
    state.statusFilter,
    dirtyStem,
  );
}

function renderWorkspace(options = {}) {
  if (!state.detail || !state.draft) {
    elements.workspace.innerHTML = EMPTY_WORKSPACE_HTML;
    return;
  }
  const mainEl = elements.workspace.querySelector(".ws-main");
  const browserEl = elements.workspace.querySelector(".browser-list");
  const mainScroll = mainEl ? mainEl.scrollTop : 0;
  const browserScroll = browserEl ? browserEl.scrollTop : 0;

  state.uiState.isDirty = isDirty();
  state.uiState.localIssues = collectLocalDraftIssues(state.draft, state.detail.nodes);
  elements.workspace.innerHTML = renderWorkspaceHtml(state.detail, state.draft, state.uiState);

  elements.workspace.scrollTop = 0;
  if (!options.resetScroll) {
    const nextMain = elements.workspace.querySelector(".ws-main");
    if (nextMain) nextMain.scrollTop = mainScroll;
    const nextBrowser = elements.workspace.querySelector(".browser-list");
    if (nextBrowser) nextBrowser.scrollTop = browserScroll;
  }
}

function refreshValidationStripInPlace() {
  state.uiState.localIssues = collectLocalDraftIssues(state.draft, state.detail?.nodes);
  const current = document.getElementById("validation-strip");
  if (!current) return;
  const wrapper = document.createElement("div");
  wrapper.innerHTML = renderValidationStripHtml(state.uiState);
  if (wrapper.firstElementChild) {
    current.replaceWith(wrapper.firstElementChild);
  }
}

function renderLorasSidebar() {
  elements.loraStatusFilters.innerHTML = renderLoraFilters(
    state.loras.items,
    state.loras.statusFilter,
    state.loras.remoteAvailable,
  );
  elements.loraList.innerHTML = renderLoraList(state.loras);
}

function renderLorasView() {
  renderLorasSidebar();
  elements.loraWorkspace.innerHTML = renderLoraWorkspace(state.loras);
  syncLorasDirtyState();
}

function renderModalLayer() {
  if (!state.modal) {
    elements.modalRoot.hidden = true;
    elements.modalRoot.innerHTML = "";
    return;
  }
  elements.modalRoot.innerHTML = renderModal(state.modal);
  elements.modalRoot.hidden = false;
}

function clearSelection() {
  state.selectedStem = null;
  state.detail = null;
  state.draft = null;
  state.baselineSnapshot = "";
  state.uiState.confirmDelete = null;
  state.uiState.moreMenuOpen = false;
  state.uiState.errors = [];
  state.uiState.localIssues = [];
  state.uiState.inspectPreview = null;
  state.uiState.isDirty = false;
  state.uiState.expandedInputs = new Set();
  renderList();
  renderWorkspace({ resetScroll: true });
}

async function loadWorkflows(options = {}) {
  const params = {};
  if (options.remote) params.remote = "true";
  if (options.refresh) params.refresh = "true";
  const data = await bridge.apiGet(LIST_ROUTE, params);
  state.items = Array.isArray(data.items) ? data.items : [];
  renderTopbar();

  const stillListed =
    state.selectedStem !== null &&
    state.items.some((item) => item.stem === state.selectedStem);
  if (state.selectedStem !== null && !stillListed) {
    clearSelection();
  } else {
    renderList();
  }
  return data;
}

async function selectWorkflow(stem, options = {}) {
  if (!stem) return;
  const remote = Boolean(options.remote);
  state.uiState.remoteStatus = remote ? "loading" : "idle";
  const params = { stem };
  if (remote) params.remote = "true";
  if (options.refresh) params.refresh = "true";
  const detail = await bridge.apiGet(DETAIL_ROUTE, params);
  state.uiState.remoteStatus = remote ? "done" : "idle";
  applyDetail(detail, { resetUi: true });
}

function applyDetail(detail, options = {}) {
  state.selectedStem = detail.stem ?? state.selectedStem;
  state.detail = detail;
  state.draft = contractToDraft(detail.contract, state.selectedStem, detail.nodes);
  state.baselineSnapshot = draftSnapshot(state.draft);
  state.uiState.confirmDelete = null;
  state.uiState.moreMenuOpen = false;
  state.uiState.errors = Array.isArray(detail.errors) ? detail.errors : [];
  state.uiState.inspectPreview = detail.inspect_preview ?? null;
  if (options.resetUi) {
    state.uiState.expandedInputs = new Set(
      !detail.has_contract && state.draft.inputs.length <= 2
        ? state.draft.inputs.map((_, idx) => idx)
        : [],
    );
  }
  renderList();
  renderWorkspace({ resetScroll: Boolean(options.resetUi) });
}

function guardUnsaved(action) {
  if (!isDirty()) {
    action();
    return;
  }
  state.pendingAction = action;
  state.modal = { kind: "unsaved", stem: state.selectedStem };
  renderModalLayer();
}

async function checkRemoteCurrent() {
  if (!state.selectedStem) return;
  const draftBackup = state.draft;
  const baselineBackup = state.baselineSnapshot;
  const wasDirty = isDirty();
  state.uiState.remoteStatus = "loading";
  renderWorkspace();
  const fresh = await bridge.apiGet(DETAIL_ROUTE, {
    stem: state.selectedStem,
    remote: "true",
    refresh: "true",
  });
  state.uiState.remoteStatus = "done";
  state.detail = {
    ...state.detail,
    nodes: Array.isArray(fresh.nodes) ? fresh.nodes : [],
    has_workflow: fresh.has_workflow,
    has_contract: fresh.has_contract,
  };
  if (wasDirty) {
    state.draft = draftBackup;
    state.baselineSnapshot = baselineBackup;
    await runServerPreview(true);
  } else {
    state.uiState.errors = Array.isArray(fresh.errors) ? fresh.errors : [];
    state.uiState.inspectPreview = fresh.inspect_preview ?? null;
  }
  renderWorkspace();
  const unreachable = (state.detail.nodes ?? []).every((n) => n.remote?.error);
  if (state.detail.nodes?.length && unreachable) {
    showToast("ComfyUI 离线或节点定义不可达，当前保留本地校验", "warn");
  } else {
    showToast("已完成 ComfyUI 远端节点定义核对", "ok");
  }
}

async function uploadWorkflow(file) {
  const detail = await bridge.upload(UPLOAD_ROUTE, file);
  await loadWorkflows();
  applyDetail(detail, { resetUi: true });
  showToast(`已导入工作流 ${detail.stem}`, "ok");
}

async function checkAllRemote() {
  elements.checkRemoteButton.disabled = true;
  try {
    await loadWorkflows({ remote: true, refresh: true });
    const total = state.items.length;
    const failed = state.items.filter((item) => !item.ok).length;
    showToast(
      `全部远端核对完成：${total} 个工作流，${failed} 个存在问题`,
      failed ? "warn" : "ok",
    );
    const selected = state.items.find((item) => item.stem === state.selectedStem);
    if (selected && !isDirty()) {
      state.uiState.errors = Array.isArray(selected.errors) ? selected.errors : [];
      renderWorkspace();
    }
  } finally {
    elements.checkRemoteButton.disabled = false;
  }
}

async function saveContract() {
  if (!state.draft || !state.selectedStem) return;
  const contract = draftToContract(state.draft);
  const detail = await bridge.apiPost(SAVE_ROUTE, {
    stem: state.selectedStem,
    contract,
  });
  await loadWorkflows();
  applyDetail(detail);
  showToast("工具契约已保存并热刷新生效", "ok");
}

function scheduleLivePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    runServerPreview(false).catch(() => {});
  }, 260);
}

async function runServerPreview(remote) {
  if (!state.draft || !state.selectedStem) return;
  let contract;
  try {
    contract = draftToContract(state.draft);
  } catch {
    state.uiState.inspectPreview = null;
    refreshValidationStripInPlace();
    return;
  }
  const result = await bridge.apiPost(PREVIEW_ROUTE, {
    stem: state.selectedStem,
    contract,
    remote,
  });
  state.uiState.errors = Array.isArray(result.errors) ? result.errors : [];
  state.uiState.inspectPreview = result.inspect_preview ?? null;
  refreshValidationStripInPlace();
}

async function deleteSelection() {
  const scope = state.uiState.confirmDelete;
  if (scope !== "contract" && scope !== "all") return;
  const result = await bridge.apiPost(DELETE_ROUTE, {
    stem: state.selectedStem,
    scope,
  });
  state.uiState.confirmDelete = null;
  await loadWorkflows();
  if (state.selectedStem === result.stem) {
    await selectWorkflow(result.stem);
  }
  showToast(
    scope === "all"
      ? `已删除工作流 ${result.stem}`
      : `已删除工具契约 ${result.stem}`,
    "ok",
  );
}

async function loadLorasCatalog(options = {}) {
  const remote = Boolean(options.remote);
  state.loras.loading = true;
  state.loras.error = "";
  state.loras.confirmDelete = null;
  renderLorasView();
  try {
    const data = await bridge.apiGet(LORAS_ROUTE, {
      remote: remote ? "true" : "false",
    });
    const items = parseLoraCatalogItems(data.items);
    state.loras.loaded = true;
    state.loras.loading = false;
    state.loras.remoteAvailable = Boolean(data.remote_available);
    state.loras.remoteError = String(data.remote_error ?? "");
    state.loras.items = items;
    state.loras.baselineMap = new Map(items.map((item) => [item.name, loraItemSnapshot(item)]));
    state.loras.baselineSnapshot = lorasSnapshot(items);
    if (!items.some((item) => item.name === state.loras.selectedName)) {
      state.loras.selectedName = items[0]?.name ?? null;
    }
    renderLorasView();
  } catch (err) {
    state.loras.loading = false;
    state.loras.error = err instanceof Error ? err.message : "加载 LoRA 元数据失败";
    renderLorasView();
  }
}

async function loadLorasCatalogThenRemote() {
  await loadLorasCatalog({ remote: false });
  if (state.loras.loaded && !isLorasDirty()) {
    await loadLorasCatalog({ remote: true });
  }
}

async function saveLorasCatalog() {
  if (!state.loras.loaded || state.loras.saving) return;
  const serialized = serializeLoraCatalogItems(state.loras.items);
  if (serialized.error) {
    state.loras.error = serialized.error;
    renderLorasView();
    showToast(serialized.error, "err");
    return;
  }
  state.loras.error = "";
  state.loras.saving = true;
  syncLorasDirtyState();
  try {
    await bridge.apiPost(LORAS_ROUTE, { items: serialized.items });
    state.loras.saving = false;
    state.loras.baselineMap = new Map(
      state.loras.items.map((item) => [item.name, loraItemSnapshot(item)]),
    );
    state.loras.baselineSnapshot = lorasSnapshot(state.loras.items);
    renderLorasView();
    showToast("LoRA 元数据已保存", "ok");
  } catch (err) {
    state.loras.saving = false;
    state.loras.error = err instanceof Error ? err.message : "保存 LoRA 元数据失败";
    renderLorasView();
    showError(err);
  }
}

function resetSelectedLoraItem() {
  const item = state.loras.items.find((entry) => entry.name === state.loras.selectedName);
  const raw = item ? state.loras.baselineMap.get(item.name) : null;
  if (!item || !raw) return;
  const parsed = JSON.parse(raw);
  item.description = parsed.description ?? "";
  item.triggerText = parsed.triggerText ?? "";
  item.strengthText = parsed.strengthText ?? "";
  renderLorasView();
}

async function confirmDeleteLoras() {
  const pending = state.loras.confirmDelete;
  if (!pending || state.loras.deleting) return;
  const names =
    pending.mode === "missing"
      ? pending.names
      : pending.name
        ? [pending.name]
        : [];
  if (names.length === 0) return;

  state.loras.deleting = true;
  state.loras.error = "";
  renderLorasView();
  try {
    await bridge.apiPost(LORAS_DELETE_ROUTE, { names });
    const targetSet = new Set(names);
    const nextItems = [];
    for (const entry of state.loras.items) {
      if (!targetSet.has(entry.name)) {
        nextItems.push(entry);
        continue;
      }
      if (!state.loras.remoteAvailable || !entry.existsRemote) {
        state.loras.baselineMap.delete(entry.name);
        continue;
      }
      entry.description = "";
      entry.triggerText = "";
      entry.strengthText = "";
      state.loras.baselineMap.set(entry.name, loraItemSnapshot(entry));
      nextItems.push(entry);
    }
    state.loras.items = nextItems;
    state.loras.baselineSnapshot = lorasSnapshot(nextItems);
    if (!nextItems.some((entry) => entry.name === state.loras.selectedName)) {
      state.loras.selectedName = nextItems[0]?.name ?? null;
    }
    state.loras.confirmDelete = null;
    state.loras.deleting = false;
    renderLorasView();
    if (pending.mode === "missing") {
      showToast(`已清理 ${names.length} 条远端缺失的 LoRA 元数据`, "ok");
    } else if (pending.existsRemote) {
      showToast(`已清空 ${pending.name} 的元数据`, "ok");
    } else {
      showToast(`已删除 ${pending.name} 的悬空记录`, "ok");
    }
  } catch (err) {
    state.loras.deleting = false;
    state.loras.error = err instanceof Error ? err.message : "删除 LoRA 元数据失败";
    renderLorasView();
    showError(err);
  }
}

async function runTask(task, options = {}) {
  if (state.uiState.busy) return;
  state.uiState.busy = true;
  try {
    await task();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.showErrors) {
      state.uiState.errors = message.split("\n").filter(Boolean);
      renderWorkspace();
    }
    showError(error);
  } finally {
    state.uiState.busy = false;
  }
}

function findNode(nodeId) {
  const nodes = Array.isArray(state.detail?.nodes) ? state.detail.nodes : [];
  return nodes.find((node) => String(node.id) === String(nodeId)) ?? null;
}

function firstTunableFieldName(nodeId) {
  const node = findNode(nodeId);
  const fields = Array.isArray(node?.fields) ? node.fields : [];
  const nonLink = fields.find((f) => !f.is_link);
  return nonLink ? nonLink.name : fields[0]?.name ?? "";
}

function remoteFieldOf(row) {
  if (!row) return null;
  const node = findNode(row.node);
  return node?.remote?.fields?.[row.field] ?? null;
}

function applyRemoteField(index) {
  const row = state.draft.inputs[index];
  const remote = remoteFieldOf(row);
  if (!row || !remote) return;
  const mapped = REMOTE_TYPE_MAP[String(remote.suggested_type ?? "").toUpperCase()];
  if (mapped) row.type = mapped;
  if (Array.isArray(remote.enum) && remote.enum.length > 0) {
    row.enumText = remote.enum.map((value) => String(value)).join("\n");
  }
  if (row.type === "integer" || row.type === "number") {
    row.minimum = limitText(remote.minimum);
    row.maximum = limitText(remote.maximum);
  }
  renderWorkspace();
  syncDirtyState();
  scheduleLivePreview();
  showToast("已同步远端节点约束", "ok");
}

function limitText(value) {
  return value === null || value === undefined ? "" : String(value);
}

function addInputFromNodeBrowser(nodeId, fieldName) {
  const node = findNode(nodeId);
  const field = (node?.fields ?? []).find((f) => f.name === fieldName);
  if (!node || !field || field.is_link) return;
  const row = buildInputRowFromField(node, field, state.draft.inputs);
  const index = state.draft.inputs.length;
  state.draft.inputs.push(row);
  state.uiState.activeTab = "form";
  state.uiState.expandedInputs.add(index);
  renderWorkspace();
  syncDirtyState();
  scheduleLivePreview();
  focusElement(`#input-${index}-description`);
}

function addOutputFromNodeBrowser(nodeId) {
  const node = findNode(nodeId);
  if (!node) return;
  const row = buildOutputRowFromNode(node, state.draft.outputs);
  const index = state.draft.outputs.length;
  state.draft.outputs.push(row);
  state.uiState.activeTab = "form";
  renderWorkspace();
  syncDirtyState();
  scheduleLivePreview();
  focusElement(`#output-${index}-key`);
}

function focusElement(selector) {
  requestAnimationFrame(() => {
    const el = document.querySelector(selector);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.focus();
  });
}

function focusIssueTarget(issueIndex) {
  const items = mergeValidationItems(state.uiState.localIssues, state.uiState.errors);
  const target = items[issueIndex]?.target;
  if (!target) return;

  state.uiState.activeTab = "form";
  if (target.kind === "basic") {
    renderWorkspace();
    focusElement(`#contract-${target.field}`);
    return;
  }
  if (target.kind === "input" || target.kind === "inputKey") {
    const index =
      target.kind === "input"
        ? target.index
        : state.draft.inputs.findIndex((r) => r.key === target.key);
    if (index < 0) return;
    state.uiState.expandedInputs.add(index);
    renderWorkspace();
    const fieldId = target.field ? `#input-${index}-${target.field}` : `#input-${index}-key`;
    focusElement(fieldId);
    return;
  }
  if (target.kind === "output" || target.kind === "outputKey") {
    const index =
      target.kind === "output"
        ? target.index
        : state.draft.outputs.findIndex((r) => r.key === target.key);
    if (index < 0) {
      renderWorkspace();
      return;
    }
    renderWorkspace();
    const fieldId = target.field ? `#output-${index}-${target.field}` : `#output-${index}-key`;
    focusElement(fieldId);
    return;
  }
  if (target.kind === "lora" || target.kind === "loraKey") {
    const index =
      target.kind === "lora"
        ? target.index
        : (state.draft.loras ?? []).findIndex((r) => r.key === target.key);
    renderWorkspace();
    if (index < 0) return;
    const fieldId = target.field ? `#lora-${index}-${target.field}` : `#lora-${index}-key`;
    focusElement(fieldId);
  }
}

function toggleInputExpanded(index) {
  if (state.uiState.expandedInputs.has(index)) {
    state.uiState.expandedInputs.delete(index);
  } else {
    state.uiState.expandedInputs.add(index);
  }
  renderWorkspace();
}

function moveInputRow(index, delta) {
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= state.draft.inputs.length) return;
  const list = state.draft.inputs;
  [list[index], list[nextIndex]] = [list[nextIndex], list[index]];
  const nextExpanded = new Set();
  for (const idx of state.uiState.expandedInputs) {
    if (idx === index) nextExpanded.add(nextIndex);
    else if (idx === nextIndex) nextExpanded.add(index);
    else nextExpanded.add(idx);
  }
  state.uiState.expandedInputs = nextExpanded;
  renderWorkspace();
  syncDirtyState();
}

function removeInputRow(index) {
  state.draft.inputs.splice(index, 1);
  const nextExpanded = new Set();
  for (const idx of state.uiState.expandedInputs) {
    if (idx < index) nextExpanded.add(idx);
    else if (idx > index) nextExpanded.add(idx - 1);
  }
  state.uiState.expandedInputs = nextExpanded;
  renderWorkspace();
  syncDirtyState();
  scheduleLivePreview();
}

function switchTab(tab) {
  if (!tab || tab === state.uiState.activeTab) return;
  state.uiState.activeTab = tab;
  renderWorkspace();
}

function applyJsonFromEditor() {
  const editor = document.getElementById("raw-json-editor");
  if (!editor) return;
  try {
    const parsed = JSON.parse(editor.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("契约 JSON 必须是一个对象");
    }
    state.draft = contractToDraft(parsed, state.selectedStem, state.detail?.nodes ?? []);
    state.uiState.activeTab = "form";
    renderWorkspace();
    syncDirtyState();
    scheduleLivePreview();
    showToast("已把 JSON 应用到表单，保存后生效", "ok");
  } catch (error) {
    showError(error);
  }
}

function formatJsonInEditor() {
  const editor = document.getElementById("raw-json-editor");
  if (!editor) return;
  try {
    const parsed = JSON.parse(editor.value);
    editor.value = JSON.stringify(parsed, null, 2);
  } catch (error) {
    showError(error);
  }
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "ok");
  } catch {
    showToast("浏览器剪贴板写入失败，请手动复制", "warn");
  }
}

function exportContractFile() {
  const safe = draftToSafeObject(state.draft);
  const blob = new Blob([JSON.stringify(safe.contract, null, 2) + "\n"], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${state.selectedStem}.tool.json`;
  link.click();
  URL.revokeObjectURL(url);
  showToast(`已导出 ${state.selectedStem}.tool.json`, "ok");
}

function revertDraft() {
  if (!state.detail) return;
  state.draft = contractToDraft(state.detail.contract, state.selectedStem, state.detail.nodes);
  state.baselineSnapshot = draftSnapshot(state.draft);
  state.uiState.errors = Array.isArray(state.detail.errors) ? state.detail.errors : [];
  state.uiState.inspectPreview = state.detail.inspect_preview ?? null;
  renderWorkspace();
  syncDirtyState();
  showToast("已还原为上次保存的状态", "ok");
}

function updateBasics(field, target) {
  if (!state.draft) return;
  if (field === "model_visible") {
    state.draft.model_visible = target.checked;
    syncDirtyState();
    scheduleLivePreview();
    return;
  }
  if (field === "name" || field === "description") {
    state.draft[field] = target.value;
    syncDirtyState();
    refreshValidationStripInPlace();
    scheduleLivePreview();
  }
}

function syncDefaultIndicatorInPlace(rowEl, row) {
  const wrap = rowEl.querySelector("[data-default-wrap]");
  if (!wrap) return;
  const orig = findOriginalFieldValue(state.detail?.nodes, row.node, row.field);
  const statusEl = wrap.querySelector("[data-default-status]");
  if (statusEl) {
    statusEl.className = row.hasDefault ? "tag tag-override" : "muted-text";
    statusEl.textContent = row.hasDefault
      ? "已覆盖原值"
      : orig.exists
        ? "当前为工作流原值"
        : "未设置默认值";
  }
  const resetBtn = wrap.querySelector('[data-action="reset-input-default"]');
  if (resetBtn) resetBtn.hidden = !row.hasDefault;

  const summaryVal = rowEl.querySelector(".param-orig");
  if (summaryVal && supportsDefaultValue(row.type)) {
    const text = row.type === "string" ? JSON.stringify(row.defaultText) : String(row.defaultText);
    summaryVal.textContent = text;
    summaryVal.classList.toggle("is-override", row.hasDefault);
  }
}

function syncRowDefaultFromOriginal(row) {
  if (!supportsDefaultValue(row.type)) {
    row.hasDefault = false;
    row.defaultText = "";
    return;
  }
  const orig = findOriginalFieldValue(state.detail?.nodes, row.node, row.field);
  row.hasDefault = false;
  row.defaultText = orig.exists ? formatDefaultEditable(orig.value, row.type) : "";
}

function resetInputDefault(index) {
  const row = state.draft?.inputs?.[index];
  if (!row) return;
  syncRowDefaultFromOriginal(row);
  renderWorkspace();
  syncDirtyState();
  scheduleLivePreview();
}

function updateInputRow(index, field, target) {
  const row = state.draft?.inputs?.[index];
  if (!row || !field) return;
  if (field === "visible" || field === "required") {
    row[field] = target.checked;
    if (field === "visible" && !target.checked) row.required = false;
  } else if (field === "node") {
    row.node = target.value;
    row.field = firstTunableFieldName(target.value);
    if (!row.hasDefault) syncRowDefaultFromOriginal(row);
  } else if (field === "field") {
    row.field = target.value;
    if (!row.hasDefault) syncRowDefaultFromOriginal(row);
  } else if (field === "type") {
    row.type = target.value;
    if (!supportsDefaultValue(row.type) || !row.hasDefault) {
      syncRowDefaultFromOriginal(row);
    }
  } else if (field === "defaultText") {
    row.defaultText = target.value;
    const orig = findOriginalFieldValue(state.detail?.nodes, row.node, row.field);
    row.hasDefault = !(orig.exists && isSameAsOriginal(row.defaultText, orig.value, row.type));
    const rowEl = target.closest("[data-input-index]");
    if (rowEl) syncDefaultIndicatorInPlace(rowEl, row);
    syncDirtyState();
    refreshValidationStripInPlace();
    scheduleLivePreview();
    return;
  } else {
    row[field] = target.value;
  }

  if (STRUCTURAL_INPUT_FIELDS.has(field)) {
    renderWorkspace();
  } else {
    refreshValidationStripInPlace();
  }
  syncDirtyState();
  scheduleLivePreview();
}

function updateOutputRow(index, field, target) {
  const row = state.draft?.outputs?.[index];
  if (!row || !field) return;
  row[field] = target.value;
  if (field === "field") {
    const rowEl = target.closest("[data-output-index]");
    if (rowEl) {
      for (const chip of rowEl.querySelectorAll(".preset-chip")) {
        chip.classList.toggle("is-active", chip.dataset.value === row.field);
      }
    }
  }
  syncDirtyState();
  refreshValidationStripInPlace();
  scheduleLivePreview();
}

function updateLoraRow(index, field, target) {
  const row = state.draft?.loras?.[index];
  if (!row || !field) return;
  row[field] = target.value;
  syncDirtyState();
  refreshValidationStripInPlace();
  scheduleLivePreview();
}

function handleWorkspaceClick(event) {
  const actionEl = event.target.closest("[data-action]");
  if (!actionEl) return;
  const action = actionEl.dataset.action;

  if (action === "toggle-more-menu") {
    event.stopPropagation();
    state.uiState.moreMenuOpen = !state.uiState.moreMenuOpen;
    renderWorkspace();
    return;
  }

  if (action === "check-remote") {
    runTask(checkRemoteCurrent, { showErrors: true });
    return;
  }
  if (action === "save-contract") {
    runTask(saveContract, { showErrors: true });
    return;
  }
  if (action === "revert-draft") {
    revertDraft();
    return;
  }
  if (action === "copy-contract") {
    state.uiState.moreMenuOpen = false;
    const safe = draftToSafeObject(state.draft);
    copyText(JSON.stringify(safe.contract, null, 2), "已复制契约 JSON");
    renderWorkspace();
    return;
  }
  if (action === "export-contract") {
    state.uiState.moreMenuOpen = false;
    exportContractFile();
    renderWorkspace();
    return;
  }
  if (action === "open-delete-workflow") {
    state.uiState.moreMenuOpen = false;
    if (state.detail?.has_workflow && state.detail?.has_contract) {
      state.uiState.confirmDelete = "choose";
    } else if (state.detail?.has_workflow) {
      state.uiState.confirmDelete = "all";
    } else if (state.detail?.has_contract) {
      state.uiState.confirmDelete = "contract";
    }
    renderWorkspace();
    return;
  }
  if (action === "delete-contract") {
    state.uiState.moreMenuOpen = false;
    state.uiState.confirmDelete = "contract";
    renderWorkspace();
    return;
  }
  if (action === "delete-workflow") {
    state.uiState.moreMenuOpen = false;
    state.uiState.confirmDelete = "all";
    renderWorkspace();
    return;
  }
  if (action === "confirm-delete") {
    runTask(deleteSelection);
    return;
  }
  if (action === "cancel-delete") {
    state.uiState.confirmDelete = null;
    renderWorkspace();
    return;
  }
  if (action === "toggle-validation") {
    state.uiState.validationExpanded = state.uiState.validationExpanded === false;
    renderWorkspace();
    return;
  }
  if (action === "focus-issue") {
    focusIssueTarget(Number(actionEl.dataset.issueIndex));
    return;
  }
  if (action === "switch-tab") {
    switchTab(actionEl.dataset.tab);
    return;
  }
  if (action === "toggle-node-browser") {
    state.uiState.nodeBrowserOpen = !state.uiState.nodeBrowserOpen;
    renderWorkspace();
    return;
  }
  if (action === "close-node-browser") {
    state.uiState.nodeBrowserOpen = false;
    renderWorkspace();
    return;
  }
  if (action === "browser-filter") {
    state.uiState.browserFilter = actionEl.dataset.filter ?? "tunable";
    renderWorkspace();
    return;
  }
  if (action === "browser-add-input") {
    addInputFromNodeBrowser(actionEl.dataset.nodeId, actionEl.dataset.fieldName);
    return;
  }
  if (action === "browser-add-output") {
    addOutputFromNodeBrowser(actionEl.dataset.nodeId);
    return;
  }
  if (action === "jump-input") {
    const idx = Number(actionEl.dataset.inputIndex);
    state.uiState.activeTab = "form";
    state.uiState.expandedInputs.add(idx);
    renderWorkspace();
    focusElement(`#input-${idx}-key`);
    return;
  }
  if (action === "expand-all-inputs") {
    state.uiState.expandedInputs = new Set(state.draft.inputs.map((_, idx) => idx));
    renderWorkspace();
    return;
  }
  if (action === "collapse-all-inputs") {
    state.uiState.expandedInputs = new Set();
    renderWorkspace();
    return;
  }
  if (action === "add-input") {
    const index = state.draft.inputs.length;
    state.draft.inputs.push(newInputRow());
    state.uiState.expandedInputs.add(index);
    renderWorkspace();
    syncDirtyState();
    focusElement(`#input-${index}-key`);
    return;
  }
  if (action === "toggle-input") {
    if (event.target.closest("button")) return;
    const rowEl = actionEl.closest("[data-input-index]");
    if (rowEl) toggleInputExpanded(Number(rowEl.dataset.inputIndex));
    return;
  }
  if (action === "move-input-up") {
    const rowEl = actionEl.closest("[data-input-index]");
    if (rowEl) moveInputRow(Number(rowEl.dataset.inputIndex), -1);
    return;
  }
  if (action === "move-input-down") {
    const rowEl = actionEl.closest("[data-input-index]");
    if (rowEl) moveInputRow(Number(rowEl.dataset.inputIndex), 1);
    return;
  }
  if (action === "remove-input") {
    const rowEl = actionEl.closest("[data-input-index]");
    if (rowEl) removeInputRow(Number(rowEl.dataset.inputIndex));
    return;
  }
  if (action === "reset-input-default") {
    const rowEl = actionEl.closest("[data-input-index]");
    if (rowEl) resetInputDefault(Number(rowEl.dataset.inputIndex));
    return;
  }
  if (action === "apply-remote-field") {
    const rowEl = actionEl.closest("[data-input-index]");
    if (rowEl) applyRemoteField(Number(rowEl.dataset.inputIndex));
    return;
  }
  if (action === "add-lora") {
    const supported = (state.detail?.nodes ?? []).filter((node) => node.lora_supported);
    const usedNodes = new Set((state.draft.loras ?? []).map((row) => row.node));
    const freeNode = supported.find((node) => !usedNodes.has(node.id));
    const index = (state.draft.loras ?? []).length;
    if (!Array.isArray(state.draft.loras)) state.draft.loras = [];
    state.draft.loras.push(newLoraRow(freeNode?.id ?? ""));
    renderWorkspace();
    syncDirtyState();
    focusElement(`#lora-${index}-key`);
    return;
  }
  if (action === "remove-lora") {
    const rowEl = actionEl.closest("[data-lora-index]");
    if (!rowEl) return;
    state.draft.loras.splice(Number(rowEl.dataset.loraIndex), 1);
    renderWorkspace();
    syncDirtyState();
    scheduleLivePreview();
    return;
  }
  if (action === "add-output") {
    const index = state.draft.outputs.length;
    state.draft.outputs.push(newOutputRow());
    renderWorkspace();
    syncDirtyState();
    focusElement(`#output-${index}-key`);
    return;
  }
  if (action === "remove-output") {
    const rowEl = actionEl.closest("[data-output-index]");
    if (!rowEl) return;
    state.draft.outputs.splice(Number(rowEl.dataset.outputIndex), 1);
    renderWorkspace();
    syncDirtyState();
    scheduleLivePreview();
    return;
  }
  if (action === "set-output-field") {
    const rowEl = actionEl.closest("[data-output-index]");
    if (!rowEl) return;
    const index = Number(rowEl.dataset.outputIndex);
    const row = state.draft.outputs[index];
    if (!row) return;
    row.field = actionEl.dataset.value ?? "";
    renderWorkspace();
    syncDirtyState();
    scheduleLivePreview();
    return;
  }
  if (action === "copy-schema") {
    const obj = state.uiState.inspectPreview ?? draftToSafeObject(state.draft).contract;
    copyText(JSON.stringify(obj, null, 2), "已复制模型公开 Schema");
    return;
  }
  if (action === "toggle-raw-schema") {
    state.uiState.showRawSchema = !state.uiState.showRawSchema;
    renderWorkspace();
    return;
  }
  if (action === "format-json") {
    formatJsonInEditor();
    return;
  }
  if (action === "apply-json") {
    applyJsonFromEditor();
  }
}

function handleWorkspaceFieldEvent(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  if (target.dataset.browserSearch) {
    state.uiState.browserSearch = target.value;
    renderWorkspace();
    const next = elements.workspace.querySelector("[data-browser-search]");
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
    return;
  }
  if (target.dataset.browserLinks) {
    state.uiState.browserShowLinks = target.checked;
    renderWorkspace();
    return;
  }

  const basicField = target.dataset.basicField;
  if (basicField) {
    updateBasics(basicField, target);
    return;
  }

  const inputField = target.dataset.inputField;
  if (inputField) {
    const rowEl = target.closest("[data-input-index]");
    if (rowEl) updateInputRow(Number(rowEl.dataset.inputIndex), inputField, target);
    return;
  }

  const outputField = target.dataset.outputField;
  if (outputField) {
    const rowEl = target.closest("[data-output-index]");
    if (rowEl) updateOutputRow(Number(rowEl.dataset.outputIndex), outputField, target);
    return;
  }

  const loraField = target.dataset.loraField;
  if (loraField) {
    const rowEl = target.closest("[data-lora-index]");
    if (rowEl) updateLoraRow(Number(rowEl.dataset.loraIndex), loraField, target);
  }
}

function handleLoraWorkspaceInput(event) {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
  const field = target.dataset.loraDetailField;
  if (!field) return;
  const item = state.loras.items.find((entry) => entry.name === state.loras.selectedName);
  if (!item) return;
  item[field] = target.value;
  syncLorasDirtyState();
}

function handleLoraWorkspaceClick(event) {
  const actionEl = event.target.closest("[data-lora-action]");
  if (!actionEl) return;
  const action = actionEl.dataset.loraAction;
  if (action === "reset-item") {
    resetSelectedLoraItem();
    return;
  }
  if (action === "delete-item") {
    const item = state.loras.items.find((entry) => entry.name === state.loras.selectedName);
    if (!item) return;
    state.loras.confirmDelete = {
      mode: "single",
      name: item.name,
      existsRemote: item.existsRemote,
    };
    renderLorasView();
    return;
  }
  if (action === "confirm-lora-delete") {
    confirmDeleteLoras();
    return;
  }
  if (action === "cancel-lora-delete") {
    state.loras.confirmDelete = null;
    renderLorasView();
  }
}

function openImportModal(mode = "file") {
  state.modal = { kind: "import", mode, stem: "", jsonText: "", error: "" };
  renderModalLayer();
}

async function submitPastedWorkflow() {
  const stemInput = document.getElementById("paste-stem");
  const jsonInput = document.getElementById("paste-json");
  const stem = String(stemInput?.value ?? "").trim();
  const jsonText = String(jsonInput?.value ?? "").trim();
  if (!stem) {
    state.modal.error = "请填写工作流名称";
    renderModalLayer();
    return;
  }
  if (!jsonText) {
    state.modal.error = "请粘贴工作流 JSON 内容";
    renderModalLayer();
    return;
  }
  try {
    JSON.parse(jsonText);
  } catch (err) {
    state.modal.stem = stem;
    state.modal.jsonText = jsonText;
    state.modal.error = `JSON 格式不合法：${err.message}`;
    renderModalLayer();
    return;
  }
  const filename = stem.endsWith(".json") ? stem : `${stem}.json`;
  const file = new File([jsonText], filename, { type: "application/json" });
  state.modal = null;
  renderModalLayer();
  await runTask(() => uploadWorkflow(file));
}

function handleModalClick(event) {
  if (event.target === elements.modalRoot) {
    state.modal = null;
    state.pendingAction = null;
    renderModalLayer();
    return;
  }
  const actionEl = event.target.closest("[data-modal-action]");
  if (!actionEl) return;
  const action = actionEl.dataset.modalAction;

  if (action === "close") {
    state.modal = null;
    state.pendingAction = null;
    renderModalLayer();
    return;
  }
  if (action === "import-mode") {
    state.modal.mode = actionEl.dataset.mode ?? "file";
    state.modal.error = "";
    renderModalLayer();
    return;
  }
  if (action === "pick-file") {
    elements.uploadInput.click();
    return;
  }
  if (action === "submit-paste") {
    submitPastedWorkflow();
    return;
  }
  if (action === "discard-and-continue") {
    const next = state.pendingAction;
    state.modal = null;
    state.pendingAction = null;
    renderModalLayer();
    if (next) next();
    return;
  }
  if (action === "save-and-continue") {
    const next = state.pendingAction;
    state.modal = null;
    state.pendingAction = null;
    renderModalLayer();
    runTask(async () => {
      await saveContract();
      if (next) next();
    }, { showErrors: true });
  }
}

function bindEvents() {
  elements.navWorkflows.addEventListener("click", () => switchMainView("workflows"));
  elements.navLoras.addEventListener("click", () => switchMainView("loras"));

  elements.importButton.addEventListener("click", () => {
    guardUnsaved(() => openImportModal("file"));
  });

  elements.checkRemoteButton.addEventListener("click", () => {
    runTask(checkAllRemote);
  });

  elements.loraCleanMissingButton.addEventListener("click", () => {
    if (!state.loras.remoteAvailable) return;
    const missingNames = state.loras.items
      .filter((item) => !item.existsRemote)
      .map((item) => item.name);
    if (missingNames.length === 0) return;
    state.loras.confirmDelete = { mode: "missing", names: missingNames };
    renderLorasView();
  });

  elements.loraRefreshButton.addEventListener("click", () => {
    loadLorasCatalog({ remote: true });
  });

  elements.loraSaveButton.addEventListener("click", () => {
    saveLorasCatalog();
  });

  elements.uploadInput.addEventListener("change", () => {
    const file = elements.uploadInput.files?.[0];
    elements.uploadInput.value = "";
    if (!file) return;
    state.modal = null;
    renderModalLayer();
    runTask(() => uploadWorkflow(file));
  });

  elements.searchInput.addEventListener("input", () => {
    state.filterText = elements.searchInput.value;
    renderList();
  });

  elements.statusFilters.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-status-filter]");
    if (!chip) return;
    state.statusFilter = chip.dataset.statusFilter ?? "all";
    renderTopbar();
    renderList();
  });

  elements.workflowList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-stem]");
    if (!button) return;
    const stem = button.dataset.stem;
    if (!stem || stem === state.selectedStem) return;
    guardUnsaved(() => runTask(() => selectWorkflow(stem)));
  });

  elements.loraSearchInput.addEventListener("input", () => {
    state.loras.query = elements.loraSearchInput.value;
    renderLorasSidebar();
  });

  elements.loraStatusFilters.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-lora-filter]");
    if (!chip) return;
    state.loras.statusFilter = chip.dataset.loraFilter ?? "all";
    renderLorasSidebar();
  });

  elements.loraList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-lora-name]");
    if (!button) return;
    const name = button.dataset.loraName;
    if (!name || name === state.loras.selectedName) return;
    state.loras.selectedName = name;
    renderLorasView();
  });

  elements.loraWorkspace.addEventListener("input", handleLoraWorkspaceInput);
  elements.loraWorkspace.addEventListener("click", handleLoraWorkspaceClick);

  elements.workspace.addEventListener("click", (event) => {
    if (event.target.closest("[data-empty-import]")) {
      openImportModal("file");
      return;
    }
    handleWorkspaceClick(event);
  });
  elements.workspace.addEventListener("input", handleWorkspaceFieldEvent);
  elements.workspace.addEventListener("change", handleWorkspaceFieldEvent);
  elements.modalRoot.addEventListener("click", handleModalClick);

  document.addEventListener("click", (event) => {
    if (!state.uiState.moreMenuOpen) return;
    if (event.target instanceof Element && event.target.closest(".dropdown-wrap")) return;
    state.uiState.moreMenuOpen = false;
    renderWorkspace();
  });

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      if (state.activeView === "workflows" && state.selectedStem && state.draft) {
        event.preventDefault();
        runTask(saveContract, { showErrors: true });
      } else if (state.activeView === "loras" && isLorasDirty()) {
        event.preventDefault();
        saveLorasCatalog();
      }
      return;
    }
    if (event.key === "Escape") {
      if (state.modal) {
        state.modal = null;
        state.pendingAction = null;
        renderModalLayer();
      } else if (state.uiState.moreMenuOpen) {
        state.uiState.moreMenuOpen = false;
        renderWorkspace();
      }
    }
  });

  window.addEventListener("dragenter", (event) => {
    if (state.activeView !== "workflows") return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragCounter += 1;
    elements.dropOverlay.hidden = false;
  });

  window.addEventListener("dragover", (event) => {
    if (state.activeView !== "workflows") return;
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
  });

  window.addEventListener("dragleave", () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) elements.dropOverlay.hidden = true;
  });

  window.addEventListener("drop", (event) => {
    if (state.activeView !== "workflows") return;
    event.preventDefault();
    dragCounter = 0;
    elements.dropOverlay.hidden = true;
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    if (!file.name.endsWith(".json")) {
      showToast("请拖入 .json 格式的 ComfyUI 工作流文件", "err");
      return;
    }
    state.modal = null;
    renderModalLayer();
    guardUnsaved(() => runTask(() => uploadWorkflow(file)));
  });

  window.addEventListener("beforeunload", (event) => {
    if (isDirty() || isLorasDirty()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

async function start() {
  syncTheme();
  if (!bridge) {
    showToast("未检测到 AstrBot 视图 bridge，请从 AstrBot WebUI 插件页打开本视图", "err");
    return;
  }
  await bridge.ready();
  bindEvents();
  try {
    await loadWorkflows();
    renderWorkspace({ resetScroll: true });
    await loadWorkflows({ remote: true });
  } catch (error) {
    showError(error);
  }
}

await start();
