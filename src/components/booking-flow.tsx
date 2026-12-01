"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { money, type Business, type Service, type Staff } from "@/lib/types";
import { api, ApiError, formatDay, formatTime } from "./client";
import { SlotPicker, ZoneSelect } from "./slot-picker";
import { useBrowserZone } from "./use-browser-zone";

type Props = {
  business: Pick<Business, "slug" | "name" | "timeZone" | "currency" | "horizonDays" | "cancelNoticeHours">;
  services: Service[];
  staff: Pick<Staff, "id" | "name" | "color" | "serviceIds">[];
  takesDeposits: boolean;
};

export function BookingFlow({ business, services, staff, takesDeposits }: Props) {
  const router = useRouter();
  const browserZone = useBrowserZone();
  const [chosenZone, setChosenZone] = useState<string | null>(null);
  const zone = chosenZone ?? browserZone;
  const [serviceId, setServiceId] = useState<string | null>(services.length === 1 ? services[0].id : null);
  const [staffId, setStaffId] = useState<string | null>(null);
  const [slot, setSlot] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per attempt. It's kept when the connection drops, because the booking may have
  // been made, and replaced once the server has given an answer.
  const key = useRef<string | null>(null);

  const service = services.find((s) => s.id === serviceId) ?? null;
  const people = staff.filter((p) => serviceId && p.serviceIds.includes(serviceId));
  const deposit = service && takesDeposits ? service.depositCents : 0;

  const choose = (next: { service?: string; staff?: string | null; slot?: number | null }) => {
    if (next.service !== undefined) {
      setServiceId(next.service);
      setStaffId(null);
    }
    if (next.staff !== undefined) setStaffId(next.staff);
    setSlot(next.slot ?? null);
    setError(null);
    key.current = null;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!service || slot === null || !zone || busy) return;
    setBusy(true);
    setError(null);
    key.current ??= crypto.randomUUID();
    try {
      const { token, checkoutUrl } = await api<{ token: string; checkoutUrl: string | null }>(`/api/b/${business.slug}/bookings`, {
        body: {
          serviceId: service.id,
          staffId,
          startsAt: slot,
          customerName: name,
          customerEmail: email,
          customerTimeZone: zone,
          notes,
          idempotencyKey: key.current,
        },
      });
      if (checkoutUrl) window.location.assign(checkoutUrl);
      else router.push(`/m/${token}?new=1`);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
      if (err instanceof ApiError) {
        key.current = null;
        if (err.code === "slot_taken" || err.code === "not_offered") {
          setSlot(null);
          setVersion((v) => v + 1);
        }
      }
    }
  };

  return (
    <div className="space-y-6">
      <section className="card p-5 sm:p-6" aria-labelledby="step-service">
        <h2 id="step-service" className="mb-4 text-lg font-semibold">
          1. What would you like to book?
        </h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {services.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={s.id === serviceId}
              onClick={() => choose({ service: s.id })}
              className={`rounded-xl border p-4 text-left transition ${
                s.id === serviceId ? "border-accent bg-accent-soft ring-1 ring-accent" : "border-line-strong hover:border-accent"
              }`}
            >
              <span className="flex items-baseline justify-between gap-3">
                <span className="font-semibold">{s.name}</span>
                <span className="shrink-0 text-sm tabular-nums">{s.priceCents ? money(s.priceCents, business.currency) : "Free"}</span>
              </span>
              <span className="mt-1 block text-sm text-muted">{s.description}</span>
              <span className="mt-2 block text-xs text-muted">
                {s.durationMin} minutes
                {takesDeposits && s.depositCents > 0 && ` · ${money(s.depositCents, business.currency)} deposit`}
              </span>
            </button>
          ))}
        </div>
      </section>

      {service && zone && (
        <section className="card p-5 sm:p-6" aria-labelledby="step-time">
          <h2 id="step-time" className="mb-4 text-lg font-semibold">
            2. When, and with whom?
          </h2>
          <div className="mb-5 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="with">
                With
              </label>
              <select id="with" value={staffId ?? ""} onChange={(e) => choose({ staff: e.target.value || null })} className="field">
                <option value="">Anyone available</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="zone">
                Your time zone
              </label>
              <ZoneSelect id="zone" value={zone} onChange={setChosenZone} />
            </div>
          </div>
          <SlotPicker
            url={`/api/b/${business.slug}/slots?service=${service.id}${staffId ? `&staff=${staffId}` : ""}`}
            timeZone={zone}
            businessZone={business.timeZone}
            horizonDays={business.horizonDays}
            value={slot}
            onChange={(s) => choose({ slot: s })}
            version={version}
          />
        </section>
      )}

      {error && slot === null && (
        <p role="alert" className="rounded-lg bg-bad-soft px-4 py-3 text-sm text-bad">
          {error}
        </p>
      )}

      {service && zone && slot !== null && (
        <section className="card p-5 sm:p-6" aria-labelledby="step-details">
          <h2 id="step-details" className="mb-1 text-lg font-semibold">
            3. Your details
          </h2>
          <p className="mb-4 text-sm text-muted">
            {service.name}, {formatDay(slot, zone)} at {formatTime(slot, zone)}
          </p>
          <p className="mb-4 rounded-lg bg-sun-soft px-3 py-2 text-sm text-sun">
            This is a public demo, so please don&apos;t enter real personal details. No email is sent.
          </p>
          <form onSubmit={submit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="name">
                  Name
                </label>
                <input id="name" className="field" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
              </div>
              <div>
                <label className="label" htmlFor="email">
                  Email
                </label>
                <input id="email" type="email" className="field" required maxLength={120} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" placeholder="you@example.com" />
              </div>
            </div>
            <div>
              <label className="label" htmlFor="notes">
                Anything we should know? <span className="font-normal text-muted">(optional)</span>
              </label>
              <textarea id="notes" className="field" rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
            {error && (
              <p role="alert" className="rounded-lg bg-bad-soft px-4 py-3 text-sm text-bad">
                {error}
              </p>
            )}
            <button type="submit" disabled={busy} className="btn btn-primary w-full sm:w-auto">
              {busy ? "Booking…" : deposit ? `Pay ${money(deposit, business.currency)} deposit` : "Confirm booking"}
            </button>
            <p className="text-xs text-muted">
              {deposit > 0 && "Your time is held while you pay. Use Stripe's test card 4242 4242 4242 4242; no real money is taken. "}
              You can move or cancel up to {business.cancelNoticeHours} hours before{deposit > 0 && " and get the deposit back"}.
            </p>
          </form>
        </section>
      )}
    </div>
  );
}
