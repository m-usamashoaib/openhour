import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function secret(): string {
  const value = process.env.APP_SECRET;
  if (!value || value.length < 32) throw new Error("APP_SECRET must be set to at least 32 characters. See .env.example.");
  return value;
}

/**
 * Links and cookies are "<id>.<signature>". The signature covers what the link is for, so
 * a link for one purpose never works for another, and nobody can make one from an id.
 */
function sign(purpose: string, id: string): string {
  return createHmac("sha256", secret()).update(`${purpose}:${id}`).digest("base64url");
}

function make(purpose: string, id: string): string {
  return `${id}.${sign(purpose, id)}`;
}

function idFrom(token: string): string | null {
  const id = token.slice(0, 36);
  return token[36] === "." && UUID.test(id) ? id : null;
}

function verify(purpose: string, token: string): string | null {
  const id = idFrom(token);
  if (!id) return null;
  const given = Buffer.from(token.slice(37));
  const expected = Buffer.from(sign(purpose, id));
  return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
}

export const isUuid = (value: string) => UUID.test(value);

/** The customer's private link to one booking. */
export const manageToken = (bookingId: string) => make("manage", bookingId);
export const verifyManageToken = (token: string) => verify("manage", token);

/** The owner's session cookie for their workspace. */
export const sessionToken = (businessId: string) => make("session", businessId);
export const verifySessionToken = (token: string) => verify("session", token);

/** The private calendar feed. Raising the business's feed_version makes old links stop working. */
export const feedToken = (businessId: string, version: number) => make(`feed:${version}`, businessId);
export const feedBusinessId = (token: string) => idFrom(token);
export const verifyFeedToken = (token: string, version: number) => verify(`feed:${version}`, token);

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
