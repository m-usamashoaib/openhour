// Helpers for the browser. No React here, so they can be tested on their own.

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Fetches JSON. Errors the server explained become an ApiError; a lost connection stays a plain Error. */
export async function api<T>(url: string, init?: { body?: unknown; signal?: AbortSignal }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init?.body === undefined ? "GET" : "POST",
      headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init?.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new Error("Couldn't reach the server. Check your connection and try again.");
  }
  let data: { error?: string; code?: string } | undefined;
  try {
    data = await res.json();
  } catch (err) {
    // A request can also be cancelled, or cut off, while its answer is still arriving.
    if ((err as Error).name === "AbortError") throw err;
    if (res.ok) throw new Error("The connection was lost. Please try again.");
  }
  if (!res.ok) throw new ApiError(data?.error ?? "Something went wrong. Please try again.", res.status, data?.code);
  return data as T;
}

export const formatTime = (t: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(t);

export const formatDay = (t: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(t);

/** A calendar date such as 2026-12-07, in words. It has no time zone, so none is applied. */
export const formatDate = (date: string, options: Intl.DateTimeFormatOptions = { weekday: "long", month: "long", day: "numeric" }) =>
  new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

/** Minutes after midnight on the wall clock. */
export function minuteOfDay(t: number, timeZone: string): number {
  const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t).split(":");
  return Number(h) * 60 + Number(m);
}

export const formatMinute = (m: number) => {
  const h = Math.floor(m / 60) % 24;
  return `${h % 12 || 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

export const toInput = (m: number) => (m >= 1440 ? "23:59" : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
/** The end of the day can't be typed into a time field, so 23:59 means midnight. */
export const fromInput = (value: string, end = false) => {
  const [h, m] = value.split(":").map(Number);
  const total = h * 60 + m;
  return end && total === 1439 ? 1440 : total;
};
