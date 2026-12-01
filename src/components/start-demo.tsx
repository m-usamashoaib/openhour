"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "./client";
import { useBrowserZone } from "./use-browser-zone";

export function StartDemo({ label = "Start a demo business" }: { label?: string }) {
  const router = useRouter();
  const zone = useBrowserZone();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await api("/api/demo", { body: { timeZone: zone ?? "UTC" } });
      router.push("/dashboard");
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div>
      <button type="button" onClick={start} disabled={busy || !zone} className="btn btn-primary px-6 py-3 text-base">
        {busy ? "Setting it up…" : label}
      </button>
      {error && (
        <p role="alert" className="mt-3 text-sm text-bad">
          {error}
        </p>
      )}
    </div>
  );
}
