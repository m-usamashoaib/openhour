import { z } from "zod";
import { createBooking } from "@/lib/bookings";
import { businessIdBySlug } from "@/lib/find";
import { fail, handle, ok, originOf, readJson } from "@/lib/http";
import { isTimeZone } from "@/lib/slots";

const Body = z.object({
  serviceId: z.string().uuid("Choose a service."),
  staffId: z.string().uuid().nullable(),
  startsAt: z.number().int().min(0).max(8e12),
  customerName: z.string().trim().min(1, "Enter your name.").max(80, "That name is too long."),
  customerEmail: z.string().trim().max(120).email("Enter a valid email address."),
  customerTimeZone: z.string().refine(isTimeZone, "Choose your time zone."),
  notes: z.string().trim().max(500, "Notes can be up to 500 characters."),
  idempotencyKey: z.string().uuid(),
});

export function POST(request: Request, ctx: RouteContext<"/api/b/[slug]/bookings">) {
  return handle(async () => {
    const id = await businessIdBySlug((await ctx.params).slug);
    if (!id) return fail(404, "That booking page doesn't exist.");
    const input = await readJson(request, Body);
    const { token, checkoutUrl } = await createBooking(id, input, { baseUrl: originOf(request) });
    return ok({ token, checkoutUrl });
  });
}
