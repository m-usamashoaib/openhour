import "server-only";
import { withTenant } from "./db";
import { loadBooking, loadBusiness } from "./records";
import { formatWhen, money, type Booking, type Business, type Message } from "./types";

export type Outgoing = { to: string; subject: string; body: string };
export type Mailer = (m: Outgoing) => Promise<void>;

/**
 * The public demo doesn't send email: anyone could type anyone's address into it. Messages
 * are shown to the owner in the dashboard instead. Swap this for a real provider to send them.
 */
export const demoMailer: Mailer = async () => {};

export function renderMessage(kind: string, b: Booking, business: Business): Outgoing {
  const when = formatWhen(b.startsAt, b.customerTimeZone);
  const what = `${b.serviceName} with ${b.staffName} at ${business.name}`;
  const deposit = money(b.depositCents, business.currency);
  const text: Record<string, [string, string]> = {
    confirmation: [
      `Booked: ${b.serviceName}, ${when}`,
      `You're booked in for ${what}.\n\n${when}\n\n` +
        (b.paymentStatus === "paid" ? `Deposit paid: ${deposit}. ` : "") +
        `You can move or cancel it up to ${b.noticeHours} hours before.`,
    ],
    reminder: [`Reminder: ${b.serviceName}, ${when}`, `A reminder of your ${what}.\n\n${when}`],
    rescheduled: [`Moved: ${b.serviceName} is now ${when}`, `Your ${what} has been moved.\n\nNew time: ${when}`],
    cancelled: [
      `Cancelled: ${b.serviceName}, ${when}`,
      `Your ${what} on ${when} has been cancelled${b.cancelledBy === "business" ? ` by ${business.name}` : ""}.` +
        (b.paymentStatus === "kept" ? ` It was inside the ${b.noticeHours}-hour notice period, so the ${deposit} deposit isn't refunded.` : "") +
        (b.paymentStatus === "refund_due" || b.paymentStatus === "refunded" ? ` Your ${deposit} deposit is being refunded.` : ""),
    ],
    refunded: [`Refund: ${deposit}`, `Your ${deposit} deposit for ${what} has been refunded to the card you paid with.`],
  };
  const [subject, body] = text[kind] ?? [kind, ""];
  return { to: b.customerEmail, subject, body };
}

/**
 * Sends what's due. Rows are locked while they're sent and skipped by anyone else doing
 * the same, so two jobs running at once don't send the same message twice.
 */
export async function sendDueMessages(businessId: string, { now = Date.now(), mailer = demoMailer, limit = 50 } = {}): Promise<number> {
  return withTenant(businessId, async (tx) => {
    const due = await tx.query<{ id: string; booking_id: string; kind: string }>(
      "SELECT id, booking_id, kind FROM messages WHERE sent_at IS NULL AND send_at <= $1 ORDER BY send_at LIMIT $2 FOR UPDATE SKIP LOCKED",
      [new Date(now), limit],
    );
    const business = await loadBusiness(tx);
    let sent = 0;
    for (const m of due) {
      const booking = await loadBooking(tx, m.booking_id);
      if (!business || !booking) continue;
      try {
        await mailer(renderMessage(m.kind, booking, business));
      } catch (err) {
        console.error(`Message ${m.id} could not be sent and will be retried`, err);
        continue;
      }
      await tx.query("UPDATE messages SET sent_at = $2 WHERE id = $1", [m.id, new Date(now)]);
      sent++;
    }
    return sent;
  });
}

export async function recentMessages(businessId: string, limit = 40): Promise<Message[]> {
  return withTenant(businessId, async (tx) => {
    const business = await loadBusiness(tx);
    const rows = await tx.query<{ id: string; booking_id: string; kind: string; send_at: Date; sent_at: Date | null }>(
      "SELECT * FROM messages ORDER BY sent_at IS NULL DESC, coalesce(sent_at, send_at) DESC, created_at DESC LIMIT $1",
      [limit],
    );
    const out: Message[] = [];
    for (const r of rows) {
      const booking = await loadBooking(tx, r.booking_id);
      if (!business || !booking) continue;
      out.push({
        id: r.id,
        bookingId: r.booking_id,
        kind: r.kind,
        ...renderMessage(r.kind, booking, business),
        sendAt: r.send_at.getTime(),
        sentAt: r.sent_at?.getTime() ?? null,
      });
    }
    return out;
  });
}
