import { z } from "zod";
import { cancelBooking, rescheduleBooking, resumeCheckout } from "@/lib/bookings";
import { bookingByToken } from "@/lib/find";
import { fail, handle, ok, originOf, readJson } from "@/lib/http";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("cancel") }),
  z.object({ action: z.literal("move"), startsAt: z.number().int().min(0).max(8e12) }),
  z.object({ action: z.literal("pay") }),
]);

/** What a customer can do with the private link to their booking. */
export function POST(request: Request, ctx: RouteContext<"/api/m/[token]">) {
  return handle(async () => {
    const found = await bookingByToken((await ctx.params).token);
    if (!found) return fail(404, "That booking wasn't found.");
    const { business, booking } = found;
    const body = await readJson(request, Body);
    if (body.action === "cancel") await cancelBooking(business.id, booking.id, "customer");
    else if (body.action === "move") await rescheduleBooking(business.id, booking.id, body.startsAt);
    else {
      const url = await resumeCheckout(business.id, booking.id, { baseUrl: originOf(request) });
      return url ? ok({ checkoutUrl: url }) : fail(409, "This booking is no longer waiting for a deposit.");
    }
    return ok({ done: true });
  });
}
