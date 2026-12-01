"use client";

import { useSyncExternalStore } from "react";

const never = () => () => {};

/** The visitor's own time zone, or null while the page is still being rendered on the server. */
export function useBrowserZone(): string | null {
  return useSyncExternalStore(
    never,
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    () => null,
  );
}
