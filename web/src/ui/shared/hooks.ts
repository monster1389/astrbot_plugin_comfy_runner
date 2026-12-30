import { useEffect, useState } from "preact/hooks";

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
