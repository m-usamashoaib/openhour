import Link from "next/link";
import { StartDemo } from "@/components/start-demo";
import { ownerBusiness } from "@/lib/find";

const POINTS = [
  ["No double bookings, guaranteed", "Overlaps are refused by a PostgreSQL exclusion constraint, so even a bug in the app can't put one person in two places."],
  ["Each business is walled off", "Row-level security means a business's queries can only ever see its own rows, whatever the code asks for."],
  ["Time zones done properly", "Customers see times in their own zone. Days when the clocks change are handled, and tested against an independent model."],
  ["Deposits that survive real life", "Late payments, repeated webhooks and failed refunds each have one right answer, and a test that checks it."],
];

export default async function Home() {
  const business = await ownerBusiness();
  return (
    <main className="mx-auto max-w-5xl px-5 py-12 sm:py-20">
      <p className="font-mono text-sm font-semibold text-accent">Openhour</p>
      <h1 className="mt-4 max-w-2xl text-4xl font-bold leading-tight tracking-tight sm:text-5xl">Online booking that can&apos;t double-book.</h1>
      <p className="mt-5 max-w-2xl text-lg leading-relaxed text-muted">
        Appointments for small businesses: a booking page for customers, and a calendar, opening hours and services for the owner. Built on
        Next.js and PostgreSQL.
      </p>
      <div className="mt-8 flex flex-wrap items-center gap-4">
        {business ? (
          <>
            <Link href="/dashboard" className="btn btn-primary px-6 py-3 text-base">
              Open your demo business
            </Link>
            <StartDemo label="Start a new one" />
          </>
        ) : (
          <StartDemo />
        )}
      </div>
      <p className="mt-4 text-sm text-muted">
        You get a private sample business with staff, services and bookings. No sign-up, and it&apos;s deleted after 24 hours.
      </p>
      <ul className="mt-14 grid gap-4 sm:grid-cols-2">
        {POINTS.map(([title, text]) => (
          <li key={title} className="card p-5">
            <h2 className="font-semibold">{title}</h2>
            <p className="mt-1.5 text-[15px] leading-relaxed text-muted">{text}</p>
          </li>
        ))}
      </ul>
      <footer className="mt-14 text-sm text-muted">
        <a className="underline hover:text-ink" href="https://github.com/m-usamashoaib/openhour">
          Source code
        </a>{" "}
        by{" "}
        <a className="underline hover:text-ink" href="https://m-usamashoaib.github.io">
          Muhammad Usama Shoaib
        </a>
      </footer>
    </main>
  );
}
