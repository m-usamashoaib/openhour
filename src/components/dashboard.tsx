"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { Dashboard as Data, OwnerAction } from "@/lib/owner";
import { addDays, dateIn, dayInterval } from "@/lib/slots";
import { formatWhen, money, type Booking, type Business, type Message } from "@/lib/types";
import { api, ApiError, formatDate, formatMinute, formatTime, minuteOfDay } from "./client";
import { HoursTab, ServicesTab, SettingsTab } from "./dashboard-forms";

const TABS = ["Calendar", "Services", "Hours", "Messages", "Settings"] as const;
type Tab = (typeof TABS)[number];
export type Act = (action: OwnerAction) => Promise<boolean>;
type Loaded = Data & { messages: Message[]; key: string };

export function Dashboard({ business, feedPath, takesDeposits }: { business: Business; feedPath: string; takesDeposits: boolean }) {
  const router = useRouter();
  const zone = business.timeZone;
  const [now] = useState(() => Date.now());
  const [tab, setTab] = useState<Tab>("Calendar");
  const [date, setDate] = useState(() => dateIn(zone, now));
  const [data, setData] = useState<Loaded | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const key = `${zone}|${date}`;
  useEffect(() => {
    const day = dayInterval(date, zone);
    const controller = new AbortController();
    api<Data & { messages: Message[] }>(`/api/owner?from=${day.start}&to=${day.end}`, { signal: controller.signal })
      .then((d) => setData({ ...d, key }))
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        if (err instanceof ApiError && err.status === 401) router.push("/");
        else setError(err.message);
      });
    return () => controller.abort();
  }, [key, date, zone, version, router]);

  const act: Act = useCallback(
    async (action) => {
      setBusy(true);
      setError(null);
      try {
        await api("/api/owner", { body: action });
        setVersion((v) => v + 1);
        if (action.action === "saveSettings" || action.action === "rotateFeed") router.refresh();
        return true;
      } catch (err) {
        setError((err as Error).message);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [router],
  );

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-mono text-xs font-semibold text-accent">Openhour</p>
          <h1 className="text-2xl font-bold tracking-tight">{business.name}</h1>
        </div>
        <Link href={`/b/${business.slug}`} target="_blank" className="btn btn-primary">
          Open booking page ↗
        </Link>
      </header>
      {business.expiresAt && (
        <p className="mt-3 text-sm text-muted">Demo business. Everything in it is deleted on {formatWhen(business.expiresAt, zone)}.</p>
      )}

      <nav className="mt-5 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line" aria-label="Dashboard">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            aria-current={t === tab ? "page" : undefined}
            onClick={() => {
              setTab(t);
              setError(null);
            }}
            className={`-mb-px shrink-0 border-b-2 px-3.5 py-2.5 text-sm font-medium ${t === tab ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink"}`}
          >
            {t}
          </button>
        ))}
      </nav>

      {error && (
        <p role="alert" className="mt-4 rounded-lg bg-bad-soft px-4 py-3 text-sm text-bad">
          {error}
        </p>
      )}

      <div className="mt-5">
        {!data ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : tab === "Calendar" ? (
          <CalendarTab data={data} loading={data.key !== key} date={date} setDate={setDate} today={dateIn(zone, now)} zone={zone} act={act} busy={busy} />
        ) : tab === "Services" ? (
          <ServicesTab data={data} act={act} busy={busy} takesDeposits={takesDeposits} />
        ) : tab === "Hours" ? (
          <HoursTab data={data} act={act} busy={busy} />
        ) : tab === "Messages" ? (
          <MessagesTab messages={data.messages} zone={zone} />
        ) : (
          <SettingsTab key={business.feedVersion} business={business} feedPath={feedPath} act={act} busy={busy} />
        )}
      </div>
    </div>
  );
}

/* ---------------- Calendar ---------------- */

const ROW = 56; // pixels per hour

const PAYMENT: Record<string, string> = { paid: "Deposit paid", refund_due: "Refund due", refunded: "Deposit refunded", kept: "Deposit kept", awaiting: "Deposit not paid yet", none: "" };

type CalendarProps = {
  data: Loaded;
  loading: boolean;
  date: string;
  setDate: (d: string) => void;
  today: string;
  zone: string;
  act: Act;
  busy: boolean;
};

function CalendarTab({ data, loading, date, setDate, today, zone, act, busy }: CalendarProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const active = data.bookings.filter((b) => b.status === "confirmed" || (b.status === "pending" && b.holdExpiresAt !== null));
  const open = data.bookings.find((b) => b.id === openId) ?? null;
  const staff = data.staff.filter((s) => s.active);
  const weekday = ((new Date(`${date}T00:00Z`).getUTCDay() + 6) % 7) + 1;
  const hours = data.hours.filter((h) => h.weekday === weekday);

  // Show opening hours, plus anything booked outside them.
  const minutes = [...hours.flatMap((h) => [h.startMin, h.endMin]), ...active.flatMap((b) => [minuteOfDay(b.startsAt, zone), minuteOfDay(b.endsAt, zone) || 1440])];
  const first = Math.floor(Math.min(...minutes, 9 * 60) / 60);
  const last = Math.ceil(Math.max(...minutes, 17 * 60) / 60);
  const top = (m: number) => ((m - first * 60) / 60) * ROW;
  const day = dayInterval(date, zone);
  const clamp = (t: number) => (t <= day.start ? 0 : t >= day.end ? 1440 : minuteOfDay(t, zone));

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button type="button" aria-label="Previous day" onClick={() => setDate(addDays(date, -1))} className="btn btn-plain px-3 py-1.5">
          ‹
        </button>
        <button type="button" onClick={() => setDate(today)} disabled={date === today} className="btn btn-plain py-1.5">
          Today
        </button>
        <button type="button" aria-label="Next day" onClick={() => setDate(addDays(date, 1))} className="btn btn-plain px-3 py-1.5">
          ›
        </button>
        <h2 className="ml-2 text-lg font-semibold">{formatDate(date)}</h2>
        <span className="text-sm text-muted">{zone.replace(/_/g, " ")}</span>
      </div>

      <div className={`card overflow-x-auto transition-opacity ${loading ? "opacity-50" : ""}`}>
        <div className="grid min-w-[560px]" style={{ gridTemplateColumns: `64px repeat(${Math.max(staff.length, 1)}, minmax(150px, 1fr))` }}>
          <div className="border-b border-line" />
          {staff.map((s) => (
            <div key={s.id} className="flex items-center gap-2 border-b border-l border-line px-3 py-2.5 text-sm font-semibold">
              <span className="size-2.5 rounded-full" style={{ background: s.color }} aria-hidden />
              {s.name}
            </div>
          ))}
          <div className="relative" style={{ height: (last - first) * ROW }}>
            {Array.from({ length: last - first }, (_, i) => (
              <span key={i} className="absolute right-2 -translate-y-1/2 text-[11px] tabular-nums text-muted first:translate-y-0.5" style={{ top: i * ROW }}>
                {formatMinute((first + i) * 60).replace(":00", "")}
              </span>
            ))}
          </div>
          {staff.map((s) => (
            <div
              key={s.id}
              className="relative border-l border-line bg-[#f3f0e8]"
              style={{ height: (last - first) * ROW }}
              role="list"
              aria-label={`${s.name}'s bookings`}
            >
              {hours
                .filter((h) => h.staffId === s.id)
                .map((h) => (
                  <div key={h.startMin} className="absolute inset-x-0 bg-white" style={{ top: top(h.startMin), height: ((h.endMin - h.startMin) / 60) * ROW }} aria-hidden />
                ))}
              {Array.from({ length: last - first }, (_, i) => (
                <div key={i} className="absolute inset-x-0 border-t border-line/70" style={{ top: i * ROW }} aria-hidden />
              ))}
              {data.timeOff
                .filter((t) => t.staffId === s.id)
                .map((t) => (
                  <div
                    key={t.id}
                    className="absolute inset-x-1 overflow-hidden rounded-md border border-dashed border-line-strong bg-paper px-2 py-1 text-xs text-muted"
                    style={{ top: top(Math.max(clamp(t.startsAt), first * 60)), height: ((Math.min(clamp(t.endsAt), last * 60) - Math.max(clamp(t.startsAt), first * 60)) / 60) * ROW }}
                  >
                    {t.reason || "Time off"}
                  </div>
                ))}
              {active
                .filter((b) => b.staffId === s.id)
                .map((b) => {
                  const start = minuteOfDay(b.startsAt, zone);
                  const height = Math.max(((b.endsAt - b.startsAt) / 3_600_000) * ROW - 2, 22);
                  const oneLine = height < 38; // too short for the service to go underneath
                  return (
                    <div key={b.id} role="listitem" className="absolute inset-x-1" style={{ top: top(start) + 1, height }}>
                      <button
                        type="button"
                        onClick={() => setOpenId(b.id)}
                        className={`size-full overflow-hidden rounded-md border-l-4 px-2 text-left text-xs leading-tight hover:brightness-95 ${oneLine ? "truncate" : "py-1"}`}
                        style={{ borderColor: s.color, background: `color-mix(in srgb, ${s.color} 12%, white)` }}
                      >
                        <span className="font-semibold">{formatTime(b.startsAt, zone)}</span> {b.customerName}
                        <span className={oneLine ? "text-muted" : "block truncate text-muted"}>
                          {oneLine && " · "}
                          {b.serviceName}
                          {b.status === "pending" && " · awaiting deposit"}
                        </span>
                      </button>
                    </div>
                  );
                })}
            </div>
          ))}
        </div>
      </div>
      {active.length === 0 && !loading && <p className="mt-3 text-sm text-muted">Nothing booked on this day.</p>}
      {open && <BookingDetails key={open.id} b={open} zone={zone} currency={data.business.currency} close={() => setOpenId(null)} act={act} busy={busy} />}
    </div>
  );
}

function BookingDetails({ b, zone, currency, close, act, busy }: { b: Booking; zone: string; currency: string; close: () => void; act: Act; busy: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const [now] = useState(() => Date.now());
  const cancellable = (b.status === "confirmed" || b.status === "pending") && b.startsAt > now;
  return (
    <section className="card mt-4 p-5" aria-label="Booking details">
      <div className="flex items-start justify-between gap-4">
        <h3 className="text-lg font-semibold">
          {b.customerName}: {b.serviceName}
        </h3>
        <button type="button" onClick={close} className="text-sm text-muted hover:text-ink">
          Close
        </button>
      </div>
      <dl className="mt-2 grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2">
        <div>
          {formatWhen(b.startsAt, zone)} with {b.staffName}
        </div>
        <div>{b.customerEmail}</div>
        {b.customerTimeZone !== zone && <div className="text-muted">For them: {formatWhen(b.startsAt, b.customerTimeZone)}</div>}
        <div>
          {money(b.priceCents, currency)}
          {PAYMENT[b.paymentStatus] && ` · ${PAYMENT[b.paymentStatus]}`}
        </div>
        {b.notes && <div className="sm:col-span-2">“{b.notes}”</div>}
      </dl>
      {cancellable &&
        (confirming ? (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <p className="text-sm">Cancel this booking{b.paymentStatus === "paid" ? " and refund the deposit" : ""}?</p>
            <button type="button" disabled={busy} className="btn btn-danger" onClick={async () => (await act({ action: "cancelBooking", bookingId: b.id })) && close()}>
              Yes, cancel it
            </button>
            <button type="button" className="btn btn-plain" onClick={() => setConfirming(false)}>
              Keep it
            </button>
          </div>
        ) : (
          <button type="button" className="btn btn-plain mt-4" onClick={() => setConfirming(true)}>
            Cancel booking
          </button>
        ))}
    </section>
  );
}

/* ---------------- Messages ---------------- */

function MessagesTab({ messages, zone }: { messages: Message[]; zone: string }) {
  return (
    <div>
      <p className="mb-4 max-w-2xl text-sm text-muted">
        What customers would receive. The public demo doesn&apos;t send email, so messages are shown here instead. Each one is stored together with the
        booking change that caused it, so the two can&apos;t get out of step.
      </p>
      {messages.length === 0 && <p className="text-sm text-muted">No messages yet. Make a booking to see its confirmation and reminder.</p>}
      <ul className="space-y-3">
        {messages.map((m) => (
          <li key={m.id} className="card p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="font-semibold">{m.subject}</p>
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${m.sentAt ? "bg-ok-soft text-ok" : "bg-sun-soft text-sun"}`}>
                {m.sentAt ? "Delivered to this page" : `Due ${formatWhen(m.sendAt, zone)}`}
              </span>
            </div>
            <p className="text-xs text-muted">To {m.to}</p>
            <p className="mt-2 whitespace-pre-line text-sm">{m.body}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
