"use client";

import { useSyncExternalStore } from "react";

/** How many F-26 items are still unanswered on the Screening tab; the sign-off waits for zero. */
let remaining: number | null = null;
const listeners = new Set<() => void>();

/** null when the checklist leaves the page, so another protocol starts from its own count. */
export function setReceiptRemaining(value: number | null): void {
  if (remaining === value) return;
  remaining = value;
  for (const listener of listeners) listener();
}

/** The document the screening viewer shows; an F-26 row opens its document by setting it. */
let selectedDoc: { key: string; at: number } | null = null;
const docListeners = new Set<() => void>();

export function selectScreeningDoc(key: string | null): void {
  selectedDoc = key ? { key, at: Date.now() } : null;
  for (const listener of docListeners) listener();
}

export function useScreeningDoc(): { key: string; at: number } | null {
  return useSyncExternalStore(
    (listener) => {
      docListeners.add(listener);
      return () => docListeners.delete(listener);
    },
    () => selectedDoc,
    () => null,
  );
}

export function useReceiptRemaining(initial: number): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => remaining ?? initial,
    () => initial,
  );
}
