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

function makeDetail(stem: string, description = `desc ${stem}`): WorkflowDetail {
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

  it("JSON 源码直接保存会自动应用最新内容，语法错误时阻止切 Tab 且不丢编辑", async () => {
    const savedContracts: Array<Record<string, unknown>> = [];
    const bridge = createFakeBridge({
      async onGet(route) {
        if (route === ROUTES.LIST) {
          return {
            workflow_dir: "/wf",
            active_tools: [],
            remote_available: false,
            remote_error: "",
            items: [makeItem("a")],
          };
        }
        return makeDetail("a");
      },
      async onPost(route, body) {
        if (route === ROUTES.SAVE) {
          const c = body.contract as Record<string, unknown>; savedContracts.push(c);
          return makeDetail("a", String(c.description));
        }
        return { ok: true, errors: [], inspect_preview: null, remote_available: false, remote_error: "" };
      },
    });

    const store = new WorkflowsStore(bridge, { previewDelayMs: 5000 });
    await store.selectWorkflow("a");
    store.switchTab("json");

    store.setRawJsonText("{ bad json");
    expect(store.isDirty()).toBe(true);
    expect(store.switchTab("form")).toBe(false);
    expect(store.getState().activeTab).toBe("json");
    expect(store.getState().rawJson.text).toBe("{ bad json");

    const updatedContract = {
      ...makeDetail("a").contract!,
      description: "直接改 JSON 保存的描述",
    };
    store.setRawJsonText(JSON.stringify(updatedContract, null, 2));
    const ok = await store.saveContract();
    expect(ok).toBe(true);
    expect(savedContracts[0]?.description).toBe("直接改 JSON 保存的描述");
    expect(store.getState().rawJson.dirty).toBe(false);
  });

  it("粘贴导入校验失败或后端 400 时保留已填写的名称与 JSON", async () => {
    const bridge = createFakeBridge({
      async onUpload() {
        throw new Error("检测到 ComfyUI 画布格式");
      },
    });
    const store = new WorkflowsStore(bridge);
    store.openImportModal("paste");
    store.updateImportModal({ jsonText: '{"nodes":[]}' });

    expect(await store.submitPasteImport()).toBe(false);
    expect(store.getState().modal?.kind).toBe("import");
    const m1 = store.getState().modal;
    if (m1?.kind === "import") {
      expect(m1.jsonText).toBe('{"nodes":[]}');
      expect(m1.error).toContain("工作流文件名");
    }

    store.updateImportModal({ stem: "canvas_wf" });
    expect(await store.submitPasteImport()).toBe(false);
    const m2 = store.getState().modal;
    if (m2?.kind === "import") {
      expect(m2.stem).toBe("canvas_wf");
      expect(m2.jsonText).toBe('{"nodes":[]}');
      expect(m2.error).toContain("画布格式");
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
