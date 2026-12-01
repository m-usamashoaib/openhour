# Openhour · Online booking that can't double-book

Multi-tenant appointment booking for small businesses: a public booking page for customers, and a calendar, services, opening hours and time off for the owner. Double bookings are ruled out by a **PostgreSQL exclusion constraint**, and businesses are kept apart by **row-level security**.

Built with **Next.js 16, TypeScript, PostgreSQL and Stripe (test mode)**.

**🔗 Live demo:** [openhour-dusky.vercel.app](https://openhour-dusky.vercel.app) · **👤 Author:** [Muhammad Usama Shoaib](https://m-usamashoaib.github.io)

![Next.js](https://img.shields.io/badge/Next.js-16-black) ![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-336791) ![Stripe](https://img.shields.io/badge/Stripe-test%20mode-635bff) ![License](https://img.shields.io/badge/license-MIT-blue)

## Try it

**Start a demo business** creates a private workspace with staff, services and bookings. There's no sign-up, and it's deleted after 24 hours. Open its booking page in another window (or another time zone) and book something.

## Features

- **Booking page:** choose a service, a person or "anyone available", and a time shown in your own time zone
- **Manage link:** a signed private link to move, cancel, pay for or download a booking
- **Deposits:** the slot is held during Stripe Checkout; cancelling in time refunds it, cancelling late doesn't
- **Owner dashboard:** day calendar, services, split shifts, time off and cancellations
- **Calendars:** an `.ics` file for the customer, and a private feed the owner can subscribe to from Google, Apple or Outlook
- **Messages:** confirmation, reminder, change and refund messages from a transactional outbox. The public demo shows them in the dashboard instead of sending email, so nobody can use it to email strangers

## How it stays correct

**Two people can't have the same slot.** One constraint does it, whatever the application code does:

```sql
CONSTRAINT bookings_no_overlap
  EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, blocked_until) WITH &&)
  WHERE (status IN ('pending', 'confirmed'))
```

`blocked_until` includes the service's clean-up gap, and a slot held for an unpaid deposit counts too. Booking also locks the staff row, so people get a clear "that time has just been taken" instead of a database error, and so time off can't slip in between a check and an insert.

**A business only ever sees its own rows.** Every transaction switches to a role that owns nothing and can't bypass row-level security, and names the business it's acting for. Foreign keys between tenant tables include `business_id`, because PostgreSQL checks foreign keys without applying row-level security. A test reads the system catalogs and fails if a table is added without a policy, or a foreign key without the business.

**Times mean what people think they mean.** Opening hours are wall-clock times in the business's zone; bookings are instants. Hours become instants once per shift, so the hour the clocks skip is never offered and the one they repeat is offered twice. The engine is compared with a brute-force model, written a different way, over 1,500 random schedules.

**Money has one right answer for each awkward case:**

| What happens | What the app does |
|---|---|
| Stripe sends the same webhook several times, or at once | Counted once |
| Payment arrives after the hold ran out | Takes the slot back if it's still free, otherwise refunds |
| Payment arrives after cancelling, or for the wrong amount | Refunds |
| A second payment for the same booking | Refunds only that one |
| A refund fails | Remembered, and retried by the scheduled job |
| The customer's connection drops after pressing Confirm | Pressing it again returns the same booking |
| The owner changes the cancellation terms | Existing bookings keep theirs |

## Tests

| Command | What it covers |
|---|---|
| `npm test` | 32 unit tests: time zones and clock changes, signed links, Stripe signatures, calendar files |
| `npm run test:db` | 74 tests on a real PostgreSQL: tenant isolation, and requests genuinely racing (40 people for one slot, late payments against new bookings, moves against cancellations) |
| `npm run test:e2e` | 25 browser tests of the production build, with a stand-in Stripe that enforces idempotency keys and sends signed webhooks |

The database tests download a PostgreSQL binary through npm, so there's nothing to install and no Docker. The browser tests use the Edge or Chrome you already have (`E2E_BROWSER=chrome` to choose). Set `E2E_APP_URL` to run the ones that don't need Stripe or the database against a deployed site.

## Project structure

```
db/migrations/        the schema: constraints, row-level security and grants
src/lib/slots.ts      the slot engine (pure functions)
src/lib/bookings.ts   booking, paying, moving, cancelling, time off
src/lib/db.ts         the only code that talks to the database
src/lib/payments.ts   Stripe, behind a small interface
src/lib/messages.ts   the outbox
src/lib/tokens.ts     signed links and cookies
src/app/              pages and API routes
src/components/       booking flow, time picker, dashboard
e2e/                  browser tests and the stand-in Stripe
```

## Getting started

You need Node.js 22.9 or newer.

```bash
git clone https://github.com/m-usamashoaib/openhour.git
cd openhour
npm install
cp .env.example .env.local   # then set APP_SECRET and CRON_SECRET
npm run db:local             # starts and migrates a local PostgreSQL; leave it running
npm run dev                  # in another terminal: http://localhost:3000
```

`db:local` prints the `DATABASE_URL` to put in `.env.local`. To use deposits, add a Stripe **test** key and webhook secret. Live keys are refused.

## Deploying to Vercel with Neon

1. Import the repository in Vercel and add a Neon database from the Storage tab, which sets `DATABASE_URL`.
2. Add `APP_SECRET` and `CRON_SECRET`, and optionally `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`.
3. Run `npm run db:migrate` once from your machine with the same `DATABASE_URL`.
4. In Stripe, add a webhook to `https://YOUR-SITE/api/stripe/webhook` for `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `checkout.session.expired`.

## Limits

- It's a demo: the owner signs in with a private cookie rather than an account, and deposits go to one Stripe test account. A real product would add accounts and Stripe Connect.
- The calendar feed is one-way. It can't see when the owner is busy in Google Calendar.
- The app connects as the database owner and switches role inside each transaction. That protects against mistakes in queries, but not against SQL injection, so every value is passed as a parameter. For defence against both, connect as a login role that can only become `openhour_app`.
- On Vercel's free plan the scheduled job runs once a day. Holds are released without it, and messages are also processed when the owner opens the dashboard.

## License

MIT
