import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Dashboard } from "@/components/dashboard";
import { ownerBusiness } from "@/lib/find";
import { payments } from "@/lib/payments";
import { feedToken } from "@/lib/tokens";

export const metadata: Metadata = { title: "Dashboard", robots: { index: false } };

export default async function DashboardPage() {
  const business = await ownerBusiness();
  if (!business) redirect("/");
  return <Dashboard business={business} feedPath={`/api/feed/${feedToken(business.id, business.feedVersion)}`} takesDeposits={payments() !== null} />;
}
