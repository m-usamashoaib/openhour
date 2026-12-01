"use client";

import { useEffect, useMemo, useState } from "react";
import { addDays, dateIn, dayInterval } from "@/lib/slots";
import { api, formatDate, formatTime } from "./client";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const monthOf = (date: string) => date.slice(0, 7);
const shiftMonth = (month: string, by: number) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
};
/** Monday is 0. */
const weekdayOf = (date: string) => (new Date(`${date}T00:00Z`).getUTCDay() + 6) % 7;

type Props = {
  /** Address of the slots endpoint, without the range. */
  url: string;
  timeZone: string;
  businessZone: string;
  horizonDays: number;
  value: number | null;
  onChange: (slot: number | null) => void;
  /** Changing this loads the times again. */
  version?: number;
};

type Loaded = { key: string; slots: number[]; error: string | null };

/** A month of dates and the times on the chosen one, all in the visitor's time zone. */
export function SlotPicker({ url, timeZone, businessZone, horizonDays, value, onChange, version = 0 }: Props) {
  const [now] = useState(() => Date.now());
  const today = dateIn(timeZone, now);
  const lastDate = addDays(today, horizonDays);
  const [month, setMonth] = useState(() => monthOf(value ? dateIn(timeZone, value) : today));
  const [picked, setPicked] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  const key = `${url}|${timeZone}|${month}|${version}`;
  useEffect(() => {
    const first = `${month}-01`;
    const start = dayInterval(first, timeZone).start;
    const end = dayInterval(`${shiftMonth(month, 1)}-01`, timeZone).start;
    const controller = new AbortController();
    api<{ slots: number[] }>(`${url}${url.includes("?") ? "&" : "?"}from=${start}&to=${end}`, { signal: controller.signal })
      .then(({ slots }) => setLoaded({ key, slots, error: null }))
      .catch((err: Error) => {
        // A request replaced by a newer one isn't an error, and its answer isn't wanted.
        if (err.name !== "AbortError") setLoaded({ key, slots: [], error: err.message });
      });
    return () => controller.abort();
  }, [key, url, timeZone, month]);

  const current = loaded?.key === key ? loaded : null;
  const byDate = useMemo(() => {
    const map = new Map<string, number[]>();
    for (const s of current?.slots ?? []) {
      const d = dateIn(timeZone, s);
      map.set(d, [...(map.get(d) ?? []), s]);
    }
    return map;
  }, [current, timeZone]);

  const [year, monthNumber] = month.split("-").map(Number);
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const days = Array.from({ length: dayCount }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
  const date = picked && byDate.has(picked) ? picked : ([...byDate.keys()].sort()[0] ?? null);
  const times = date ? (byDate.get(date) ?? []) : [];

  return (
    <div className="grid gap-6 md:grid-cols-[minmax(0,340px)_1fr]">
      <div>
        <div className="mb-3 flex items-center justify-between">
          <button type="button" aria-label="Previous month" disabled={month <= monthOf(today)} onClick={() => setMonth(shiftMonth(month, -1))} className="btn btn-plain px-3 py-1.5">
            ‹
          </button>
          <p className="font-semibold" aria-live="polite">
            {formatDate(`${month}-01`, { month: "long", year: "numeric" })}
          </p>
          <button type="button" aria-label="Next month" disabled={month >= monthOf(lastDate)} onClick={() => setMonth(shiftMonth(month, 1))} className="btn btn-plain px-3 py-1.5">
            ›
          </button>
        </div>
        <div className="grid grid-cols-7 gap-1 text-center text-xs text-muted" aria-hidden>
          {WEEKDAYS.map((w) => (
            <span key={w} className="py-1">
              {w}
            </span>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1" aria-busy={!current}>
          {days.map((d, i) => {
            const open = byDate.has(d);
            const selected = d === date;
            return (
              <button
                key={d}
                type="button"
                style={i === 0 ? { gridColumnStart: weekdayOf(d) + 1 } : undefined}
                disabled={!open}
                aria-pressed={selected}
                aria-label={formatDate(d)}
                onClick={() => {
                  setPicked(d);
                  onChange(null);
                }}
                className={`aspect-square rounded-lg text-sm font-medium transition ${
                  selected
                    ? "bg-accent text-white"
                    : open
                      ? "bg-accent-soft text-accent-strong hover:bg-accent hover:text-white"
                      : "text-line-strong"
                }`}
              >
                {Number(d.slice(8))}
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-w-0">
        <p className="mb-3 font-semibold">{date ? formatDate(date) : "Times"}</p>
        {!current && <p className="text-sm text-muted">Checking availability…</p>}
        {current?.error && <p className="rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{current.error}</p>}
        {current && !current.error && times.length === 0 && (
          <p className="text-sm text-muted">No times left this month. Try the next one.</p>
        )}
        <div className="grid max-h-80 grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3" role="group" aria-label="Available times">
          {times.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={t === value}
              onClick={() => onChange(t)}
              data-slot={t}
              className={`rounded-lg border px-2 py-2.5 text-sm font-medium tabular-nums transition ${
                t === value ? "border-accent bg-accent text-white" : "border-line-strong bg-white hover:border-accent hover:text-accent"
              }`}
            >
              {formatTime(t, timeZone)}
            </button>
          ))}
        </div>
        {times.length > 0 && timeZone !== businessZone && (
          <p className="mt-3 text-xs text-muted">
            Shown in your time zone. {value ? `That's ${formatTime(value, businessZone)} on ${formatDate(dateIn(businessZone, value))} at the business (${businessZone.replace(/_/g, " ")}).` : ""}
          </p>
        )}
      </div>
    </div>
  );
}

export function ZoneSelect({ value, onChange, id }: { value: string; onChange: (zone: string) => void; id: string }) {
  const zones = useMemo(() => {
    const list = Intl.supportedValuesOf("timeZone");
    return list.includes(value) ? list : [value, ...list];
  }, [value]);
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="field">
      {zones.map((z) => (
        <option key={z} value={z}>
          {z.replace(/_/g, " ")}
        </option>
      ))}
    </select>
  );
}
