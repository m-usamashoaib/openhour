// A stand-in for the parts of Stripe the app uses: it creates checkout pages, honours
// idempotency keys, takes "payments", sends signed webhooks and records refunds.
import { createServer, type IncomingMessage } from "node:http";
import Stripe from "stripe";
import { STRIPE_URL, WEBHOOK_SECRET } from "./settings";

type Session = { id: string; url: string; status: "open" | "complete" | "expired"; amount: number; metadata: Record<string, string>; success: string; cancel: string };

export function startFakeStripe(port: number, webhookUrl: string) {
  const stripe = new Stripe("sk_test_fake");
  const sessions = new Map<string, Session>();
  const byKey = new Map<string, { body: string; response: unknown }>();
  const refunds: string[] = [];
  let count = 0;

  const read = async (req: IncomingMessage) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    return body;
  };
  const webhook = async (type: string, s: Session, id = `evt_${s.id}_${type}`) => {
    const payload = JSON.stringify({
      id,
      object: "event",
      type,
      data: {
        object: {
          id: s.id,
          object: "checkout.session",
          payment_status: s.status === "complete" ? "paid" : "unpaid",
          payment_intent: s.status === "complete" ? `pi_${s.id}` : null,
          amount_total: s.amount,
          currency: "usd",
          metadata: s.metadata,
        },
      },
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    const res = await fetch(webhookUrl, { method: "POST", body: payload, headers: { "stripe-signature": signature } });
    if (!res.ok) console.error("webhook refused", res.status, await res.text());
  };

  createServer(async (req, res) => {
    const url = new URL(req.url!, STRIPE_URL);
    const body = await read(req);
    const json = (status: number, data: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    const error = (message: string) => json(400, { error: { type: "invalid_request_error", message } });

    // The API
    if (url.pathname.startsWith("/v1/") && req.method === "POST") {
      const key = req.headers["idempotency-key"] as string | undefined;
      const seen = key ? byKey.get(key) : undefined;
      if (seen) return seen.body === body ? json(200, seen.response) : error("Idempotency key reused with different parameters");
      const form = new URLSearchParams(body);
      const done = (data: unknown) => {
        if (key) byKey.set(key, { body, response: data });
        return json(200, data);
      };
      if (url.pathname === "/v1/checkout/sessions") {
        if (Number(form.get("expires_at")) < Date.now() / 1000 + 30 * 60) return error("expires_at must be at least 30 minutes away");
        // Left on, real Stripe may charge in the visitor's currency, so the amount wouldn't match.
        if (form.get("adaptive_pricing[enabled]") !== "false") return error("This app must switch adaptive pricing off");
        const id = `cs_test_${++count}`;
        const s: Session = {
          id,
          url: `${STRIPE_URL}/pay/${id}`,
          status: "open",
          amount: Number(form.get("line_items[0][price_data][unit_amount]")),
          metadata: Object.fromEntries(["app", "booking_id", "business_id"].map((k) => [k, form.get(`metadata[${k}]`) ?? ""])),
          success: form.get("success_url")!,
          cancel: form.get("cancel_url")!,
        };
        sessions.set(id, s);
        return done({ id, object: "checkout.session", url: s.url });
      }
      const expire = url.pathname.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/);
      if (expire) {
        const s = sessions.get(expire[1]);
        if (!s || s.status !== "open") return error("This session isn't open");
        s.status = "expired";
        void webhook("checkout.session.expired", s);
        return done({ id: s.id, object: "checkout.session" });
      }
      if (url.pathname === "/v1/refunds") {
        refunds.push(form.get("payment_intent")!);
        return done({ id: `re_${refunds.length}`, object: "refund" });
      }
      return error(`Unknown path ${url.pathname}`);
    }

    // The payment page
    const pay = url.pathname.match(/^\/pay\/([^/]+)$/);
    const session = pay && sessions.get(pay[1]);
    if (session && req.method === "GET") {
      const page =
        session.status === "open"
          ? `<h1>Pay $${session.amount / 100}</h1><form method="post"><button>Pay now</button></form><a href="${session.cancel}">Back</a>`
          : `<h1>This payment page is ${session.status}</h1>`;
      return res.writeHead(200, { "Content-Type": "text/html" }).end(page);
    }
    if (session && req.method === "POST") {
      if (session.status !== "open") return res.writeHead(409).end("Closed");
      session.status = "complete";
      // As Stripe does: the customer is sent back straight away, and the webhook follows,
      // sometimes more than once.
      setTimeout(async () => {
        await webhook("checkout.session.completed", session);
        await webhook("checkout.session.completed", session);
      }, 1200);
      return res.writeHead(303, { Location: session.success }).end();
    }

    // For the tests to look at
    if (url.pathname === "/test/refunds") return json(200, refunds);
    if (url.pathname === "/test/sessions") return json(200, [...sessions.values()]);
    res.writeHead(404).end();
  }).listen(port, "localhost");
}
