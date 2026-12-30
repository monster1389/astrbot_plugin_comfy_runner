import { Check, Copy, Wand2 } from "lucide-preact";
import type { WorkflowStoreState, WorkflowsStore } from "../../domain/workflows.ts";
import { Badge, Banner, Button } from "../shared/components.tsx";
import { copyToClipboard } from "../shared/hooks.ts";

export function JsonSourceView({
  store,
  state,
}: {
  store: WorkflowsStore;
  state: WorkflowStoreState;
}) {
  const { rawJson } = state;

  async function handleCopy() {
    const ok = await copyToClipboard(rawJson.text);
    store.showToast(ok ? "已复制契约 JSON 源码" : "复制失败", ok ? "ok" : "err");
  }

  return (
    <div class="flex h-full min-h-[420px] flex-col gap-3">
      {rawJson.parseError && (
        <Banner tone="danger">
          <span class="font-medium">JSON 语法错误：</span>
          <span class="font-mono-code">{rawJson.parseError}</span>
        </Banner>
      )}

      <section class="flex flex-1 min-h-0 flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-[13.5px] font-semibold text-[var(--text)]">
              工具契约 JSON 源码 (.tool.json)
            </h3>
            {rawJson.parseError ? (
              <Badge tone="danger">语法错误</Badge>
            ) : rawJson.dirty ? (
              <Badge tone="warn">已编辑（保存或切页自动同步）</Badge>
            ) : (
              <Badge tone="success">与表单同步</Badge>
            )}
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <Button size="sm" onClick={() => store.formatRawJson()}>
              <Wand2 class="w-3.5 h-3.5" />
              <span>格式化</span>
            </Button>
            <Button size="sm" onClick={() => void handleCopy()}>
              <Copy class="w-3.5 h-3.5" />
              <span>复制 JSON</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!rawJson.dirty || Boolean(rawJson.parseError)}
              onClick={() => {
                if (store.applyRawJson()) {
                  store.showToast("已将 JSON 同步到表单", "ok");
                }
              }}
            >
              <Check class="w-3.5 h-3.5" />
              <span>立即同步到表单</span>
            </Button>
          </div>
        </div>

        <div class="flex flex-1 min-h-0 p-3">
          <textarea
            aria-label="工具契约 JSON 源码编辑器"
            spellcheck={false}
            value={rawJson.text}
            onInput={(ev) =>
              store.setRawJsonText((ev.currentTarget as HTMLTextAreaElement).value)
            }
            class="field-control font-mono-code h-full min-h-[360px] flex-1 resize-none leading-relaxed text-[12.5px]"
          />
        </div>
      </section>
    </div>
  );
}
