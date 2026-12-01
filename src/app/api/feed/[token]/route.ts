import { withTenant } from "@/lib/db";
import { businessByFeed } from "@/lib/find";
import { fail, handle } from "@/lib/http";
import { calendar } from "@/lib/ics";
import { loadBookings } from "@/lib/records";

const DAY = 24 * 60 * 60 * 1000;

/** The business's calendar, for Google, Apple or Outlook to subscribe to. */
export function GET(_request: Request, ctx: RouteContext<"/api/feed/[token]">) {
  return handle(async () => {
    const business = await businessByFeed((await ctx.params).token);
    if (!business) return fail(404, "That calendar wasn't found.");
    const now = Date.now();
    const bookings = await withTenant(business.id, (tx) => loadBookings(tx, now - 30 * DAY, now + 366 * DAY));
    const body = calendar(
      business.name,
      bookings
        .filter((b) => b.status === "confirmed")
        .map((b) => ({
          uid: `${b.id}@openhour`,
          sequence: b.revision,
          start: b.startsAt,
          end: b.endsAt,
          stamp: now,
          summary: `${b.serviceName}: ${b.customerName}`,
          description: [`With ${b.staffName}`, b.customerEmail, b.notes].filter(Boolean).join("\n"),
        })),
    );
    return new Response(body, { headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-store" } });
  });
}
