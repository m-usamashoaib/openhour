"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { formatWhen, money, type BookingStatus, type PaymentStatus } from "@/lib/types";
import { api } from "./client";
import { SlotPicker } from "./slot-picker";

type Props = {
  token: string;
  businessName: string;
  businessZone: string;
  horizonDays: number;
  noticeHours: number;
  currency: string;
  /** Worked out on the server, so it doesn't depend on the visitor's clock. */
  canChange: boolean;
  started: boolean;
  justPaid: boolean;
  booking: {
    serviceName: string;
    staffName: string;
    startsAt: number;
    status: BookingStatus;
    paymentStatus: PaymentStatus;
    depositCents: number;
    timeZone: string;
    cancelledBy: "customer" | "business" | null;
  };
};

const STATUS: Record<BookingStatus, [string, string]> = {
  confirmed: ["Confirmed", "bg-ok-soft text-ok"],
  pending: ["Waiting for deposit", "bg-sun-soft text-sun"],
  cancelled: ["Cancelled", "bg-bad-soft text-bad"],
  expired: ["Not booked", "bg-bad-soft text-bad"],
};

export function Manage(p: Props) {
  const router = useRouter();
  const { booking: b } = p;
  const [mode, setMode] = useState<"view" | "move" | "cancel">("view");
  const [slot, setSlot] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waits, setWaits] = useState(0);

  // After paying, the confirmation arrives from Stripe a moment later.
  const waiting = p.justPaid && b.status === "pending" && waits < 20;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setWaits((n) => n + 1);
      router.refresh();
    }, 1500);
    return () => clearTimeout(timer);
  }, [waiting, waits, router]);

  const act = async (body: object) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ checkoutUrl?: string }>(`/api/m/${p.token}`, { body });
      if (res.checkoutUrl) return window.location.assign(res.checkoutUrl);
      setMode("view");
      setSlot(null);
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      setSlot(null);
      setVersion((v) => v + 1);
    }
    setBusy(false);
  };

  const deposit = money(b.depositCents, p.currency);
  const payment: Partial<Record<PaymentStatus, string>> = {
    paid: `${deposit} deposit paid`,
    refund_due: `${deposit} deposit is being refunded`,
    refunded: `${deposit} deposit refunded`,
    kept: `${deposit} deposit kept, because it was cancelled less than ${p.noticeHours} hours before`,
  };
  const refundIfCancelled = b.paymentStatus === "paid" ? (p.canChange ? ` Your ${deposit} deposit will be refunded.` : ` It's less than ${p.noticeHours} hours away, so your ${deposit} deposit won't be refunded.`) : "";
  const [label, tone] = STATUS[b.status];

  return (
    <div className="card p-5 sm:p-7">
      <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${tone}`}>{label}</span>
      <h1 className="mt-3 text-2xl font-bold tracking-tight">
        {b.serviceName} at {p.businessName}
      </h1>
      <dl className="mt-4 space-y-2 text-[15px]">
        <div className="flex gap-3">
          <dt className="w-20 shrink-0 text-muted">When</dt>
          <dd className={b.status === "cancelled" || b.status === "expired" ? "line-through" : "font-medium"}>{formatWhen(b.startsAt, b.timeZone)}</dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-20 shrink-0 text-muted">With</dt>
          <dd>{b.staffName}</dd>
        </div>
        {payment[b.paymentStatus] && (
          <div className="flex gap-3">
            <dt className="w-20 shrink-0 text-muted">Payment</dt>
            <dd>{payment[b.paymentStatus]}</dd>
          </div>
        )}
      </dl>

      {waiting && <p className="mt-5 rounded-lg bg-sun-soft px-4 py-3 text-sm text-sun">Confirming your payment…</p>}
      {b.status === "expired" && (
        <p className="mt-5 text-sm text-muted">The deposit wasn&apos;t paid in time, so this time was released. You&apos;re welcome to book again.</p>
      )}
      {b.cancelledBy === "business" && <p className="mt-5 text-sm text-muted">{p.businessName} cancelled this booking.</p>}
      {error && (
        <p role="alert" className="mt-5 rounded-lg bg-bad-soft px-4 py-3 text-sm text-bad">
          {error}
        </p>
      )}

      {b.status === "pending" && !waiting && (
        <div className="mt-6 flex flex-wrap gap-3">
          <button type="button" disabled={busy} onClick={() => act({ action: "pay" })} className="btn btn-primary">
            Pay the {deposit} deposit
          </button>
          <button type="button" disabled={busy} onClick={() => act({ action: "cancel" })} className="btn btn-plain">
            Don&apos;t book
          </button>
        </div>
      )}

      {b.status === "confirmed" && mode === "view" && (
        <div className="mt-6 flex flex-wrap gap-3">
          <a href={`/api/m/${p.token}/ics`} className="btn btn-primary">
            Add to calendar
          </a>
          {p.canChange && (
            <button type="button" onClick={() => setMode("move")} className="btn btn-plain">
              Move
            </button>
          )}
          {!p.started && (
            <button type="button" onClick={() => setMode("cancel")} className="btn btn-danger">
              Cancel
            </button>
          )}
        </div>
      )}
      {b.status === "confirmed" && !p.canChange && !p.started && mode === "view" && (
        <p className="mt-3 text-sm text-muted">It&apos;s less than {p.noticeHours} hours away, so it can no longer be moved online.</p>
      )}

      {mode === "cancel" && (
        <div className="mt-6 rounded-lg border border-bad/30 bg-bad-soft p-4">
          <p className="font-medium">Cancel this booking?</p>
          <p className="mt-1 text-sm">Your time will be offered to someone else.{refundIfCancelled}</p>
          <div className="mt-4 flex gap-3">
            <button type="button" disabled={busy} onClick={() => act({ action: "cancel" })} className="btn bg-bad text-white hover:opacity-90">
              {busy ? "Cancelling…" : "Yes, cancel it"}
            </button>
            <button type="button" disabled={busy} onClick={() => setMode("view")} className="btn btn-plain">
              Keep it
            </button>
          </div>
        </div>
      )}

      {mode === "move" && (
        <div className="mt-6 border-t border-line pt-6">
          <p className="mb-4 font-medium">Choose a new time with {b.staffName}</p>
          <SlotPicker url={`/api/m/${p.token}/slots`} timeZone={b.timeZone} businessZone={p.businessZone} horizonDays={p.horizonDays} value={slot} onChange={setSlot} version={version} />
          <div className="mt-5 flex gap-3">
            <button type="button" disabled={busy || slot === null} onClick={() => act({ action: "move", startsAt: slot })} className="btn btn-primary">
              {busy ? "Moving…" : "Move booking"}
            </button>
            <button type="button" disabled={busy} onClick={() => setMode("view")} className="btn btn-plain">
              Back
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
