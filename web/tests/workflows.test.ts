import { describe, expect, it } from "vitest";
import {
  ROUTES,
  type PluginBridge,
  type WorkflowDetail,
  type WorkflowListItem,
  type WorkflowListResponse,
} from "../src/domain/bridge.ts";
import { WorkflowsStore } from "../src/domain/workflows.ts";

function makeItem(stem: string, overrides?: Partial<WorkflowListItem>): WorkflowListItem {
  return {
    stem,
    workflow_file: `${stem}.json`,
    has_workflow: true,
    contract_file: `${stem}.tool.json`,
    has_contract: true,
    model_visible: true,
    tool_name: `comfy_${stem}`,
    description: `desc ${stem}`,
    ok: true,
    errors: [],
    input_count: 1,
    visible_input_count: 1,
    hidden_inputs: [],
    output_count: 1,
    ...overrides,
  };
}

function makeDetail(
  stem: string,
  description = `desc ${stem}`,
  overrides?: Partial<WorkflowDetail>,
): WorkflowDetail {
  return {
    stem,
    has_workflow: true,
    has_contract: true,
    nodes: [
      {
        id: "1",
        class_type: "CLIPTextEncode",
        title: "Prompt",
        lora_supported: false,
        fields: [{ name: "text", is_link: false, value: "cat", link: null }],
      },
      {
        id: "2",
        class_type: "SaveImage",
        title: "Save",
        lora_supported: false,
        fields: [{ name: "images", is_link: true, value: null, link: ["1", 0] }],
      },
    ],
    contract: {
      version: 1,
      name: `comfy_${stem}`,
      description,
      model_visible: true,
      inputs: {
        prompt: {
          type: "string",
          description: "提示词",
          required: true,
          target: { node: "1", field: "text" },
        },
      },
      outputs: {
        image: { type: "image", target: { node: "2", field: "images" } },
      },
    },
    ok: true,
    errors: [],
    inspect_preview: null,
    remote_available: false,
    remote_error: "",
    ...overrides,
  };
}

function createFakeBridge(handlers?: {
  onGet?: (route: string, params?: Record<string, string>) => Promise<unknown>;
  onPost?: (route: string, body: Record<string, unknown>) => Promise<unknown>;
  onUpload?: (route: string, file: File) => Promise<unknown>;
}): PluginBridge {
  return {
    async ready() {
      return { isDark: true };
    },
    async apiGet<T>(route: string, params?: Record<string, string>) {
      if (handlers?.onGet) return (await handlers.onGet(route, params)) as T;
      throw new Error(`Unexpected GET ${route}`);
    },
    async apiPost<T>(route: string, body: Record<string, unknown>) {
      if (handlers?.onPost) return (await handlers.onPost(route, body)) as T;
      throw new Error(`Unexpected POST ${route}`);
    },
    async upload<T>(route: string, file: File) {
      if (handlers?.onUpload) return (await handlers.onUpload(route, file)) as T;
      throw new Error(`Unexpected UPLOAD ${route}`);
    },
  };
}

describe("WorkflowsStore behavior", () => {
  it("未保存弹窗点保存并继续会先保存当前工作流再切换到目标工作流", async () => {
    const savedBodies: Record<string, unknown>[] = [];
    const bridge = createFakeBridge({
      async onGet(route, params) {
        if (route === ROUTES.LIST) {
          return {
            workflow_dir: "/wf",
            active_tools: ["comfy_a", "comfy_b"],
            remote_available: false,
            remote_error: "",
            items: [makeItem("a"), makeItem("b")],
          } satisfies WorkflowListResponse;
        }
        if (route === ROUTES.DETAIL) {
          return makeDetail(params?.stem ?? "a");
        }
        throw new Error(route);
      },
      async onPost(route, body) {
        if (route === ROUTES.SAVE) {
          savedBodies.push(body);
          return makeDetail("a", "更新后的描述");
        }
        return { ok: true, errors: [], inspect_preview: null, remote_available: false, remote_error: "" };
      },
    });

    const store = new WorkflowsStore(bridge, { previewDelayMs: 5000 });
    await store.loadWorkflows({ remote: false });
    await store.selectWorkflow("a");
    store.updateBasics({ description: "更新后的描述" });
    expect(store.isDirty()).toBe(true);

    store.requestSelectWorkflow("b");
    expect(store.getState().modal?.kind).toBe("unsaved");

    await store.resolveUnsaved("save");
    expect(savedBodies).toHaveLength(1);
    expect(savedBodies[0]?.stem).toBe("a");
    expect(store.getState().selectedStem).toBe("b");
    expect(store.getState().modal).toBeNull();
  });

  it("远端 ComfyUI 离线或核对失败时不卡死 loading 也不污染工作流错误", async () => {
    const bridge = createFakeBridge({
      async onGet(route, params) {
        if (route === ROUTES.LIST) {
          return {
            workflow_dir: "/wf",
            active_tools: ["comfy_a"],
            remote_available: false,
            remote_error: params?.remote === "true" ? "Cannot connect to host" : "",
            items: [makeItem("a")],
          } satisfies WorkflowListResponse;
        }
        if (route === ROUTES.DETAIL && params?.remote === "true") {
          throw new Error("Network unreachable");
        }
        return makeDetail("a");
      },
    });

    const store = new WorkflowsStore(bridge);
    await store.loadWorkflows({ remote: true });
    expect(store.getState().remoteState).toEqual({
      kind: "unreachable",
      error: "Cannot connect to host",
    });
    expect(store.getState().items[0]?.ok).toBe(true);

    await store.selectWorkflow("a");
    await store.checkRemoteCurrent();
    expect(store.getState().busyAction).toBeNull();
    expect(store.getState().remoteState).toEqual({
      kind: "unreachable",
      error: "Network unreachable",
    });
    expect(store.getState().serverErrors).toEqual([]);
  });

  it("核对远端在途切换工作流不锁死 busyAction，且单条远端核对结果同步回左侧列表", async () => {
    let resolveRemoteA!: (value: WorkflowDetail) => void;
    const bridge = createFakeBridge({
      async onGet(route, params) {
        if (route === ROUTES.LIST) {
          return {
            workflow_dir: "/wf",
            active_tools: [],
            remote_available: false,
            remote_error: "",
            items: [makeItem("a"), makeItem("b")],
          } satisfies WorkflowListResponse;
        }
        if (route === ROUTES.DETAIL && params?.stem === "a" && params?.remote === "true") {
          return new Promise<WorkflowDetail>((resolve) => {
            resolveRemoteA = resolve;
          });
        }
        if (route === ROUTES.DETAIL && params?.stem === "b" && params?.remote === "true") {
          return makeDetail("b", "desc b", {
            ok: false,
            errors: ["b.tool.json: 参数 prompt 缺失字段 1.text"],
            remote_available: true,
            remote_error: "",
          });
        }
        return makeDetail(params?.stem ?? "a");
      },
    });

    const store = new WorkflowsStore(bridge);
    await store.loadWorkflows({ remote: false });
    await store.selectWorkflow("a");

    const remoteA = store.checkRemoteCurrent();
    expect(store.getState().busyAction).toBe("remote");

    await store.selectWorkflow("b");
    expect(store.getState().busyAction).toBeNull();

    resolveRemoteA(makeDetail("a"));
    await remoteA;
    expect(store.getState().selectedStem).toBe("b");
    expect(store.getState().busyAction).toBeNull();

    await store.checkRemoteCurrent();
    const itemB = store.getState().items.find((x) => x.stem === "b");
    expect(itemB?.ok).toBe(false);
    expect(itemB?.errors).toEqual(["b.tool.json: 参数 prompt 缺失字段 1.text"]);
  });

  it("JSON 源码直接保存自动应用且保留展开态，语法错误时阻止切 Tab 与切工作流", async () => {
    const savedContracts: Array<Record<string, unknown>> = [];
    const bridge = createFakeBridge({
      async onGet(route, params) {
        if (route === ROUTES.LIST) {
          return {
            workflow_dir: "/wf",
            active_tools: [],
            remote_available: false,
            remote_error: "",
            items: [makeItem("a"), makeItem("b")],
          };
        }
        return makeDetail(params?.stem ?? "a");
      },
      async onPost(route, body) {
        if (route === ROUTES.SAVE) {
          const c = body.contract as Record<string, unknown>;
          savedContracts.push(c);
          return makeDetail("a", String(c.description));
        }
        return { ok: true, errors: [], inspect_preview: null, remote_available: false, remote_error: "" };
      },
    });

    const store = new WorkflowsStore(bridge, { previewDelayMs: 5000 });
    await store.loadWorkflows({ remote: false });
    await store.selectWorkflow("a");

    const promptUid = store.getState().draft!.inputs[0]!.uid;
    store.toggleInputExpanded(promptUid);
    store.toggleConstraintExpanded(promptUid);

    store.switchTab("json");
    store.setRawJsonText("{ bad json");
    expect(store.isDirty()).toBe(true);
    expect(store.switchTab("form")).toBe(false);
    expect(store.getState().activeTab).toBe("json");

    store.requestSelectWorkflow("b");
    expect(store.getState().selectedStem).toBe("a");
    expect(store.getState().modal).toBeNull();

    const updatedContract = {
      ...makeDetail("a").contract!,
      description: "直接改 JSON 保存的描述",
    };
    store.setRawJsonText(JSON.stringify(updatedContract, null, 2));
    const ok = await store.saveContract();
    expect(ok).toBe(true);
    expect(savedContracts[0]?.description).toBe("直接改 JSON 保存的描述");
    expect(store.getState().rawJson.dirty).toBe(false);
    const uidAfterSave = store.getState().draft!.inputs[0]!.uid;
    expect(store.getState().expandedInputUids.has(uidAfterSave)).toBe(true);
    expect(store.getState().expandedConstraintUids.has(uidAfterSave)).toBe(true);
  });

  it("粘贴导入在当前有未保存改动时先走未保存拦截，失败时保留用户输入", async () => {
    let uploadedStem = "";
    const bridge = createFakeBridge({
      async onGet(route, params) {
        if (route === ROUTES.LIST) {
          return {
            workflow_dir: "/wf",
            active_tools: [],
            remote_available: false,
            remote_error: "",
            items: [makeItem("a")],
          };
        }
        return makeDetail(params?.stem ?? "a");
      },
      async onUpload(_route, file) {
        if (file.name === "canvas_wf.json") {
          throw new Error("检测到 ComfyUI 画布格式");
        }
        uploadedStem = file.name.replace(/\.json$/, "");
        return makeDetail(uploadedStem);
      },
    });
    const store = new WorkflowsStore(bridge, { previewDelayMs: 5000 });
    await store.loadWorkflows({ remote: false });
    await store.selectWorkflow("a");
    store.updateBasics({ description: "未保存改动" });

    store.openImportModal("paste");
    store.updateImportModal({ stem: "new_wf", jsonText: '{"1":{"class_type":"SaveImage","inputs":{}}}' });
    expect(await store.submitPasteImport()).toBe(false);
    expect(store.getState().modal?.kind).toBe("unsaved");
    expect(uploadedStem).toBe("");

    await store.resolveUnsaved("discard");
    expect(uploadedStem).toBe("new_wf");
    expect(store.getState().selectedStem).toBe("new_wf");

    store.openImportModal("paste");
    store.updateImportModal({ stem: "canvas_wf", jsonText: '{"nodes":[]}' });
    expect(await store.submitPasteImport()).toBe(false);
    const m = store.getState().modal;
    expect(m?.kind).toBe("import");
    if (m?.kind === "import") {
      expect(m.stem).toBe("canvas_wf");
      expect(m.jsonText).toBe('{"nodes":[]}');
      expect(m.error).toContain("画布格式");
    }
  });

  it("快速切换工作流时忽略先发后至的旧详情响应", async () => {
    let resolveA!: (value: WorkflowDetail) => void;
    const bridge = createFakeBridge({
      async onGet(route, params) {
        if (route === ROUTES.DETAIL && params?.stem === "a") {
          return new Promise<WorkflowDetail>((resolve) => {
            resolveA = resolve;
          });
        }
        return makeDetail(params?.stem ?? "b");
      },
    });

    const store = new WorkflowsStore(bridge);
    const pA = store.selectWorkflow("a");
    const pB = store.selectWorkflow("b");
    await pB;
    resolveA(makeDetail("a"));
    await pA;

    expect(store.getState().selectedStem).toBe("b");
    expect(store.getState().detail?.stem).toBe("b");
  });
});
