import { useEffect, useState } from "preact/hooks";
import type { BridgeContext, PluginBridge } from "../../domain/bridge.ts";

export interface SubscribableStore<T> {
  getState(): T;
  subscribe(listener: () => void): () => void;
}

export function useStore<T>(store: SubscribableStore<T>): T {
  const [snapshot, setSnapshot] = useState<T>(() => store.getState());
  useEffect(() => {
    setSnapshot(store.getState());
    return store.subscribe(() => {
      setSnapshot(store.getState());
    });
  }, [store]);
  return snapshot;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia(query).matches : true,
  );
  useEffect(() => {
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const onChange = (ev: MediaQueryListEvent) => setMatches(ev.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

export function applyTheme(dark: boolean): void {
  const root = document.documentElement;
  const theme = dark ? "dark" : "light";
  root.classList.add("theme-switching");
  root.setAttribute("data-theme", theme);
  root.style.setProperty("color-scheme", theme);
  void root.offsetHeight;
  requestAnimationFrame(() => root.classList.remove("theme-switching"));
}

export function useThemeSync(bridge: PluginBridge | null): void {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paramTheme = params.get("theme");
    const mql = window.matchMedia("(prefers-color-scheme: dark)");

    const ctxDark = bridge?.getContext?.()?.isDark;
    const initDark =
      typeof ctxDark === "boolean"
        ? ctxDark
        : paramTheme === "dark"
          ? true
          : paramTheme === "light"
            ? false
            : document.documentElement.getAttribute("data-theme") === "dark"
              ? true
              : document.documentElement.getAttribute("data-theme") === "light"
                ? false
                : mql.matches;
    applyTheme(initDark);

    const onContext = (ctx: BridgeContext | null) => {
      if (ctx && typeof ctx.isDark === "boolean") {
        applyTheme(ctx.isDark);
      }
    };

    const unsubBridge = bridge?.onContext ? bridge.onContext(onContext) : undefined;
    const onMedia = (ev: MediaQueryListEvent) => {
      const ctx = bridge?.getContext?.();
      if (ctx && typeof ctx.isDark === "boolean") return;
      if (paramTheme === "dark" || paramTheme === "light") return;
      applyTheme(ev.matches);
    };
    mql.addEventListener("change", onMedia);

    return () => {
      unsubBridge?.();
      mql.removeEventListener("change", onMedia);
    };
  }, [bridge]);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
