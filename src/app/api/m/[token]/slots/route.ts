import { moveOptions } from "@/lib/bookings";
import { bookingByToken } from "@/lib/find";
import { fail, handle, ok, readRange } from "@/lib/http";

/** Times this booking could be moved to. */
export function GET(request: Request, ctx: RouteContext<"/api/m/[token]/slots">) {
  return handle(async () => {
    const found = await bookingByToken((await ctx.params).token);
    if (!found) return fail(404, "That booking wasn't found.");
    const range = readRange(new URL(request.url).searchParams);
    return ok({ slots: await moveOptions(found.business.id, found.booking.id, range) });
  });
}
