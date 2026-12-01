import "server-only";
import { cookies } from "next/headers";
import { withoutTenant, withTenant } from "./db";
import { loadBooking, loadBusiness } from "./records";
import { feedBusinessId, isUuid, verifyFeedToken, verifyManageToken, verifySessionToken } from "./tokens";
import type { Booking, Business } from "./types";

// Working out which business a request is about. Everything after that runs as that business.

export const SESSION_COOKIE = "openhour_session";

const lookup = (sql: string, value: string) =>
  withoutTenant(async (tx) => (await tx.query<{ id: string | null }>(sql, [value]))[0]?.id ?? null);

const live = (b: Business | null) => (b && (b.expiresAt === null || b.expiresAt > Date.now()) ? b : null);

/** The workspace the signed-in owner's cookie belongs to. */
export async function ownerBusiness(): Promise<Business | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const id = token ? verifySessionToken(token) : null;
  return id ? live(await withTenant(id, loadBusiness)) : null;
}

export async function businessIdBySlug(slug: string): Promise<string | null> {
  return /^[a-z0-9][a-z0-9-]{2,60}$/.test(slug) ? lookup("SELECT find_business_by_slug($1) AS id", slug) : null;
}

/** The booking a customer's private link is for. */
export async function bookingByToken(token: string): Promise<{ business: Business; booking: Booking } | null> {
  const bookingId = verifyManageToken(token);
  if (!bookingId) return null;
  const businessId = await lookup("SELECT find_business_by_booking($1) AS id", bookingId);
  if (!businessId) return null;
  return withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const booking = await loadBooking(tx, bookingId);
    return business && booking ? { business, booking } : null;
  });
}

export async function businessByFeed(token: string): Promise<Business | null> {
  const id = feedBusinessId(token);
  if (!id || !isUuid(id)) return null;
  const business = live(await withTenant(id, loadBusiness));
  return business && verifyFeedToken(token, business.feedVersion) ? business : null;
}
