import { describe, expect, it } from "vitest";
import {
  ROUTES,
  type LoraCatalogResponse,
  type PluginBridge,
} from "../src/domain/bridge.ts";
import { LorasStore } from "../src/domain/loras.ts";

function makeBridge(handlers?: {
  onGet?: (route: string, params?: Record<string, string>) => Promise<unknown>;
  onPost?: (route: string, body: Record<string, unknown>) => Promise<unknown>;
}): PluginBridge {
  return {
    async ready() {
      return { isDark: true };
    },
    async apiGet<T>(route: string, params?: Record<string, string>) {
      if (handlers?.onGet) return (await handlers.onGet(route, params)) as T;
      throw new Error(route);
    },
    async apiPost<T>(route: string, body: Record<string, unknown>) {
      if (handlers?.onPost) return (await handlers.onPost(route, body)) as T;
      throw new Error(route);
    },
    async upload<T>() {
      throw new Error("unused");
    },
  };
}

describe("LorasStore behavior", () => {
  it("编辑 LoRA A 后删除 LoRA B 不会吞掉 A 的未保存改动或锁死保存按钮", async () => {
    let savedPayload: unknown = null;
    const bridge = makeBridge({
      async onGet() {
        return {
          remote_available: true,
          remote_error: "",
          items: [
            {
              name: "a.safetensors",
              exists_remote: true,
              description: "old A",
              trigger_words: "",
              default_strength: 0.8,
            },
            {
              name: "b.safetensors",
              exists_remote: false,
              description: "old B",
              trigger_words: "",
              default_strength: null,
            },
          ],
        } satisfies LoraCatalogResponse;
      },
      async onPost(route, body) {
        if (route === ROUTES.LORAS_DELETE) return { deleted: 1 };
        if (route === ROUTES.LORAS) {
          savedPayload = body.items;
          return { saved: 1 };
        }
        throw new Error(route);
      },
    });

    const store = new LorasStore(bridge);
    await store.loadCatalog({ remote: true, mode: "initial" });

    store.selectLora("a.safetensors");
    store.updateSelected({ description: "new A" });
    expect(store.isDirty()).toBe(true);

    store.selectLora("b.safetensors");
    store.requestDeleteSelected();
    expect(await store.confirmDelete()).toBe(true);

    expect(store.getState().items.map((x) => x.name)).toEqual(["a.safetensors"]);
    expect(store.isDirty()).toBe(true);
    expect(store.isItemDirty(store.getState().items[0]!)).toBe(true);

    expect(await store.saveAll()).toBe(true);
    expect(savedPayload).toEqual([
      {
        name: "a.safetensors",
        description: "new A",
        trigger_words: "",
        default_strength: 0.8,
      },
    ]);
    expect(store.isDirty()).toBe(false);
  });

  it("切选 LoRA 自动清除删除确认，刷新在有未保存改动时先拦截，后台合并保留已编辑内容", async () => {
    let resolveRemote!: (value: LoraCatalogResponse) => void;
    const bridge = makeBridge({
      async onGet(_route, params) {
        if (params?.remote === "false") {
          return {
            remote_available: false,
            remote_error: "",
            items: [
              {
                name: "a.safetensors",
                exists_remote: false,
                description: "local A",
                trigger_words: "",
                default_strength: null,
              },
              {
                name: "b.safetensors",
                exists_remote: false,
                description: "local B",
                trigger_words: "",
                default_strength: null,
              },
            ],
          } satisfies LoraCatalogResponse;
        }
        return new Promise<LoraCatalogResponse>((resolve) => {
          resolveRemote = resolve;
        });
      },
    });

    const store = new LorasStore(bridge);
    const loadingPromise = store.ensureLoaded();
    await new Promise((r) => setTimeout(r, 0));

    store.selectLora("a.safetensors");
    store.updateSelected({ description: "typing A" });
    store.requestDeleteSelected();
    expect(store.getState().confirmDelete).not.toBeNull();

    store.selectLora("b.safetensors");
    expect(store.getState().confirmDelete).toBeNull();

    resolveRemote({
      remote_available: true,
      remote_error: "",
      items: [
        {
          name: "a.safetensors",
          exists_remote: true,
          description: "local A",
          trigger_words: "",
          default_strength: null,
        },
        {
          name: "b.safetensors",
          exists_remote: true,
          description: "local B",
          trigger_words: "",
          default_strength: null,
        },
        {
          name: "c.safetensors",
          exists_remote: true,
          description: "",
          trigger_words: "",
          default_strength: null,
        },
      ],
    });
    await loadingPromise;
    await new Promise((r) => setTimeout(r, 0));

    const itemA = store.getState().items.find((x) => x.name === "a.safetensors");
    expect(itemA?.description).toBe("typing A");
    expect(itemA?.existsRemote).toBe(true);
    expect(store.getState().items).toHaveLength(3);

    store.requestRefreshRemote();
    expect(store.getState().confirmRefresh).toBe(true);
  });

  it("保存后移除已清空字段的远端缺失悬空记录并规范化文本", async () => {
    const bridge = makeBridge({
      async onGet() {
        return {
          remote_available: true,
          remote_error: "",
          items: [
            {
              name: "ghost.safetensors",
              exists_remote: false,
              description: "old",
              trigger_words: "foo",
              default_strength: 0.7,
            },
          ],
        } satisfies LoraCatalogResponse;
      },
      async onPost() {
        return { saved: 1 };
      },
    });

    const store = new LorasStore(bridge);
    await store.loadCatalog({ remote: true, mode: "initial" });
    store.updateSelected({ description: "   ", triggerText: " ", strengthText: "" });
    expect(await store.saveAll()).toBe(true);
    expect(store.getState().items).toEqual([]);
  });
});
