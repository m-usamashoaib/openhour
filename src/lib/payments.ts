import "server-only";
import Stripe from "stripe";

export type CheckoutRequest = {
  bookingId: string;
  businessId: string;
  description: string;
  amountCents: number;
  currency: string;
  email: string;
  /** When Stripe stops accepting the payment, in epoch milliseconds. */
  expiresAt: number;
  returnUrl: string;
};

/** The parts of a Stripe event this app acts on. */
export type PaymentEvent =
  | { type: "paid"; eventId: string; businessId: string; bookingId: string; sessionId: string; paymentId: string; amountCents: number; currency: string }
  | { type: "expired"; eventId: string; businessId: string; bookingId: string; sessionId: string }
  | { type: "ignored" };

/** Everything the app needs from a payment provider, so tests can use a fake one. */
export type PaymentGateway = {
  createCheckout: (req: CheckoutRequest) => Promise<{ id: string; url: string }>;
  expireCheckout: (sessionId: string) => Promise<void>;
  refund: (paymentId: string) => Promise<void>;
  parseWebhook: (rawBody: string, signature: string) => PaymentEvent;
};

export class BadSignatureError extends Error {}

/** `apiUrl` points somewhere other than Stripe, such as a stand-in server in tests. */
export function stripeGateway(apiKey: string, webhookSecret: string, apiUrl?: string): PaymentGateway {
  // This is a public demo. A live key here would charge visitors real money.
  if (!/^(sk|rk)_test_/.test(apiKey)) throw new Error("STRIPE_SECRET_KEY must be a test-mode key (sk_test_ or rk_test_).");
  const custom = apiUrl ? new URL(apiUrl) : null;
  const stripe = new Stripe(
    apiKey,
    custom ? { host: custom.hostname, port: custom.port, protocol: custom.protocol === "http:" ? "http" : "https" } : {},
  );

  return {
    async createCheckout(req) {
      const session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          customer_email: req.email,
          line_items: [
            {
              quantity: 1,
              price_data: { currency: req.currency, unit_amount: req.amountCents, product_data: { name: req.description } },
            },
          ],
          metadata: { app: "openhour", booking_id: req.bookingId, business_id: req.businessId },
          // Otherwise Stripe may offer to charge in the visitor's own currency, at its own rate,
          // and the amount would no longer be the deposit that was agreed.
          adaptive_pricing: { enabled: false },
          expires_at: Math.floor(req.expiresAt / 1000),
          success_url: `${req.returnUrl}?paid=1`,
          cancel_url: `${req.returnUrl}?unpaid=1`,
        },
        // A retried request gets the same checkout page back instead of a second one.
        { idempotencyKey: `checkout:${req.bookingId}` },
      );
      if (!session.url) throw new Error("Stripe returned a checkout session without a URL");
      return { id: session.id, url: session.url };
    },

    async expireCheckout(sessionId) {
      await stripe.checkout.sessions.expire(sessionId);
    },

    async refund(paymentId) {
      await stripe.refunds.create({ payment_intent: paymentId }, { idempotencyKey: `refund:${paymentId}` });
    },

    parseWebhook(rawBody, signature) {
      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
      } catch {
        throw new BadSignatureError("Invalid Stripe signature");
      }
      if (!event.type.startsWith("checkout.session.")) return { type: "ignored" };
      const session = event.data.object as Stripe.Checkout.Session;
      const { app, booking_id: bookingId, business_id: businessId } = session.metadata ?? {};
      if (app !== "openhour" || !bookingId || !businessId) return { type: "ignored" };
      const base = { eventId: event.id, businessId, bookingId, sessionId: session.id };

      if (event.type === "checkout.session.expired") return { type: "expired", ...base };
      const settled = event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded";
      const paymentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
      // "completed" can also mean "promised, not paid yet"; only money that has arrived counts.
      if (!settled || session.payment_status !== "paid" || !paymentId) return { type: "ignored" };
      return { type: "paid", ...base, paymentId, amountCents: session.amount_total ?? 0, currency: session.currency ?? "" };
    },
  };
}

let cached: { key: string; gateway: PaymentGateway } | undefined;

/** The configured gateway, or null when Stripe isn't set up and deposits are switched off. */
export function payments(): PaymentGateway | null {
  const key = process.env.STRIPE_SECRET_KEY;
  const hook = process.env.STRIPE_WEBHOOK_SECRET;
  if (!key || !hook) return null;
  if (cached?.key !== key + hook) cached = { key: key + hook, gateway: stripeGateway(key, hook, process.env.STRIPE_API_URL) };
  return cached.gateway;
}
