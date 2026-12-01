import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { api, ApiError, fromInput, minuteOfDay, toInput } from "./client";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const answer = (f: (init?: RequestInit) => Response | Promise<Response>) => {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => f(init)) as typeof fetch;
};
/** An answer whose body starts arriving and then stops with an error. */
const cutOff = (error: Error, status = 200) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"bookings":['));
        setTimeout(() => c.error(error), 5);
      },
    }),
    { status },
  );

test("an answer is returned", async () => {
  answer(() => Response.json({ a: 1 }));
  assert.deepEqual(await api("/x"), { a: 1 });
});

test("a request cancelled while its answer is arriving is never mistaken for an empty answer", async () => {
  answer(() => cutOff(new DOMException("Aborted", "AbortError")));
  await assert.rejects(api("/x"), { name: "AbortError" });
});

test("an answer that's cut off or isn't JSON is an error, not an empty answer", async () => {
  answer(() => cutOff(new Error("reset")));
  await assert.rejects(api("/x"), /connection was lost/);
  answer(() => new Response("<html>"));
  await assert.rejects(api("/x"), /connection was lost/);
});

test("a request that never gets through is a plain error, so a booking keeps its key", async () => {
  answer(() => Promise.reject(new TypeError("fetch failed")));
  await assert.rejects(api("/x", { body: {} }), (e) => !(e instanceof ApiError) && /reach the server/.test((e as Error).message));
  answer(() => Promise.reject(new DOMException("Aborted", "AbortError")));
  await assert.rejects(api("/x"), { name: "AbortError" });
});

test("the server's own explanation is passed on", async () => {
  answer(() => Response.json({ error: "Taken.", code: "slot_taken" }, { status: 409 }));
  await assert.rejects(api("/x", { body: {} }), (e) => e instanceof ApiError && e.status === 409 && e.code === "slot_taken" && e.message === "Taken.");
  answer(() => new Response("gateway error", { status: 502 }));
  await assert.rejects(api("/x"), (e) => e instanceof ApiError && e.status === 502 && /went wrong/.test(e.message));
});

test("times typed into a form round-trip, and 23:59 means the end of the day", () => {
  for (const m of [0, 1, 545, 1439]) assert.equal(fromInput(toInput(m)), m);
  assert.equal(fromInput(toInput(1440), true), 1440);
  assert.equal(minuteOfDay(Date.parse("2026-07-01T16:30:00Z"), "America/New_York"), 12 * 60 + 30);
});
