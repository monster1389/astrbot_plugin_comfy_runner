import "./styles/app.css";
import { render } from "preact";
import { LorasStore } from "./domain/loras.ts";
import { WorkflowsStore } from "./domain/workflows.ts";
import { App } from "./ui/App.tsx";

function renderError(root: HTMLElement, title: string, message: string): void {
  render(
    <div class="flex h-full items-center justify-center p-6">
      <div class="max-w-md rounded-xl border border-[var(--danger-border)] bg-[var(--surface)] p-6 text-center shadow-[var(--shadow-sm)]">
        <h1 class="text-[16px] font-semibold text-[var(--danger)]">{title}</h1>
        <p class="mt-2 text-[14px] text-[var(--text-secondary)]">{message}</p>
      </div>
    </div>,
    root,
  );
}

async function mount() {
  const root = document.getElementById("app");
  if (!root) return;

  const bridge = window.AstrBotPluginView;
  if (!bridge) {
    renderError(
      root,
      "未检测到 AstrBot 插件视图环境",
      "请从 AstrBot Dashboard 的插件视图入口打开本页面。",
    );
    return;
  }

  try {
    await bridge.ready();
  } catch (err) {
    renderError(
      root,
      "插件视图初始化失败",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  const workflowsStore = new WorkflowsStore(bridge);
  const lorasStore = new LorasStore(bridge);
  render(
    <App workflowsStore={workflowsStore} lorasStore={lorasStore} />,
    root,
  );
  await workflowsStore.bootstrap();
}

void mount();
