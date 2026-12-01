import { bookingByToken } from "@/lib/find";
import { fail, handle } from "@/lib/http";
import { calendar } from "@/lib/ics";

/** One booking as a file any calendar app can open. */
export function GET(_request: Request, ctx: RouteContext<"/api/m/[token]/ics">) {
  return handle(async () => {
    const found = await bookingByToken((await ctx.params).token);
    if (!found || (found.booking.status !== "confirmed" && found.booking.status !== "cancelled"))
      return fail(404, "That booking wasn't found.");
    const { business, booking: b } = found;
    const body = calendar(business.name, [
      {
        uid: `${b.id}@openhour`,
        sequence: b.revision,
        start: b.startsAt,
        end: b.endsAt,
        stamp: Date.now(),
        summary: `${b.serviceName} at ${business.name}`,
        description: `With ${b.staffName}`,
        cancelled: b.status === "cancelled",
      },
    ]);
    return new Response(body, {
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": 'attachment; filename="booking.ics"',
        "Cache-Control": "no-store",
      },
    });
  });
}
