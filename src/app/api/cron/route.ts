import { releaseHolds, settleRefund } from "@/lib/bookings";
import { withoutTenant, withTenant } from "@/lib/db";
import { fail, handle, ok } from "@/lib/http";
import { sendDueMessages } from "@/lib/messages";
import { sameSecret } from "@/lib/tokens";

export const maxDuration = 60;

/** Scheduled clean-up: due messages, refunds to retry, unpaid holds and expired demos. */
export function GET(request: Request) {
  return handle(async () => {
    const secret = process.env.CRON_SECRET;
    const given = request.headers.get("authorization") ?? "";
    if (!secret || !sameSecret(given, `Bearer ${secret}`)) return fail(401, "Not allowed.");

    const ids = await withoutTenant((tx) => tx.query<{ id: string }>("SELECT id FROM businesses_with_work(200) AS id"));
    const done = { businesses: ids.length, messages: 0, refunds: 0, failed: 0, purged: 0 };
    for (const { id } of ids) {
      // One business's problem mustn't stop the others.
      try {
        await releaseHolds(id);
        const owed = await withTenant(id, (tx) => tx.query<{ id: string }>("SELECT id FROM bookings WHERE payment_status = 'refund_due'"));
        for (const b of owed) if (await settleRefund(id, b.id)) done.refunds++;
        done.messages += await sendDueMessages(id);
      } catch (err) {
        console.error(`Scheduled work for ${id} failed`, err);
        done.failed++;
      }
    }
    const [{ n }] = await withoutTenant((tx) => tx.query<{ n: number }>("SELECT purge_expired_demos() AS n"));
    return ok({ ...done, purged: n });
  });
}
