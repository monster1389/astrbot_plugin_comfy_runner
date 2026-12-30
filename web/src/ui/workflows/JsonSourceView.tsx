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
    <div class="flex h-full min-h-[440px] flex-col gap-3.5">
      {rawJson.parseError && (
        <Banner tone="danger">
          <span class="font-medium">JSON 语法错误：</span>
          <span class="font-mono-code">{rawJson.parseError}</span>
        </Banner>
      )}

      <section class="flex flex-1 min-h-0 flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
        <div class="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border)] px-5 py-3.5">
          <div class="flex flex-wrap items-center gap-2.5">
            <h3 class="text-[14.5px] font-semibold text-[var(--text)]">
              工具契约源码
            </h3>
            {rawJson.parseError ? (
              <Badge tone="danger">语法错误</Badge>
            ) : rawJson.dirty ? (
              <Badge tone="warn">待同步</Badge>
            ) : (
              <Badge tone="muted">已同步</Badge>
            )}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => store.formatRawJson()}>
              <Wand2 class="w-4 h-4" />
              <span>格式化</span>
            </Button>
            <Button size="sm" onClick={() => void handleCopy()}>
              <Copy class="w-4 h-4" />
              <span>复制</span>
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
              <Check class="w-4 h-4" />
              <span>同步到表单</span>
            </Button>
          </div>
        </div>

        <div class="flex flex-1 min-h-0 p-4">
          <textarea
            aria-label="工具契约 JSON 源码编辑器"
            spellcheck={false}
            value={rawJson.text}
            onInput={(ev) =>
              store.setRawJsonText((ev.currentTarget as HTMLTextAreaElement).value)
            }
            class="field-control font-mono-code h-full min-h-[380px] flex-1 resize-none leading-relaxed text-[13px]"
          />
        </div>
      </section>
    </div>
  );
}
