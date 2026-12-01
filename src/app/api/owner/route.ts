import { after } from "next/server";
import { ownerBusiness } from "@/lib/find";
import { fail, handle, ok, readJson, readRange } from "@/lib/http";
import { recentMessages, sendDueMessages } from "@/lib/messages";
import { loadDashboard, OwnerAction, runOwnerAction } from "@/lib/owner";

/** The dashboard's data for a span of days. */
export function GET(request: Request) {
  return handle(async () => {
    const business = await ownerBusiness();
    if (!business) return fail(401, "Your demo workspace has expired. Start a new one from the home page.");
    const { start, end } = readRange(new URL(request.url).searchParams);
    // The demo has no always-on worker, so messages also go out when the owner looks.
    await sendDueMessages(business.id);
    return ok({ ...(await loadDashboard(business.id, start, end)), messages: await recentMessages(business.id) });
  });
}

export function POST(request: Request) {
  return handle(async () => {
    const business = await ownerBusiness();
    if (!business) return fail(401, "Your demo workspace has expired. Start a new one from the home page.");
    await runOwnerAction(business.id, await readJson(request, OwnerAction));
    after(() => sendDueMessages(business.id).catch((err) => console.error(err)));
    return ok({ done: true });
  });
}
