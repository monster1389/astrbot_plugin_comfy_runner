import "./styles/app.css";
import { render } from "preact";
import { resolveBrowserBridge } from "./domain/bridge.ts";
import { LorasStore } from "./domain/loras.ts";
import { WorkflowsStore } from "./domain/workflows.ts";
import { App } from "./ui/App.tsx";
import { applyTheme } from "./ui/shared/hooks.ts";

async function mount() {
  const root = document.getElementById("app");
  if (!root) return;

  const bridge = resolveBrowserBridge();
  if (!bridge) {
    render(
      <App bridge={null} workflowsStore={null} lorasStore={null} />,
      root,
    );
    return;
  }

  const workflowsStore = new WorkflowsStore(bridge);
  const lorasStore = new LorasStore(bridge);

  render(
    <App
      bridge={bridge}
      workflowsStore={workflowsStore}
      lorasStore={lorasStore}
    />,
    root,
  );

  const ctx = await bridge.ready();
  if (ctx && typeof ctx.isDark === "boolean") {
    applyTheme(ctx.isDark);
  }
  await workflowsStore.bootstrap();
}

void mount();
