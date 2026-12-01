import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { BookingFlow } from "@/components/booking-flow";
import { withTenant } from "@/lib/db";
import { businessIdBySlug } from "@/lib/find";
import { payments } from "@/lib/payments";
import { loadBusiness, loadServices, loadStaff } from "@/lib/records";

const load = cache(async (slug: string) => {
  await connection();
  const id = await businessIdBySlug(slug);
  if (!id) return null;
  return withTenant(id, async (tx) => {
    const business = await loadBusiness(tx);
    const staff = await loadStaff(tx, { activeOnly: true });
    const services = await loadServices(tx, { activeOnly: true });
    return business && { business, staff, services: services.filter((s) => staff.some((p) => p.serviceIds.includes(s.id))) };
  });
});

export async function generateMetadata({ params }: PageProps<"/b/[slug]">): Promise<Metadata> {
  const data = await load((await params).slug);
  return { title: data ? `Book with ${data.business.name}` : "Not found", robots: { index: false } };
}

export default async function BookingPage({ params }: PageProps<"/b/[slug]">) {
  const data = await load((await params).slug);
  if (!data) notFound();
  const { slug, name, timeZone, currency, horizonDays, cancelNoticeHours } = data.business;
  return (
    <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
      <header className="mb-8">
        <h1 className="text-3xl font-bold tracking-tight">{name}</h1>
        <p className="mt-1 text-muted">Book an appointment</p>
      </header>
      <BookingFlow
        business={{ slug, name, timeZone, currency, horizonDays, cancelNoticeHours }}
        services={data.services}
        staff={data.staff.map(({ id, name, color, serviceIds }) => ({ id, name, color, serviceIds }))}
        takesDeposits={payments() !== null}
      />
    </main>
  );
}
