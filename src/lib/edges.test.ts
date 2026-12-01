// The edges where outside input comes in: signed links, Stripe webhooks and calendar files.
import assert from "node:assert/strict";
import { test } from "node:test";
import Stripe from "stripe";
import { calendar } from "./ics";
import { BadSignatureError, payments, stripeGateway } from "./payments";
import { feedBusinessId, feedToken, manageToken, sameSecret, sessionToken, verifyFeedToken, verifyManageToken, verifySessionToken } from "./tokens";

process.env.APP_SECRET = "a-secret-for-tests-that-is-long-enough";
const A = "0b9f2c1e-7a55-4d0e-9c3b-1f2e3d4c5b6a";
const B = "1b9f2c1e-7a55-4d0e-9c3b-1f2e3d4c5b6a";

/* ---------------- Signed links ---------------- */

test("a link works for its own id and purpose, and nothing else", () => {
  assert.equal(verifyManageToken(manageToken(A)), A);
  assert.equal(verifySessionToken(sessionToken(A)), A);
  assert.equal(verifyFeedToken(feedToken(A, 3), 3), A);
  assert.equal(verifySessionToken(manageToken(A)), null, "a booking link isn't a session");
  assert.equal(verifyManageToken(sessionToken(A)), null);
  assert.equal(verifyManageToken(feedToken(A, 1)), null);
  assert.equal(verifyFeedToken(feedToken(A, 1), 2), null, "a replaced feed address stops working");
});

test("a link can't be altered, shortened or moved to another id", () => {
  const good = manageToken(A);
  const signature = good.slice(37);
  for (const bad of [
    `${B}.${signature}`,
    good.slice(0, -1),
    `${good}A`,
    `${A}.`,
    `${A}`,
    A + signature,
    "",
    ".",
    `${A}.${"A".repeat(43)}`,
    `${A.toUpperCase()}.${signature}`,
    `${A}.${signature}\n`,
    `x${good}`,
  ])
    assert.equal(verifyManageToken(bad), null, JSON.stringify(bad));
  for (let i = 37; i < good.length; i++) {
    const flipped = good.slice(0, i) + (good[i] === "A" ? "B" : "A") + good.slice(i + 1);
    assert.equal(verifyManageToken(flipped), null);
  }
  assert.equal(feedBusinessId("not-a-uuid"), null);
});

test("links depend on the secret, and a missing or short secret is refused", () => {
  const good = manageToken(A);
  const secret = process.env.APP_SECRET;
  try {
    process.env.APP_SECRET = "a-different-secret-that-is-long-enough";
    assert.equal(verifyManageToken(good), null);
    process.env.APP_SECRET = "short";
    assert.throws(() => manageToken(A), /APP_SECRET/);
    delete process.env.APP_SECRET;
    assert.throws(() => verifyManageToken(good), /APP_SECRET/);
  } finally {
    process.env.APP_SECRET = secret;
  }
});

test("secrets are compared exactly", () => {
  assert.ok(sameSecret("Bearer abc", "Bearer abc"));
  for (const bad of ["", "Bearer ab", "Bearer abcd", "bearer abc"]) assert.ok(!sameSecret(bad, "Bearer abc"));
});

/* ---------------- Stripe ---------------- */

const HOOK = "whsec_test";
const gateway = stripeGateway("sk_test_x", HOOK);
const stripe = new Stripe("sk_test_x");
const event = (type: string, over: object = {}) =>
  JSON.stringify({
    id: "evt_1",
    object: "event",
    type,
    data: {
      object: {
        id: "cs_1",
        object: "checkout.session",
        payment_status: "paid",
        payment_intent: "pi_1",
        amount_total: 2000,
        currency: "usd",
        metadata: { app: "openhour", booking_id: A, business_id: B },
        ...over,
      },
    },
  });
const signed = (payload: string, secret = HOOK, timestamp?: number) => stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp });

test("a genuine payment is understood", () => {
  const body = event("checkout.session.completed");
  assert.deepEqual(gateway.parseWebhook(body, signed(body)), {
    type: "paid",
    eventId: "evt_1",
    businessId: B,
    bookingId: A,
    sessionId: "cs_1",
    paymentId: "pi_1",
    amountCents: 2000,
    currency: "usd",
  });
  const later = event("checkout.session.async_payment_succeeded");
  assert.equal(gateway.parseWebhook(later, signed(later)).type, "paid");
  const gone = event("checkout.session.expired", { payment_status: "unpaid" });
  assert.equal(gateway.parseWebhook(gone, signed(gone)).type, "expired");
});

test("forged, altered and replayed events are refused", () => {
  const body = event("checkout.session.completed");
  const header = signed(body);
  for (const [payload, signature] of [
    [body, ""],
    [body, "t=1,v1=abc"],
    [body, signed(body, "whsec_other")],
    [body.replace("2000", "1"), header],
    [`${body} `, header],
    [body, signed(body, HOOK, Math.floor(Date.now() / 1000) - 3600)], // an old one sent again
  ])
    assert.throws(() => gateway.parseWebhook(payload, signature), BadSignatureError);
});

test("events that aren't a completed payment for this app are ignored", () => {
  const ignored = [
    event("checkout.session.completed", { payment_status: "unpaid" }),
    event("checkout.session.completed", { payment_intent: null }),
    event("checkout.session.completed", { metadata: {} }),
    event("checkout.session.completed", { metadata: { app: "another-app", booking_id: A, business_id: B } }),
    event("checkout.session.async_payment_failed", { payment_status: "unpaid" }),
    event("payment_intent.succeeded"),
  ];
  for (const body of ignored) assert.equal(gateway.parseWebhook(body, signed(body)).type, "ignored", body);
});

test("live Stripe keys are refused, and deposits are off without both settings", () => {
  for (const key of ["sk_live_abc", "rk_live_abc", "pk_test_abc", ""]) assert.throws(() => stripeGateway(key, HOOK), /test-mode/);
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  assert.equal(payments(), null);
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
  assert.equal(payments(), null, "a key without the webhook secret couldn't confirm payments");
  process.env.STRIPE_WEBHOOK_SECRET = HOOK;
  assert.ok(payments());
  process.env.STRIPE_SECRET_KEY = "sk_live_x";
  assert.throws(() => payments(), /test-mode/);
});

/* ---------------- Calendar files ---------------- */

const at = Date.parse("2026-12-07T09:30:00Z");
const base = { uid: "1@openhour", sequence: 2, start: at, end: at + 3_600_000, stamp: at, summary: "Massage" };
const unfold = (s: string) => s.replace(/\r\n /g, "");

test("calendar files have the required structure, in UTC", () => {
  const out = calendar("Tidewell", [base, { ...base, uid: "2@openhour", cancelled: true }]);
  const lines = out.split("\r\n");
  assert.equal(lines[0], "BEGIN:VCALENDAR");
  assert.equal(out.endsWith("END:VCALENDAR\r\n"), true);
  for (const l of ["UID:1@openhour", "SEQUENCE:2", "DTSTART:20261207T093000Z", "DTEND:20261207T103000Z", "STATUS:CONFIRMED", "STATUS:CANCELLED"]) assert.ok(lines.includes(l), l);
  assert.equal(lines.filter((l) => l === "BEGIN:VEVENT").length, 2);
});

test("text that someone typed can't add lines or properties of its own", () => {
  const nasty = "x\r\nEND:VEVENT\nBEGIN:VEVENT\rATTACH:http://evil\u0000 ;,\\";
  const out = calendar(nasty, [{ ...base, summary: nasty, description: nasty, location: nasty }]);
  const lines = unfold(out).split(/\r\n|\r|\n/);
  assert.equal(lines.filter((l) => l === "BEGIN:VEVENT").length, 1);
  assert.equal(lines.filter((l) => l === "END:VEVENT").length, 1);
  assert.ok(!lines.some((l) => l.startsWith("ATTACH")));
  assert.ok(!out.includes("\u0000"));
  const summary = lines.find((l) => l.startsWith("SUMMARY:"))!;
  assert.ok(summary.includes("\\;\\,\\\\"));
});

test("long lines are folded at 75 bytes without splitting a character", () => {
  const summary = "مساج رياضي 💆‍♀️ ".repeat(20);
  const out = calendar("T", [{ ...base, summary }]);
  for (const line of out.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, `${Buffer.byteLength(line)} bytes`);
  assert.ok(!out.includes("�"));
  assert.ok(unfold(out).includes(`SUMMARY:${summary}`));
});
