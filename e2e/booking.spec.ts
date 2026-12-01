import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { Client } from "pg";
import { localUrl } from "../scripts/postgres";
import { APP_URL, CRON_SECRET, DB_PORT, LIVE, STRIPE_URL } from "./settings";

/** For tests that use the stand-in Stripe, the database or the job's secret. */
const localOnly = () => test.skip(Boolean(LIVE), "needs the local test servers");

/** Starts a demo business and returns the address of its booking page. */
async function startDemo(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "Start a demo business" }).click();
  await expect(page.getByRole("heading", { name: "Tidewell Physio" })).toBeVisible();
  return (await page.getByRole("link", { name: /Open booking page/ }).getAttribute("href"))!;
}

/** Opens the booking page at the first free day of next month, so the test doesn't depend on today. */
async function openTimes(page: Page, path: string, service = "Sports massage", person = "Amara Okafor") {
  await page.goto(path);
  await page.getByRole("button", { name: new RegExp(service) }).click();
  await page.getByLabel("With", { exact: true }).selectOption({ label: person });
  await page.getByRole("button", { name: "Next month" }).click();
  await expect(times(page).first()).toBeVisible();
}
const times = (page: Page) => page.locator("[data-slot]");
const slotOf = (page: Page, i: number) => times(page).nth(i).getAttribute("data-slot").then(Number);

async function fillDetails(page: Page, name = "Casey Jones") {
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill("casey@example.com");
}
const confirm = (page: Page) => page.getByRole("button", { name: "Confirm booking" });

async function book(page: Page, path: string, { index = 0, name = "Casey Jones" } = {}): Promise<number> {
  await openTimes(page, path);
  const slot = await slotOf(page, index);
  await times(page).nth(index).click();
  await fillDetails(page, name);
  await confirm(page).click();
  await expect(page.getByText("You're booked in.")).toBeVisible();
  return slot;
}

const clock = (t: number, timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(t);
const date = (t: number, timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" }).format(t);

/** Moves the owner's calendar to the day of a slot. */
async function showDay(page: Page, slot: number, timeZone = "Asia/Karachi") {
  await page.goto("/dashboard");
  const heading = page.getByRole("heading", { name: date(slot, timeZone) });
  await expect(page.getByRole("button", { name: "Next day" })).toBeVisible();
  for (let i = 0; i < 70 && !(await heading.isVisible()); i++) await page.getByRole("button", { name: "Next day" }).click();
  await expect(heading).toBeVisible();
}

const newCustomer = (browser: Browser, options = {}): Promise<BrowserContext> => browser.newContext({ baseURL: APP_URL, ...options });

test("a customer books, and the owner sees it in the calendar and the messages", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const slot = await book(customer, path, { name: "Robin Field" });
  await expect(customer.getByText("Confirmed", { exact: true })).toBeVisible();
  await expect(customer.getByText("Amara Okafor")).toBeVisible();

  await showDay(page, slot);
  const item = page.getByRole("list", { name: "Amara Okafor's bookings" }).getByRole("button", { name: /Robin Field/ });
  await expect(item).toContainText(clock(slot, "Asia/Karachi"));
  await item.click();
  await expect(page.getByRole("region", { name: "Booking details" })).toContainText("casey@example.com");

  await page.getByRole("button", { name: "Messages" }).click();
  await expect(page.getByText(/Booked: Sports massage/)).toBeVisible();
  await expect(page.getByText(/Reminder: Sports massage/)).toBeVisible();
  await expect(page.getByText("Delivered to this page")).toHaveCount(1);
});

test("two customers confirm the same time at the same moment: one gets it, the other is offered what's left", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customers = await Promise.all([1, 2].map(async () => (await newCustomer(browser)).newPage()));
  let slot = 0;
  for (const c of customers) {
    await openTimes(c, path);
    slot = await slotOf(c, 2);
    await times(c).nth(2).click();
    await fillDetails(c);
  }
  await Promise.all(customers.map((c) => confirm(c).click()));
  const won = (c: Page) => c.getByText("You're booked in.");
  const lost = (c: Page) => c.getByText(/that time has just been taken/);
  await Promise.all(customers.map((c) => expect(won(c).or(lost(c))).toBeVisible()));
  const results = await Promise.all(customers.map((c) => won(c).isVisible()));
  expect(results.filter(Boolean)).toHaveLength(1);

  const loser = customers[results.indexOf(false)];
  await expect(times(loser).first()).toBeVisible();
  await expect(loser.locator(`[data-slot="${slot}"]`)).toHaveCount(0);
  await times(loser).last().click();
  await expect(loser.getByLabel("Name")).toHaveValue("Casey Jones"); // nothing to type again
  await confirm(loser).click();
  await expect(won(loser)).toBeVisible();
});

test("a customer in New York sees New York times, for a business in Karachi", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser, { timezoneId: "America/New_York", locale: "en-US" })).newPage();
  await openTimes(customer, path);
  const slot = await slotOf(customer, 0);
  await expect(times(customer).first()).toHaveText(clock(slot, "America/New_York"));
  await times(customer).first().click();
  await expect(customer.getByText(`That's ${clock(slot, "Asia/Karachi")} on ${date(slot, "Asia/Karachi")} at the business`)).toBeVisible();
  await fillDetails(customer, "Nora York");
  await confirm(customer).click();
  await expect(customer.getByText(new RegExp(`${date(slot, "America/New_York")} at ${clock(slot, "America/New_York")} E[SD]T`))).toBeVisible();

  await showDay(page, slot);
  await page.getByRole("button", { name: /Nora York/ }).click();
  await expect(page.getByRole("region", { name: "Booking details" })).toContainText("For them:");
});

test("moving a booking gives up the old time and takes the new one", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const slot = await book(customer, path);
  const address = customer.url().split("?")[0];
  await customer.getByRole("button", { name: "Move" }).click();
  const target = times(customer).nth(8);
  const next = Number(await target.getAttribute("data-slot"));
  expect(next).not.toBe(slot);
  await target.click();
  await customer.getByRole("button", { name: "Move booking" }).click();
  await expect(customer.getByText(`${date(next, "Asia/Karachi")} at ${clock(next, "Asia/Karachi")}`)).toBeVisible();

  await openTimes(customer, path);
  await expect(customer.locator(`[data-slot="${slot}"]`)).toHaveCount(1);
  await expect(customer.locator(`[data-slot="${next}"]`)).toHaveCount(0);
  await customer.goto(address);
  await expect(customer.getByText("Confirmed", { exact: true })).toBeVisible();
});

test("cancelling asks first, and frees the time", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const slot = await book(customer, path);
  await customer.getByRole("button", { name: "Cancel" }).click();
  await customer.getByRole("button", { name: "Keep it" }).click();
  await expect(customer.getByText("Confirmed", { exact: true })).toBeVisible();
  await customer.getByRole("button", { name: "Cancel" }).click();
  await customer.getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(customer.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(customer.getByRole("button", { name: "Move" })).toHaveCount(0);
  await openTimes(customer, path);
  await expect(customer.locator(`[data-slot="${slot}"]`)).toHaveCount(1);
});

test("the owner cancels a booking, and the customer's page says so", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const slot = await book(customer, path, { name: "Sam Cancelled" });
  await showDay(page, slot);
  await page.getByRole("button", { name: /Sam Cancelled/ }).click();
  await page.getByRole("button", { name: "Cancel booking" }).click();
  await page.getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(page.getByRole("button", { name: /Sam Cancelled/ })).toHaveCount(0);
  await customer.reload();
  await expect(customer.getByText("Tidewell Physio cancelled this booking.")).toBeVisible();
});

test("a lost connection doesn't book twice: trying again returns the same booking", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  await openTimes(customer, path);
  await times(customer).first().click();
  await fillDetails(customer, "Riley Retry");
  const keys: string[] = [];
  const tokens: string[] = [];
  await customer.route("**/api/b/*/bookings", async (route) => {
    keys.push(route.request().postDataJSON().idempotencyKey);
    const response = await route.fetch(); // the server does make the booking…
    tokens.push((await response.json()).token);
    if (keys.length === 1) return route.abort("connectionreset"); // …but the answer never arrives
    return route.fulfill({ response });
  });
  await confirm(customer).click();
  await expect(customer.getByText(/Couldn't reach the server/)).toBeVisible();
  await confirm(customer).click();
  await expect(customer.getByText("You're booked in.")).toBeVisible();
  expect(keys[0]).toBe(keys[1]);
  expect(tokens[0]).toBe(tokens[1]);
});

/* ---------------- Deposits ---------------- */

const DEPOSIT = "Physiotherapy assessment";
const sessions = async () => (await fetch(`${STRIPE_URL}/test/sessions`)).json() as Promise<{ id: string; url: string; status: string }[]>;
const refunds = async () => (await fetch(`${STRIPE_URL}/test/refunds`)).json() as Promise<string[]>;

async function toPayment(page: Page, path: string): Promise<{ slot: number; session: string }> {
  await openTimes(page, path, DEPOSIT);
  const slot = await slotOf(page, 0);
  await times(page).first().click();
  await fillDetails(page);
  await page.getByRole("button", { name: "Pay $20 deposit" }).click();
  await expect(page.getByRole("heading", { name: "Pay $20" })).toBeVisible();
  return { slot, session: page.url().split("/").pop()! };
}

test("paying a deposit confirms the booking, and cancelling in time refunds it", async ({ page, browser }) => {
  localOnly();
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const { session } = await toPayment(customer, path);
  await customer.getByRole("button", { name: "Pay now" }).click();
  // The customer is back before Stripe's message arrives, and the page waits for it.
  await expect(customer.getByText("Confirming your payment…")).toBeVisible();
  await expect(customer.getByText("$20 deposit paid")).toBeVisible();
  await expect(customer.getByText("Confirmed", { exact: true })).toBeVisible();

  await customer.getByRole("button", { name: "Cancel" }).click();
  await expect(customer.getByText("Your $20 deposit will be refunded.")).toBeVisible();
  await customer.getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(customer.getByText("$20 deposit refunded")).toBeVisible();
  expect((await refunds()).filter((r) => r === `pi_${session}`)).toHaveLength(1);
});

test("a slot is held while someone pays, and they can leave and come back to it", async ({ page, browser }) => {
  localOnly();
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const { slot, session } = await toPayment(customer, path);

  const rival = await (await newCustomer(browser)).newPage();
  await openTimes(rival, path, DEPOSIT);
  await expect(rival.locator(`[data-slot="${slot}"]`)).toHaveCount(0);

  await customer.getByRole("link", { name: "Back" }).click();
  await expect(customer.getByText("Waiting for deposit")).toBeVisible();
  await customer.getByRole("button", { name: "Pay the $20 deposit" }).click();
  await expect(customer.getByRole("heading", { name: "Pay $20" })).toBeVisible();
  expect(customer.url().endsWith(session)).toBe(true); // the same payment page, not a second one
  await customer.getByRole("button", { name: "Pay now" }).click();
  await expect(customer.getByText("$20 deposit paid")).toBeVisible();
});

test("giving up on a deposit frees the slot and closes the payment page", async ({ page, browser }) => {
  localOnly();
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const { slot, session } = await toPayment(customer, path);
  await customer.getByRole("link", { name: "Back" }).click();
  await customer.getByRole("button", { name: "Don't book" }).click();
  await expect(customer.getByText("Cancelled", { exact: true })).toBeVisible();
  expect((await sessions()).find((s) => s.id === session)!.status).toBe("expired");
  await openTimes(customer, path, DEPOSIT);
  await expect(customer.locator(`[data-slot="${slot}"]`)).toHaveCount(1);
});

/* ---------------- The owner's side ---------------- */

test("a new service appears on the booking page, and hiding it takes it off", async ({ page }) => {
  const path = await startDemo(page);
  await page.getByRole("button", { name: "Services" }).click();
  await page.getByRole("button", { name: "Add a service" }).click();
  await page.getByLabel("Name").fill("Foam rolling class");
  await page.getByLabel(/^Price/).fill("12.50");
  await page.getByRole("button", { name: "Save service" }).click();
  await expect(page.getByText("30 min · $12.50")).toBeVisible();
  await page.goto(path);
  await expect(page.getByRole("button", { name: /Foam rolling class/ })).toContainText("$12.50");

  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Services" }).click();
  await page.getByRole("button", { name: "Edit Foam rolling class" }).click();
  await page.getByLabel("Show on the booking page").uncheck();
  await page.getByRole("button", { name: "Save service" }).click();
  await expect(page.getByText("(hidden)")).toBeVisible();
  await page.goto(path);
  await expect(page.getByRole("button", { name: /Sports massage/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Foam rolling class/ })).toHaveCount(0);
});

test("a deposit bigger than the price is refused with a reason", async ({ page }) => {
  await startDemo(page);
  await page.getByRole("button", { name: "Services" }).click();
  await page.getByRole("button", { name: "Edit Sports massage" }).click();
  await page.getByLabel(/^Deposit to book/).fill("100");
  await page.getByRole("button", { name: "Save service" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The deposit can't be more than the price." })).toBeVisible();
});

test("time off removes those times, and is refused over a booking", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const slot = await book(customer, path);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(slot);

  await page.getByRole("button", { name: "Hours" }).click();
  const addTimeOff = async (from: string, to: string) => {
    await page.getByLabel("Date").fill(day);
    await page.getByLabel("From").fill(from);
    await page.getByLabel("To", { exact: true }).fill(to);
    await page.getByRole("button", { name: "Add time off" }).click();
  };
  await addTimeOff("00:00", "23:59");
  await expect(page.getByText(/There is 1 booking in that time/)).toBeVisible();

  await customer.getByRole("button", { name: "Cancel" }).click();
  await customer.getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(customer.getByText("Cancelled", { exact: true })).toBeVisible();
  await addTimeOff("00:00", "23:59");
  await expect(page.getByText(/^Added on/)).toBeVisible();
  await openTimes(customer, path);
  await expect(customer.locator(`[data-slot="${slot}"]`)).toHaveCount(0);

  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
  await openTimes(customer, path);
  await expect(customer.locator(`[data-slot="${slot}"]`)).toHaveCount(1);
});

test("changing the hours changes what's offered", async ({ page }) => {
  const path = await startDemo(page);
  await page.getByRole("button", { name: "Hours" }).click();
  await page.getByLabel("Team member").selectOption({ label: "Amara Okafor" });
  for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) {
    await page.getByRole("button", { name: `Remove ${day} shift 2` }).click();
    await page.getByLabel(`${day} shift 1 start`).fill("07:00");
    await page.getByLabel(`${day} shift 1 end`).fill("08:00");
  }
  await page.getByRole("button", { name: "Remove Saturday shift 1" }).click();
  await page.getByRole("button", { name: "Save hours" }).click();
  await expect(page.getByLabel("Monday shift 1 start")).toHaveValue("07:00");
  await expect(page.getByRole("button", { name: "Remove Monday shift 2" })).toHaveCount(0);
  await openTimes(page, path);
  await expect(times(page)).toHaveText(["7:00 AM"]);
});

test("settings are saved", async ({ page }) => {
  const path = await startDemo(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Business name").fill("Harbour Clinic");
  await page.getByLabel("Time zone").selectOption("Europe/London");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Harbour Clinic" })).toBeVisible();
  await openTimes(page, path);
  const slot = await slotOf(page, 0);
  expect(clock(slot, "Europe/London")).toBe("9:00 AM");
  await expect(times(page).first()).toHaveText(clock(slot, "Asia/Karachi"));
});

test("changing day while the last one is still arriving doesn't break the dashboard", async ({ page }) => {
  await startDemo(page);
  // Each answer trickles in, so every click cancels one that's half received.
  await page.route("**/api/owner?*", async (route) => {
    const response = await route.fetch();
    await new Promise((r) => setTimeout(r, 40));
    await route.fulfill({ response }).catch(() => {});
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const next = page.getByRole("button", { name: "Next day" });
  for (let i = 0; i < 40; i++) await next.click();
  await page.evaluate(async () => {
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Next day"]')!;
    for (let i = 0; i < 60; i++) {
      button.click();
      await new Promise((r) => setTimeout(r, (i * 7) % 60));
    }
  });
  await expect(next).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" }); // answers may still be on their way
  expect(errors).toEqual([]);
});

/* ---------------- Calendars ---------------- */

test("the booking file and the calendar feed hold the right moment, and a replaced feed stops working", async ({ page, browser }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  const slot = await book(customer, path, { name: "Feed Person" });
  const stamp = new Date(slot).toISOString().replace(/[-:]|\.\d{3}/g, "");

  const file = await customer.request.get((await customer.getByRole("link", { name: "Add to calendar" }).getAttribute("href"))!);
  expect(file.headers()["content-type"]).toContain("text/calendar");
  expect(await file.text()).toContain(`DTSTART:${stamp}`);

  await page.getByRole("button", { name: "Settings" }).click();
  const address = await page.getByLabel("Calendar feed address").inputValue();
  expect(address.startsWith(APP_URL)).toBe(true);
  const feed = await customer.request.get(address);
  const text = await feed.text();
  expect(text).toContain(`DTSTART:${stamp}`);
  expect(text).toContain("SUMMARY:Sports massage: Feed Person");

  await page.getByRole("button", { name: "Replace the address" }).click();
  await expect(page.getByLabel("Calendar feed address")).not.toHaveValue(address);
  expect((await customer.request.get(address)).status()).toBe(404);
  expect((await customer.request.get(await page.getByLabel("Calendar feed address").inputValue())).status()).toBe(200);
});

/* ---------------- Security ---------------- */

test("each visitor gets their own business, and can't reach another's", async ({ page, browser }) => {
  const path = await startDemo(page);
  const other = await (await newCustomer(browser)).newPage();
  const otherPath = await startDemo(other);
  expect(otherPath).not.toBe(path);
  const slot = await book(await (await newCustomer(browser)).newPage(), path, { name: "Private Person" });

  const day = 24 * 60 * 60 * 1000;
  const range = `from=${slot - day}&to=${slot + day}`;
  const mine = await (await page.request.get(`/api/owner?${range}`)).json();
  const booking = mine.bookings.find((b: { customerName: string }) => b.customerName === "Private Person");
  expect(booking).toBeTruthy();
  expect(await (await other.request.get(`/api/owner?${range}`)).text()).not.toContain("Private Person");

  const post = (data: object) => other.request.post("/api/owner", { data });
  expect((await post({ action: "cancelBooking", bookingId: booking.id })).status()).toBe(404);
  expect((await post({ action: "setHours", staffId: booking.staffId, hours: [] })).status()).toBe(404);
  const theirs = await other.request.post(`/api${otherPath}/bookings`, {
    data: { serviceId: booking.serviceId, staffId: null, startsAt: slot, customerName: "X", customerEmail: "x@example.com", customerTimeZone: "UTC", notes: "", idempotencyKey: crypto.randomUUID() },
  });
  expect(theirs.status()).toBe(404);
});

test("an expired demo stops working everywhere, and is then deleted", async ({ page, browser, request }) => {
  localOnly();
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  await book(customer, path);
  const booking = new URL(customer.url()).pathname;
  await page.getByRole("button", { name: "Settings" }).click();
  const feed = await page.getByLabel("Calendar feed address").inputValue();
  const ics = `/api${booking}/ics`;
  for (const url of [path, booking, feed, ics]) expect((await request.get(url)).status(), url).toBe(200);

  const db = new Client({ connectionString: localUrl(DB_PORT, "openhour") });
  await db.connect();
  try {
    const slug = path.slice(3);
    const { rows } = await db.query("UPDATE businesses SET expires_at = now() - interval '1 second' WHERE slug = $1 RETURNING id", [slug]);
    for (const url of [path, booking, feed, ics]) expect((await request.get(url)).status(), url).toBe(404);
    expect((await request.post(`/api${booking}`, { data: { action: "cancel" } })).status()).toBe(404);
    expect((await page.request.get("/api/owner?from=0&to=1000")).status()).toBe(401);
    await page.goto("/dashboard");
    await expect(page.getByRole("button", { name: "Start a demo business" })).toBeVisible();

    await request.get("/api/cron", { headers: { Authorization: `Bearer ${CRON_SECRET}` } });
    for (const table of ["bookings", "messages", "staff", "services"])
      expect((await db.query(`SELECT 1 FROM ${table} WHERE business_id = $1`, [rows[0].id])).rowCount, table).toBe(0);
  } finally {
    await db.end();
  }
});

test("requests without the right key are refused", async ({ page, browser, request }) => {
  const path = await startDemo(page);
  const customer = await (await newCustomer(browser)).newPage();
  await book(customer, path);
  const token = customer.url().split("/m/")[1].split("?")[0];
  const tampered = (token[0] === "a" ? "b" : "a") + token.slice(1);

  expect((await request.get("/api/owner?from=0&to=1000")).status()).toBe(401);
  expect((await request.post("/api/owner", { data: { action: "rotateFeed" } })).status()).toBe(401);
  for (const bad of [tampered, token.slice(0, -1), token.slice(0, 36), "x"]) {
    expect((await request.get(`/m/${bad}`)).status(), bad).toBe(404);
    expect((await request.post(`/api/m/${bad}`, { data: { action: "cancel" } })).status()).toBe(404);
    expect((await request.get(`/api/m/${bad}/ics`)).status()).toBe(404);
  }
  // A booking link isn't a key to the dashboard.
  const asOwner = await request.get("/api/owner?from=0&to=1000", { headers: { Cookie: `openhour_session=${token}` } });
  expect(asOwner.status()).toBe(401);
  await customer.reload();
  await expect(customer.getByText("Confirmed", { exact: true })).toBeVisible();
});

test("another site can't act with the owner's cookie", async ({ page }) => {
  await startDemo(page);
  const body = JSON.stringify({ action: "rotateFeed" });
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"])
    expect((await page.request.post("/api/owner", { data: body, headers: { "Content-Type": type } })).status()).toBe(400);
  const [cookie] = (await page.context().cookies()).filter((c) => c.name === "openhour_session");
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", secure: true });
});

test("the Stripe webhook and the scheduled job check who's calling", async ({ request }) => {
  localOnly();
  const event = JSON.stringify({ id: "evt_forged", type: "checkout.session.completed" });
  expect((await request.post("/api/stripe/webhook", { data: event })).status()).toBe(400);
  expect((await request.post("/api/stripe/webhook", { data: event, headers: { "stripe-signature": "t=1,v1=00" } })).status()).toBe(400);
  expect((await request.get("/api/cron")).status()).toBe(401);
  expect((await request.get("/api/cron", { headers: { Authorization: "Bearer wrong" } })).status()).toBe(401);
  const run = await request.get("/api/cron", { headers: { Authorization: `Bearer ${CRON_SECRET}` } });
  expect(run.status()).toBe(200);
  expect(await run.json()).toMatchObject({ failed: 0 });
});

test("bad requests get a clear answer, and nothing is booked", async ({ page, request }) => {
  const path = await startDemo(page);
  const good = { serviceId: crypto.randomUUID(), staffId: null, startsAt: 1, customerName: "A", customerEmail: "a@example.com", customerTimeZone: "UTC", notes: "", idempotencyKey: crypto.randomUUID() };
  const post = async (data: object | string) => (await request.post(`/api${path}/bookings`, { data, headers: { "Content-Type": "application/json" } })).status();
  expect(await post(good)).toBe(404); // valid, but there's no such service
  for (const bad of [{ ...good, customerEmail: "nope" }, { ...good, customerName: " " }, { ...good, customerTimeZone: "Moon/Base" }, { ...good, startsAt: "soon" }, { ...good, notes: "x".repeat(501) }, {}, "not json"])
    expect(await post(bad), JSON.stringify(bad)).toBe(400);
  for (const range of ["from=1", "from=2&to=1", "from=0&to=99999999999999", "from=a&to=b", "from=0&to=9e15"])
    expect((await request.get(`/api${path}/slots?service=${good.serviceId}&${range}`)).status(), range).toBe(400);
  for (const missing of ["/b/nope-nope", "/b/..%2f", "/api/b/nope/slots?service=x", "/m/nope"]) expect((await request.get(missing)).status(), missing).toBe(404);
});

/* ---------------- Layout and errors ---------------- */

test("no page scrolls sideways on a phone, and none logs an error", async ({ browser }) => {
  const context = await newCustomer(browser, { viewport: { width: 360, height: 740 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  const fits = async (name: string) => {
    const [content, width] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    expect(content, name).toBeLessThanOrEqual(width);
  };
  await page.goto("/");
  await fits("home");
  const path = await startDemo(page);
  for (const tab of ["Calendar", "Services", "Hours", "Messages", "Settings"]) {
    await page.getByRole("button", { name: tab, exact: true }).click();
    await fits(tab);
  }
  await openTimes(page, path);
  await times(page).first().click();
  await fits("booking page");
  await fillDetails(page);
  await confirm(page).click();
  await expect(page.getByText("You're booked in.")).toBeVisible();
  await fits("booking");
  await page.getByRole("button", { name: "Move" }).click();
  await expect(times(page).first()).toBeVisible();
  await fits("moving");
  expect(errors).toEqual([]);
});

test("the whole booking can be made with the keyboard", async ({ page }) => {
  const path = await startDemo(page);
  await page.goto(path);
  const press = async (target: ReturnType<Page["locator"]>) => {
    await target.focus();
    await page.keyboard.press("Enter");
  };
  await press(page.getByRole("button", { name: /Sports massage/ }));
  await press(page.getByRole("button", { name: "Next month" }));
  await expect(times(page).first()).toBeVisible();
  await press(times(page).first());
  await page.getByLabel("Name").focus();
  await page.keyboard.type("Keyboard Kim");
  await page.keyboard.press("Tab");
  await page.keyboard.type("kim@example.com");
  await page.keyboard.press("Enter");
  await expect(page.getByText("You're booked in.")).toBeVisible();
});
