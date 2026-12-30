import type { ComponentChildren, JSX } from "preact";
import { AlertTriangle, CheckCircle2, Info, Loader2, Search, X } from "lucide-preact";
import type { ToastNotice } from "../../domain/workflows.ts";

export type ButtonVariant = "default" | "primary" | "danger" | "dangerGhost" | "ghost";
export type ButtonSize = "xs" | "sm" | "md";

interface ButtonProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "size"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  children?: ComponentChildren;
}

const BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-8 px-2.5 text-[12.5px] rounded-lg gap-1.5",
  sm: "h-8.5 px-3 text-[13px] rounded-lg gap-1.5",
  md: "h-9 px-3.5 text-[13.5px] rounded-lg gap-1.5",
};

const BUTTON_VARIANT_STYLES: Record<ButtonVariant, string> = {
  default:
    "border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] hover:bg-[var(--surface-hover)] hover:border-[var(--border-strong)]",
  primary:
    "border border-transparent bg-[var(--primary)] text-[var(--primary-text)] hover:bg-[var(--primary-hover)] shadow-xs",
  danger:
    "border border-transparent bg-[var(--danger)] text-white hover:bg-[var(--danger-hover)] shadow-xs",
  dangerGhost:
    "border border-[var(--danger-border)] bg-transparent text-[var(--danger)] hover:bg-[var(--danger-soft)]",
  ghost:
    "border border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]",
};

export function Button({
  variant = "default",
  size = "sm",
  loading = false,
  disabled,
  class: className = "",
  children,
  type = "button",
  ...rest
}: ButtonProps) {
  const isDisabled = Boolean(disabled || loading);
  return (
    <button
      type={type}
      disabled={isDisabled}
      class={`inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--primary)] ${BUTTON_SIZE_CLASSES[size]} ${BUTTON_VARIANT_STYLES[variant]} ${className}`}
      {...rest}
    >
      {loading && <Loader2 class="w-4 h-4 animate-spin shrink-0" />}
      {children}
    </button>
  );
}

export type BadgeTone = "muted" | "primary" | "success" | "warn" | "danger";

const BADGE_CLASSES: Record<BadgeTone, string> = {
  muted: "bg-[var(--surface-elevated)] text-[var(--text-secondary)]",
  primary: "bg-[var(--tag-info-bg)] text-[var(--tag-info-fg)]",
  success: "bg-[var(--tag-ok-bg)] text-[var(--tag-ok-fg)]",
  warn: "bg-[var(--tag-warn-bg)] text-[var(--tag-warn-fg)]",
  danger: "bg-[var(--tag-req-bg)] text-[var(--tag-req-fg)]",
};

export function Badge({
  tone = "muted",
  class: className = "",
  children,
  title,
}: {
  tone?: BadgeTone;
  class?: string;
  children: ComponentChildren;
  title?: string;
}) {
  return (
    <span
      title={title}
      class={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[12px] font-medium leading-4.5 whitespace-nowrap ${BADGE_CLASSES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <label
      class={`inline-flex shrink-0 items-center gap-2.5 select-none ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}
    >
      <span class="relative inline-flex items-center">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(ev) => onChange((ev.currentTarget as HTMLInputElement).checked)}
          class="peer sr-only"
        />
        <span class="h-5 w-9 rounded-full border border-[var(--border-strong)] bg-[var(--surface-elevated)] transition-colors peer-checked:border-[var(--primary)] peer-checked:bg-[var(--primary)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--primary)] peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-[var(--surface)]" />
        <span class="pointer-events-none absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-xs transition-transform peer-checked:translate-x-4" />
      </span>
      {label && <span class="text-[13.5px] font-medium text-[var(--text)] whitespace-nowrap">{label}</span>}
    </label>
  );
}

export function SearchInput({
  value,
  onInput,
  placeholder,
  ariaLabel,
  class: className = "",
}: {
  value: string;
  onInput: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  class?: string;
}) {
  return (
    <div class={`relative flex items-center min-w-0 ${className}`}>
      <Search class="pointer-events-none absolute left-3 w-4 h-4 text-[var(--muted)]" />
      <input
        type="text"
        value={value}
        aria-label={ariaLabel ?? placeholder}
        placeholder={placeholder}
        autoComplete="off"
        onInput={(ev) => onInput((ev.currentTarget as HTMLInputElement).value)}
        class="field-control pl-9 pr-8 py-1.5 text-[13.5px]"
      />
      {value && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => onInput("")}
          class="absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
        >
          <X class="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

export function Banner({
  tone,
  children,
  actions,
  class: className = "",
}: {
  tone: "warn" | "danger" | "info";
  children: ComponentChildren;
  actions?: ComponentChildren;
  class?: string;
}) {
  const styles =
    tone === "danger"
      ? "bg-[var(--danger-soft)] border-[var(--danger-border)] text-[var(--danger)]"
      : tone === "warn"
        ? "bg-[var(--warning-soft)] border-[var(--warning-border)] text-[var(--warning)]"
        : "bg-[var(--primary-soft)] border-[var(--border)] text-[var(--text)]";

  return (
    <div
      class={`flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3.5 py-2.5 text-[13px] ${styles} ${className}`}
    >
      <div class="flex min-w-0 flex-1 items-start gap-2.5">
        {tone === "info" ? (
          <Info class="mt-0.5 w-4 h-4 shrink-0" />
        ) : (
          <AlertTriangle class="mt-0.5 w-4 h-4 shrink-0" />
        )}
        <div class="min-w-0 flex-1 break-words text-[var(--text)]">{children}</div>
      </div>
      {actions && <div class="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Toast({
  toast,
  onClose,
}: {
  toast: ToastNotice | null;
  onClose: () => void;
}) {
  if (!toast) return null;
  const toneStyles =
    toast.kind === "err"
      ? "border-[var(--danger-border)] bg-[var(--surface)] text-[var(--danger)]"
      : toast.kind === "warn"
        ? "border-[var(--warning-border)] bg-[var(--surface)] text-[var(--warning)]"
        : "border-[var(--border-strong)] bg-[var(--surface)] text-[var(--success)]";

  return (
    <div
      role="status"
      aria-live="polite"
      class={`animate-fade-in fixed top-16 left-1/2 z-50 flex max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-full border px-4 py-2 text-[13px] font-medium shadow-[var(--shadow-md)] ${toneStyles}`}
    >
      {toast.kind === "ok" ? (
        <CheckCircle2 class="w-4 h-4 shrink-0" />
      ) : (
        <AlertTriangle class="w-4 h-4 shrink-0" />
      )}
      <span class="text-[var(--text)] truncate max-w-[70vw]">{toast.message}</span>
      <button
        type="button"
        aria-label="关闭提示"
        onClick={onClose}
        class="ml-1 inline-flex h-5 w-5 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
      >
        <X class="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export function ModalFrame({
  title,
  onClose,
  widthClass = "max-w-lg",
  children,
}: {
  title: string;
  onClose: () => void;
  widthClass?: string;
  children: ComponentChildren;
}) {
  return (
    <div
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        class={`animate-fade-in flex max-h-[90vh] w-full flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] shadow-[var(--shadow-md)] ${widthClass}`}
      >
        <div class="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
          <h2 class="text-[15.5px] font-semibold text-[var(--text)]">{title}</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <X class="w-4 h-4" />
          </button>
        </div>
        <div class="overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  );
}
