"use client";

import { useState, useSyncExternalStore, type FormEvent } from "react";
import type { Dashboard as Data } from "@/lib/owner";
import { money, type Business, type Service } from "@/lib/types";
import { formatDay, formatMinute, formatTime, fromInput, toInput } from "./client";
import type { Act } from "./dashboard";
import { ZoneSelect } from "./slot-picker";

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/* ---------------- Services ---------------- */

export function ServicesTab({ data, act, busy, takesDeposits }: { data: Data; act: Act; busy: boolean; takesDeposits: boolean }) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      {!takesDeposits && (
        <p className="rounded-lg bg-sun-soft px-4 py-3 text-sm text-sun">
          Stripe isn&apos;t set up on this copy, so services with a deposit are booked without one.
        </p>
      )}
      {data.services.map((s) =>
        editing === s.id ? (
          <ServiceForm key={s.id} service={s} data={data} act={act} busy={busy} done={() => setEditing(null)} />
        ) : (
          <div key={s.id} className="card flex flex-wrap items-center justify-between gap-3 p-4">
            <div>
              <p className="font-semibold">
                {s.name} {!s.active && <span className="text-sm font-normal text-muted">(hidden)</span>}
              </p>
              <p className="text-sm text-muted">
                {s.durationMin} min{s.bufferMin > 0 && ` + ${s.bufferMin} min gap`} · {s.priceCents ? money(s.priceCents, data.business.currency) : "Free"}
                {s.depositCents > 0 && ` · ${money(s.depositCents, data.business.currency)} deposit`} ·{" "}
                {data.staff.filter((p) => p.serviceIds.includes(s.id)).map((p) => p.name).join(", ") || "nobody offers this yet"}
              </p>
            </div>
            <button type="button" className="btn btn-plain" onClick={() => setEditing(s.id)} aria-label={`Edit ${s.name}`}>
              Edit
            </button>
          </div>
        ),
      )}
      {editing === "new" ? (
        <ServiceForm service={null} data={data} act={act} busy={busy} done={() => setEditing(null)} />
      ) : (
        <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>
          Add a service
        </button>
      )}
    </div>
  );
}

function ServiceForm({ service, data, act, busy, done }: { service: Service | null; data: Data; act: Act; busy: boolean; done: () => void }) {
  const [staffIds, setStaffIds] = useState(() => data.staff.filter((p) => (service ? p.serviceIds.includes(service.id) : true)).map((p) => p.id));
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const number = (name: string) => Number(f.get(name));
    const saved = await act({
      action: "saveService",
      id: service?.id ?? null,
      name: String(f.get("name")),
      description: String(f.get("description")),
      durationMin: number("durationMin"),
      bufferMin: number("bufferMin"),
      priceCents: Math.round(number("price") * 100),
      depositCents: Math.round(number("deposit") * 100),
      active: f.get("active") === "on",
      staffIds,
    });
    if (saved) done();
  };
  const numbers: [string, string, number, number, number][] = [
    ["durationMin", "Minutes", service?.durationMin ?? 30, 5, 480],
    ["bufferMin", "Gap after, in minutes", service?.bufferMin ?? 0, 0, 120],
  ];
  return (
    <form onSubmit={submit} className="card space-y-4 p-5" aria-label={service ? `Edit ${service.name}` : "New service"}>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="label">Name</span>
          <input name="name" className="field" required maxLength={80} defaultValue={service?.name} />
        </label>
        <label className="block">
          <span className="label">Description</span>
          <input name="description" className="field" maxLength={400} defaultValue={service?.description} />
        </label>
        {numbers.map(([name, label, value, min, max]) => (
          <label key={name} className="block">
            <span className="label">{label}</span>
            <input name={name} type="number" className="field" required min={min} max={max} step={5} defaultValue={value} />
          </label>
        ))}
        <label className="block">
          <span className="label">Price ({data.business.currency.toUpperCase()})</span>
          <input name="price" type="number" className="field" required min={0} max={10000} step={0.01} defaultValue={(service?.priceCents ?? 0) / 100} />
        </label>
        <label className="block">
          <span className="label">Deposit to book ({data.business.currency.toUpperCase()})</span>
          <input name="deposit" type="number" className="field" required min={0} max={10000} step={0.01} defaultValue={(service?.depositCents ?? 0) / 100} />
        </label>
      </div>
      <fieldset>
        <legend className="label">Who offers it</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          {data.staff.map((p) => (
            <label key={p.id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={staffIds.includes(p.id)}
                onChange={(e) => setStaffIds((ids) => (e.target.checked ? [...ids, p.id] : ids.filter((x) => x !== p.id)))}
              />
              {p.name}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-center gap-2 text-sm">
        <input name="active" type="checkbox" defaultChecked={service?.active ?? true} /> Show on the booking page
      </label>
      <p className="text-xs text-muted">Changes apply to new bookings. Existing ones keep the length and price they were made with.</p>
      <div className="flex gap-3">
        <button type="submit" disabled={busy} className="btn btn-primary">
          Save service
        </button>
        <button type="button" className="btn btn-plain" onClick={done}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/* ---------------- Opening hours and time off ---------------- */

export function HoursTab({ data, act, busy }: { data: Data; act: Act; busy: boolean }) {
  const [staffId, setStaffId] = useState(data.staff[0]?.id ?? "");
  const person = data.staff.find((s) => s.id === staffId);
  const hours = data.hours.filter((h) => h.staffId === staffId);
  if (!person) return <p className="text-sm text-muted">There&apos;s nobody on the team yet.</p>;
  return (
    <div className="space-y-5">
      <label className="block max-w-xs">
        <span className="label">Team member</span>
        <select className="field" value={staffId} onChange={(e) => setStaffId(e.target.value)}>
          {data.staff.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <HoursForm key={`${staffId}|${JSON.stringify(hours)}`} staffId={staffId} initial={hours} act={act} busy={busy} zone={data.business.timeZone} />
      <TimeOffForm key={staffId} staffId={staffId} name={person.name} data={data} act={act} busy={busy} />
    </div>
  );
}

type Shift = { weekday: number; startMin: number; endMin: number };

function HoursForm({ staffId, initial, act, busy, zone }: { staffId: string; initial: Shift[]; act: Act; busy: boolean; zone: string }) {
  const [shifts, setShifts] = useState<Shift[]>(() => initial.map(({ weekday, startMin, endMin }) => ({ weekday, startMin, endMin })));
  const [saved, setSaved] = useState(false);
  const change = (next: Shift[]) => {
    setShifts(next);
    setSaved(false);
  };
  return (
    <section className="card p-5" aria-labelledby="hours-title">
      <h2 id="hours-title" className="font-semibold">
        Weekly hours
      </h2>
      <p className="mb-4 text-sm text-muted">In {zone.replace(/_/g, " ")} time. Existing bookings stay where they are.</p>
      <ul className="divide-y divide-line">
        {DAYS.map((day, i) => {
          const weekday = i + 1;
          const list = shifts.map((s, index) => ({ ...s, index })).filter((s) => s.weekday === weekday);
          return (
            <li key={day} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
              <span className="w-24 text-sm font-medium">{day}</span>
              {list.length === 0 && <span className="text-sm text-muted">Closed</span>}
              {list.map((s, n) => (
                <span key={s.index} className="flex items-center gap-1.5 text-sm">
                  <input
                    type="time"
                    aria-label={`${day} shift ${n + 1} start`}
                    className="field w-auto px-2 py-1"
                    value={toInput(s.startMin)}
                    onChange={(e) => e.target.value && change(shifts.map((x, j) => (j === s.index ? { ...x, startMin: fromInput(e.target.value) } : x)))}
                  />
                  to
                  <input
                    type="time"
                    aria-label={`${day} shift ${n + 1} end`}
                    className="field w-auto px-2 py-1"
                    value={toInput(s.endMin)}
                    onChange={(e) => e.target.value && change(shifts.map((x, j) => (j === s.index ? { ...x, endMin: fromInput(e.target.value, true) } : x)))}
                  />
                  <button type="button" aria-label={`Remove ${day} shift ${n + 1}`} className="px-1 text-muted hover:text-bad" onClick={() => change(shifts.filter((_, j) => j !== s.index))}>
                    ✕
                  </button>
                </span>
              ))}
              <button
                type="button"
                aria-label={`Add a shift on ${day}`}
                className="text-sm text-accent hover:underline"
                onClick={() => {
                  const start = Math.min(Math.max(540, ...list.map((s) => s.endMin + 30)), 1380);
                  change([...shifts, { weekday, startMin: start, endMin: Math.min(start + 180, 1440) }]);
                }}
              >
                + shift
              </button>
            </li>
          );
        })}
      </ul>
      <div className="mt-4 flex items-center gap-3">
        <button type="button" disabled={busy} className="btn btn-primary" onClick={async () => setSaved(await act({ action: "setHours", staffId, hours: shifts }))}>
          Save hours
        </button>
        {saved && <span className="text-sm text-ok">Saved</span>}
      </div>
    </section>
  );
}

function TimeOffForm({ staffId, name, data, act, busy }: { staffId: string; name: string; data: Data; act: Act; busy: boolean }) {
  const zone = data.business.timeZone;
  const [added, setAdded] = useState<string | null>(null);
  const list = data.upcomingTimeOff.filter((t) => t.staffId === staffId);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const action = {
      action: "addTimeOff" as const,
      staffId,
      date: String(f.get("date")),
      startMin: fromInput(String(f.get("start"))),
      endMin: fromInput(String(f.get("end")), true),
      reason: String(f.get("reason")),
    };
    setAdded(null);
    if (await act(action)) setAdded(`Added on ${action.date}, ${formatMinute(action.startMin)} to ${formatMinute(action.endMin)}.`);
  };
  return (
    <section className="card p-5" aria-labelledby="off-title">
      <h2 id="off-title" className="font-semibold">
        Time off
      </h2>
      <p className="mb-4 text-sm text-muted">Blocks out time for {name}. It&apos;s refused if there&apos;s a booking in it, so nobody is stood up.</p>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <label className="block">
          <span className="label">Date</span>
          <input name="date" type="date" className="field" required />
        </label>
        <label className="block">
          <span className="label">From</span>
          <input name="start" type="time" className="field" required defaultValue="12:00" />
        </label>
        <label className="block">
          <span className="label">To</span>
          <input name="end" type="time" className="field" required defaultValue="14:00" />
        </label>
        <label className="block grow">
          <span className="label">Reason (optional)</span>
          <input name="reason" className="field" maxLength={120} />
        </label>
        <button type="submit" disabled={busy} className="btn btn-primary">
          Add time off
        </button>
      </form>
      {added && <p className="mt-3 text-sm text-ok">{added}</p>}
      {list.length > 0 && (
        <ul className="mt-4 space-y-2 text-sm">
          {list.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-3 rounded-lg bg-paper px-3 py-2">
              <span>
                {formatDay(t.startsAt, zone)}, {formatTime(t.startsAt, zone)} to {formatTime(t.endsAt, zone)}
                {t.reason && `: ${t.reason}`}
              </span>
              <button type="button" disabled={busy} className="text-bad hover:underline" onClick={() => act({ action: "removeTimeOff", id: t.id })}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------------- Settings ---------------- */

const STEPS = [5, 10, 15, 20, 30, 60] as const;

export function SettingsTab({ business, feedPath, act, busy }: { business: Business; feedPath: string; act: Act; busy: boolean }) {
  const [zone, setZone] = useState(business.timeZone);
  const [saved, setSaved] = useState(false);
  const origin = useSyncExternalStore(
    () => () => {},
    () => window.location.origin,
    () => "",
  );
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setSaved(
      await act({
        action: "saveSettings",
        name: String(f.get("name")),
        timeZone: zone,
        slotStepMin: Number(f.get("step")) as (typeof STEPS)[number],
        minNoticeMin: Number(f.get("notice")) * 60,
        horizonDays: Number(f.get("horizon")),
        cancelNoticeHours: Number(f.get("cancel")),
      }),
    );
  };
  return (
    <div className="space-y-5">
      <form onSubmit={submit} className="card space-y-4 p-5" aria-label="Settings" onChange={() => setSaved(false)}>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="label">Business name</span>
            <input name="name" className="field" required maxLength={80} defaultValue={business.name} />
          </label>
          <div>
            <label className="label" htmlFor="business-zone">
              Time zone
            </label>
            <ZoneSelect id="business-zone" value={zone} onChange={setZone} />
          </div>
          <label className="block">
            <span className="label">Offer a time every</span>
            <select name="step" className="field" defaultValue={business.slotStepMin}>
              {STEPS.map((s) => (
                <option key={s} value={s}>
                  {s} minutes
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Book at least this many hours ahead</span>
            <input name="notice" type="number" className="field" required min={0} max={336} defaultValue={Math.round(business.minNoticeMin / 60)} />
          </label>
          <label className="block">
            <span className="label">Book up to this many days ahead</span>
            <input name="horizon" type="number" className="field" required min={1} max={365} defaultValue={business.horizonDays} />
          </label>
          <label className="block">
            <span className="label">Hours before that customers can move or cancel</span>
            <input name="cancel" type="number" className="field" required min={0} max={336} defaultValue={business.cancelNoticeHours} />
          </label>
        </div>
        <p className="text-xs text-muted">Changing the time zone keeps existing bookings at the same moment in time, and reads opening hours in the new zone. Bookings keep the
          cancellation terms they were made with.</p>
        <div className="flex items-center gap-3">
          <button type="submit" disabled={busy} className="btn btn-primary">
            Save settings
          </button>
          {saved && <span className="text-sm text-ok">Saved</span>}
        </div>
      </form>
      <section className="card p-5" aria-labelledby="feed-title">
        <h2 id="feed-title" className="font-semibold">
          Calendar feed
        </h2>
        <p className="mb-3 text-sm text-muted">
          Subscribe to this address in Google Calendar, Apple Calendar or Outlook to see bookings there. Anyone who has it can see your bookings, so keep it private.
        </p>
        <input readOnly aria-label="Calendar feed address" className="field font-mono text-xs" value={`${origin}${feedPath}`} onFocus={(e) => e.target.select()} />
        <button type="button" disabled={busy} className="btn btn-plain mt-3" onClick={() => act({ action: "rotateFeed" })}>
          Replace the address
        </button>
      </section>
    </div>
  );
}
