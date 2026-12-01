import "server-only";
import { z } from "zod";
import { BookingError } from "./bookings";
import { DemoLimitError } from "./demo";
import { OwnerError } from "./owner";

const STATUS: Record<BookingError["code"], number> = {
  not_found: 404,
  slot_taken: 409,
  not_offered: 409,
  too_late: 409,
  wrong_state: 409,
  limit: 429,
  payment_failed: 502,
};

export const fail = (status: number, error: string, code?: string) => Response.json({ error, code }, { status, headers: { "Cache-Control": "no-store" } });
export const ok = (data: unknown) => Response.json(data, { headers: { "Cache-Control": "no-store" } });

/** Runs a route and turns the errors it can raise into responses. Anything else is a bug and stays vague. */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BookingError) return fail(STATUS[err.code], err.message, err.code);
    if (err instanceof OwnerError) return fail(400, err.message);
    if (err instanceof DemoLimitError) return fail(429, err.message);
    if (err instanceof BadRequest) return fail(400, err.message);
    console.error(err);
    return fail(500, "Something went wrong. Please try again.");
  }
}

export class BadRequest extends Error {}

/**
 * Only JSON is accepted: a form on another site can't send it without permission, so it
 * can't act with the owner's cookie.
 */
export async function readJson<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S>> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new BadRequest("Send JSON.");
  const raw = await request.text();
  if (raw.length > 20_000) throw new BadRequest("That's too much data.");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new BadRequest("Send valid JSON.");
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? "Check what you entered.");
  return parsed.data;
}

const MAX_RANGE = 45 * 24 * 60 * 60 * 1000;

/** The from and to of a request, in epoch milliseconds. */
export function readRange(params: URLSearchParams): { start: number; end: number } {
  const start = Number(params.get("from"));
  const end = Number(params.get("to"));
  const limit = 8e12; // some time in the 23rd century
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > limit || start >= end || end - start > MAX_RANGE)
    throw new BadRequest("Choose a valid range of dates.");
  return { start, end };
}

export const originOf = (request: Request) => new URL(request.url).origin;
