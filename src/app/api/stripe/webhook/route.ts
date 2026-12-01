import { recordCheckoutExpired, recordPayment } from "@/lib/bookings";
import { fail, handle, ok } from "@/lib/http";
import { BadSignatureError, payments, type PaymentEvent } from "@/lib/payments";
import { isUuid } from "@/lib/tokens";

/** Stripe tells us about payments here. A response other than 2xx makes it try again later. */
export function POST(request: Request) {
  return handle(async () => {
    const gateway = payments();
    if (!gateway) return fail(503, "Payments aren't set up.");
    let event: PaymentEvent;
    try {
      // The signature covers the exact bytes, so the body must not be parsed first.
      event = gateway.parseWebhook(await request.text(), request.headers.get("stripe-signature") ?? "");
    } catch (err) {
      if (err instanceof BadSignatureError) return fail(400, "Bad signature.");
      throw err;
    }
    if (event.type === "ignored" || !isUuid(event.businessId) || !isUuid(event.bookingId)) return ok({ result: "ignored" });
    if (event.type === "expired") {
      await recordCheckoutExpired(event.businessId, event.bookingId);
      return ok({ result: "expired" });
    }
    return ok({ result: await recordPayment(event.businessId, event, { gateway }) });
  });
}
