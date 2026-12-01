import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto max-w-xl px-5 py-24 text-center">
      <h1 className="text-2xl font-bold">This page doesn&apos;t exist</h1>
      <p className="mt-3 text-muted">The link may be wrong, or the demo business it belonged to has expired.</p>
      <Link href="/" className="btn btn-primary mt-6">
        Go to the home page
      </Link>
    </main>
  );
}
