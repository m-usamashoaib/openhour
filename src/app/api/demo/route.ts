import { cookies } from "next/headers";
import { z } from "zod";
import { createDemo, DEMO_HOURS } from "@/lib/demo";
import { SESSION_COOKIE } from "@/lib/find";
import { handle, ok, readJson } from "@/lib/http";
import { isTimeZone } from "@/lib/slots";
import { sessionToken } from "@/lib/tokens";

/** Creates a private demo workspace and signs the visitor in to it. */
export function POST(request: Request) {
  return handle(async () => {
    const { timeZone } = await readJson(request, z.object({ timeZone: z.string().max(60) }));
    const { id, slug } = await createDemo(isTimeZone(timeZone) ? timeZone : "UTC");
    (await cookies()).set(SESSION_COOKIE, sessionToken(id), {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: DEMO_HOURS * 60 * 60,
    });
    return ok({ slug });
  });
}
