import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Manage } from "@/components/manage";
import { withinNotice } from "@/lib/bookings";
import { bookingByToken } from "@/lib/find";

export const metadata: Metadata = { title: "Your booking", robots: { index: false, follow: false } };

const currentTime = () => Date.now();

export default async function ManagePage({ params, searchParams }: PageProps<"/m/[token]">) {
  const { token } = await params;
  const query = await searchParams;
  const found = await bookingByToken(token);
  if (!found) notFound();
  const { business, booking: b } = found;
  const now = currentTime();
  return (
    <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
      {query.new && b.status === "confirmed" && (
        <p className="mb-4 rounded-lg bg-ok-soft px-4 py-3 text-sm font-medium text-ok">You&apos;re booked in. Keep this page&apos;s address: it&apos;s how you move or cancel.</p>
      )}
      <Manage
        token={token}
        businessName={business.name}
        businessZone={business.timeZone}
        horizonDays={business.horizonDays}
        noticeHours={b.noticeHours}
        currency={business.currency}
        canChange={withinNotice(b, now)}
        started={b.startsAt <= now}
        justPaid={Boolean(query.paid)}
        booking={{
          serviceName: b.serviceName,
          staffName: b.staffName,
          startsAt: b.startsAt,
          status: b.status,
          paymentStatus: b.paymentStatus,
          depositCents: b.depositCents,
          timeZone: b.customerTimeZone,
          cancelledBy: b.cancelledBy,
        }}
      />
      <p className="mt-6 text-sm">
        <Link href={`/b/${business.slug}`} className="text-accent underline">
          Book something else at {business.name}
        </Link>
      </p>
    </main>
  );
}
