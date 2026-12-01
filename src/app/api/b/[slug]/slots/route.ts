import { availability } from "@/lib/bookings";
import { businessIdBySlug } from "@/lib/find";
import { BadRequest, fail, handle, ok, readRange } from "@/lib/http";
import { isUuid } from "@/lib/tokens";

/** Bookable start times for a service within a range of instants. */
export function GET(request: Request, ctx: RouteContext<"/api/b/[slug]/slots">) {
  return handle(async () => {
    const id = await businessIdBySlug((await ctx.params).slug);
    if (!id) return fail(404, "That booking page doesn't exist.");
    const params = new URL(request.url).searchParams;
    const serviceId = params.get("service") ?? "";
    const staffId = params.get("staff") || null;
    if (!isUuid(serviceId) || (staffId && !isUuid(staffId))) throw new BadRequest("Choose a service.");
    return ok({ slots: await availability(id, { serviceId, staffId, range: readRange(params) }) });
  });
}
