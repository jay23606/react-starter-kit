/**
 * @file `billing.end` cancels only the paid, non-renewing subscription the user
 * saw, moves no money, and no later webhook brings it back. See ADR-0027.
 */

import {
  member,
  organization,
  subscription,
  user,
  type NewSubscription,
} from "@repo/db";
import { createTestDatabase } from "@repo/db/testing";
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { billingRouter } from "../routers/billing";
import { createApp } from "./app";
import { createAuth, type AuthEnv } from "./auth";
import type { TRPCContext } from "./context";
import { createCallerFactory } from "./trpc";

const { db, reset, close } = await createTestDatabase();

const fetchMock = vi.hoisted(() => vi.fn<typeof fetch>());
vi.stubGlobal("fetch", fetchMock);

// As in organization-billing.test.ts
vi.mock(import("stripe"), async (importOriginal) => {
  const original = await importOriginal();
  class FetchStripe extends original.default {
    constructor(key: string, config?: Stripe.StripeConfig) {
      super(key, {
        ...config,
        httpClient: original.default.createFetchHttpClient(fetchMock),
      });
    }
  }
  return { ...original, default: FetchStripe as typeof original.default };
});

const env: AuthEnv = {
  ENVIRONMENT: "development",
  APP_NAME: "Example",
  APP_ORIGIN: "https://example.com",
  BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-123",
  RESEND_EMAIL_FROM: "noreply@example.com",
  STRIPE_SECRET_KEY: "sk_test",
  STRIPE_WEBHOOK_SECRET: "whsec_test",
  STRIPE_STARTER_PRICE_ID: "price_starter",
  STRIPE_PRO_PRICE_ID: "price_pro",
};

const createCaller = createCallerFactory(billingRouter);

const now = () => Math.floor(Date.now() / 1000);
const DAY = 24 * 60 * 60;
const PERIOD_END = now() + 10 * DAY;
const PAST_END = now() - DAY;
const toIso = (seconds: number) => new Date(seconds * 1000).toISOString();

const item = () => ({
  id: "si_1",
  quantity: 1,
  current_period_start: PERIOD_END - 30 * DAY,
  current_period_end: PERIOD_END,
  current_trial: null as object | null,
  price: {
    id: "price_pro",
    recurring: { interval: "month", usage_type: "licensed" },
  },
});

/** A paid subscription that ends with its period. */
const fakeSubscription = (id: string, customer = "cus_1") => ({
  id,
  object: "subscription",
  customer,
  status: "active",
  cancel_at_period_end: true,
  cancel_at: null as number | null,
  canceled_at: now() - DAY,
  ended_at: null as number | null,
  trial_start: null,
  trial_end: null,
  metadata: {},
  schedule: null as string | null,
  billing_schedules: [] as object[],
  pause_collection: null as object | null,
  pending_update: null as object | null,
  latest_invoice: "in_paid",
  items: { object: "list", data: [item()], has_more: false },
});

type FakeSubscription = ReturnType<typeof fakeSubscription>;

interface StripeRequest {
  method: string;
  path: string;
  /** From the query and the body: the SDK decides where DELETE puts them. */
  params: Record<string, string>;
}

const stripeError = (status: number, code?: string) =>
  Response.json(
    { error: { type: "invalid_request_error", code, message: "Refused" } },
    { status, headers: { "stripe-should-retry": "false" } },
  );

/** The part of Stripe's API that ending a subscription uses. */
function createFakeStripe() {
  const subscriptions = new Map<string, FakeSubscription>();
  const invoices = [{ id: "in_paid", customer: "cus_1", status: "paid" }];
  const invoiceItems: { id: string; customer: string }[] = [];
  const requests: StripeRequest[] = [];

  const list = (data: object[], limit: number) =>
    Response.json({
      object: "list",
      data: data.slice(0, limit),
      has_more: data.length > limit,
    });

  function cancel(sub: FakeSubscription) {
    sub.status = "canceled";
    sub.canceled_at = sub.ended_at = now();
  }

  const handle = async (...[input, init]: Parameters<typeof fetch>) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    const params = Object.fromEntries([
      ...url.searchParams,
      ...new URLSearchParams(String(init?.body ?? "")),
    ]);
    requests.push({ method, path, params });
    const { customer, status } = params;
    const limit = Number(params.limit ?? 10);

    const id = /^\/subscriptions\/(\w+)$/.exec(path)?.[1];
    if (id) {
      const sub = subscriptions.get(id);
      if (!sub) return stripeError(404, "resource_missing");
      if (method === "DELETE") {
        if (sub.status === "canceled") {
          return stripeError(404, "resource_missing");
        }
        cancel(sub);
        return Response.json(sub);
      }
      if (method === "GET") {
        const expanded = Object.values(params).includes("latest_invoice");
        return Response.json({
          ...sub,
          latest_invoice: expanded
            ? invoices.find((invoice) => invoice.id === sub.latest_invoice)
            : sub.latest_invoice,
        });
      }
    }
    switch (`${method} ${path}`) {
      case "GET /subscriptions":
        // Stripe leaves out canceled ones unless asked for
        return list(
          [...subscriptions.values()].filter(
            (sub) => sub.customer === customer && sub.status !== "canceled",
          ),
          limit,
        );
      case "GET /invoiceitems":
        return list(
          invoiceItems.filter((entry) => entry.customer === customer),
          limit,
        );
      case "GET /invoices":
        return list(
          invoices.filter(
            (invoice) =>
              invoice.customer === customer && invoice.status === status,
          ),
          limit,
        );
    }
    throw new Error(`Unexpected request to Stripe: ${method} ${path}`);
  };

  return {
    subscriptions,
    invoices,
    invoiceItems,
    requests,
    handle,
    cancel,
    add(id: string, customer?: string) {
      const sub = fakeSubscription(id, customer);
      subscriptions.set(id, sub);
      return sub;
    },
    /** Every request that could change something. */
    writes: () => requests.filter(({ method }) => method !== "GET"),
  };
}

type FakeStripe = ReturnType<typeof createFakeStripe>;

let stripe: FakeStripe;
/** `sub_1` in the fake, the one to end. */
let sub: FakeSubscription;
let userId: string;
let organizationId: string;

async function insertOrganization(slug: string, stripeCustomerId: string) {
  const [row] = await db
    .insert(organization)
    .values({ name: slug, slug, stripeCustomerId })
    .returning();
  return row.id;
}

async function insertSubscription(values: Partial<NewSubscription> = {}) {
  await db.insert(subscription).values({
    referenceId: organizationId,
    plan: "pro",
    status: "active",
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: "sub_1",
    cancelAtPeriodEnd: true,
    periodEnd: new Date(PERIOD_END * 1000),
    ...values,
  });
}

async function findRow(stripeSubscriptionId = "sub_1") {
  const [row] = await db
    .select()
    .from(subscription)
    .where(eq(subscription.stripeSubscriptionId, stripeSubscriptionId));
  return row;
}

afterAll(close);
beforeEach(async () => {
  await reset();
  stripe = createFakeStripe();
  sub = stripe.add("sub_1");
  fetchMock.mockReset().mockImplementation(stripe.handle);
  [{ id: userId }] = await db
    .insert(user)
    .values({ name: "Alex", email: "alex@example.com", emailVerified: true })
    .returning();
  organizationId = await insertOrganization("acme", "cus_1");
  await db.insert(member).values({ userId, organizationId, role: "owner" });
  await insertSubscription();
});

// Only what the router reads
function caller(contextEnv: object = env) {
  return createCaller({
    session: { userId },
    user: { id: userId },
    req: new Request("http://localhost"),
    db,
    env: contextEnv,
  } as unknown as TRPCContext);
}

const end = ({
  stripeSubscriptionId = "sub_1",
  endsAt = PERIOD_END,
  contextEnv = env as object,
} = {}) =>
  caller(contextEnv).end({
    organizationId,
    stripeSubscriptionId,
    endsAt: toIso(endsAt),
  });

const deletes = () =>
  stripe.requests.filter(({ method }) => method === "DELETE");

/** Refused with `code`, and nothing changed in Stripe or in the database. */
async function expectRefusal(promise: Promise<unknown>, code: string) {
  const before = await db.select().from(subscription);
  await expect(promise).rejects.toMatchObject({ code });
  expect(stripe.writes()).toEqual([]);
  expect(await db.select().from(subscription)).toEqual(before);
}

describe("billing.end", () => {
  it("cancels without money moving, and frees the plan at once", async () => {
    await end();

    expect(stripe.writes()).toEqual([
      {
        method: "DELETE",
        path: "/subscriptions/sub_1",
        params: { invoice_now: "false", prorate: "false" },
      },
    ]);
    expect(await findRow()).toMatchObject({
      status: "canceled",
      endedAt: new Date(sub.ended_at! * 1000),
    });
    await expect(
      caller().subscription({ organizationId }),
    ).resolves.toMatchObject({ plan: "free", subscription: null });
  });

  it.each([
    ["cancel_at_period_end", true, null],
    ["cancel_at", false, PERIOD_END],
  ])("works with %s alone", async (_, cancelAtPeriodEnd, cancelAt) => {
    sub.cancel_at_period_end = cancelAtPeriodEnd;
    sub.cancel_at = cancelAt;

    await end();

    expect(deletes()).toHaveLength(1);
    expect(await findRow()).toMatchObject({ status: "canceled" });
  });

  it.each(["member", "outsider"])("is refused to a %s", async (role) => {
    if (role === "member") await db.update(member).set({ role });
    else await db.delete(member);

    await expectRefusal(end(), "FORBIDDEN");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is refused for another organization's subscription", async () => {
    const other = await insertOrganization("globex", "cus_2");
    stripe.add("sub_2", "cus_2");
    await insertSubscription({
      referenceId: other,
      stripeCustomerId: "cus_2",
      stripeSubscriptionId: "sub_2",
    });

    await expectRefusal(end({ stripeSubscriptionId: "sub_2" }), "CONFLICT");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is refused if Stripe bills another customer for it", async () => {
    sub.customer = "cus_2";
    await expectRefusal(end(), "CONFLICT");
  });

  it.each<[string, () => void, number?]>([
    [
      "renewal is back on",
      () => {
        sub.cancel_at_period_end = false;
      },
    ],
    ["the user saw another end", () => {}, PERIOD_END - DAY],
    [
      "the end is later than the paid period",
      () => {
        sub.cancel_at = PERIOD_END + 30 * DAY;
      },
      PERIOD_END + 30 * DAY,
    ],
  ])("conflicts when %s", async (_, change, endsAt) => {
    change();
    await expectRefusal(end({ endsAt }), "CONFLICT");
  });

  const invoice = (status: string) => () => {
    stripe.invoices.push({ id: "in_2", customer: "cus_1", status });
  };

  it.each<[string, () => void, number?]>([
    ...["trialing", "past_due", "unpaid", "paused"].map(
      (status): [string, () => void] => [
        `it is ${status}`,
        () => {
          sub.status = status;
        },
      ],
    ),
    [
      "the end has passed",
      () => {
        sub.items.data[0]!.current_period_end = PAST_END;
      },
      PAST_END,
    ],
    // `void`, so that only the check of the latest invoice can catch it
    [
      "the latest invoice is not paid",
      () => {
        stripe.invoices[0]!.status = "void";
      },
    ],
    ["an invoice is a draft", invoice("draft")],
    ["an invoice is open", invoice("open")],
    ["an invoice is uncollectible", invoice("uncollectible")],
    [
      "an item awaits its invoice",
      () => {
        stripe.invoiceItems.push({ id: "ii_1", customer: "cus_1" });
      },
    ],
    [
      "it has a second item",
      () => {
        sub.items.data.push({ ...item(), id: "si_2" });
      },
    ],
    [
      "it bills usage",
      () => {
        sub.items.data[0]!.price.recurring.usage_type = "metered";
      },
    ],
    [
      "an item is in a trial",
      () => {
        sub.items.data[0]!.current_trial = { trial_offer: "to_1" };
      },
    ],
    [
      "it has a schedule",
      () => {
        sub.schedule = "sub_sched_1";
      },
    ],
    [
      "it has billing schedules",
      () => {
        sub.billing_schedules = [{ key: "bs_1" }];
      },
    ],
    [
      "collection is paused",
      () => {
        sub.pause_collection = { behavior: "void" };
      },
    ],
    [
      "a change awaits payment",
      () => {
        sub.pending_update = { expires_at: PERIOD_END };
      },
    ],
    [
      "the customer has another subscription",
      () => {
        stripe.add("sub_2");
      },
    ],
  ])("is refused while %s", async (_, change, endsAt) => {
    change();
    await expectRefusal(end({ endsAt }), "PRECONDITION_FAILED");
  });

  it("is refused to someone who loses the role while Stripe answers", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes("/subscriptions/sub_1")) {
        await db.update(member).set({ role: "member" });
      }
      return stripe.handle(input, init);
    });
    await expectRefusal(end(), "FORBIDDEN");
  });

  it("sees an invoice that is finalized during the checks", async () => {
    // Too late to be listed as a draft, so only a later look at open ones finds it
    fetchMock.mockImplementation(async (input, init) => {
      const response = await stripe.handle(input, init);
      if (String(input).includes("status=draft")) invoice("open")();
      return response;
    });
    await expectRefusal(end(), "PRECONDITION_FAILED");
  });

  it("is not held up by subscriptions that have ended", async () => {
    stripe.cancel(stripe.add("sub_old"));
    stripe.add("sub_expired").status = "incomplete_expired";
    await insertSubscription({
      status: "canceled",
      stripeSubscriptionId: "sub_old",
    });

    await end();

    expect(deletes()).toHaveLength(1);
    expect(await findRow()).toMatchObject({ status: "canceled" });
  });

  it("reconciles one that ended already, and leaves its replacement", async () => {
    stripe.cancel(sub);
    stripe.add("sub_2").cancel_at_period_end = false;
    await insertSubscription({
      stripeSubscriptionId: "sub_2",
      cancelAtPeriodEnd: false,
    });
    const replacement = await findRow("sub_2");

    await end();

    expect(stripe.writes()).toEqual([]);
    expect(await findRow()).toMatchObject({
      status: "canceled",
      endedAt: new Date(sub.ended_at! * 1000),
    });
    expect(await findRow("sub_2")).toEqual(replacement);
  });

  /** Makes the next DELETE answer what `respond` does. */
  let cancellations = 0;
  function onDelete(respond: (perform: () => Promise<Response>) => unknown) {
    cancellations = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method !== "DELETE") return stripe.handle(input, init);
      cancellations++;
      if (cancellations > 1) return stripe.handle(input, init);
      return (await respond(() => stripe.handle(input, init))) as Response;
    });
  }

  const networkError = () => {
    throw new TypeError("fetch failed");
  };

  it.each<[string, Parameters<typeof onDelete>[0]]>([
    [
      "the response is a 500",
      async (perform) => {
        await perform();
        return stripeError(500);
      },
    ],
    [
      "the connection drops",
      async (perform) => {
        await perform();
        return networkError();
      },
    ],
    [
      "another request was faster",
      (perform) => {
        stripe.cancel(sub);
        return perform(); // 404, as Stripe refuses to cancel twice
      },
    ],
  ])("succeeds although %s", async (_, respond) => {
    onDelete(respond);

    await end();

    expect(await findRow()).toMatchObject({ status: "canceled" });
  });

  it.each<[string, () => unknown]>([
    ["answers 500", () => stripeError(500)],
    ["cannot be reached", networkError],
  ])("fails while Stripe %s, and can be retried", async (_, respond) => {
    onDelete(respond);

    await expect(end()).rejects.toThrow();
    expect(cancellations).toBe(1); // The SDK does not repeat it after the checks
    expect(await findRow()).toMatchObject({ status: "active", endedAt: null });

    await end();
    expect(await findRow()).toMatchObject({ status: "canceled" });
  });

  it("is refused while billing is off", async () => {
    await expectRefusal(end({ contextEnv: {} }), "PRECONDITION_FAILED");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a late customer.subscription.updated", () => {
  const auth = createAuth(db, env);
  const app = createApp(() => ({ db, auth }));

  async function deliver(snapshot: FakeSubscription) {
    const payload = JSON.stringify({
      id: "evt_1",
      object: "event",
      type: "customer.subscription.updated",
      data: { object: snapshot },
    });
    const signature = await new Stripe(
      "sk_test",
    ).webhooks.generateTestHeaderStringAsync({
      payload,
      secret: env.STRIPE_WEBHOOK_SECRET!,
    });
    return app.request(
      `${env.APP_ORIGIN}/api/auth/stripe/webhook`,
      {
        method: "POST",
        headers: { "stripe-signature": signature },
        body: payload,
      },
      env,
    );
  }

  it("does not bring back an ended subscription", async () => {
    const stale = structuredClone(sub);
    await end();
    const ended = await findRow();
    fetchMock.mockClear();

    expect((await deliver(stale)).status).toBe(200);
    expect(await findRow()).toEqual(ended);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("updates one that is still live", async () => {
    await db.update(subscription).set({ cancelAtPeriodEnd: false });

    expect((await deliver(sub)).status).toBe(200);
    expect(await findRow()).toMatchObject({
      status: "active",
      cancelAtPeriodEnd: true,
      endedAt: null,
    });
  });

  it("still lets the plugin reuse the row for another subscription", async () => {
    // As it does for one that names no row, such as one started in the Dashboard
    await db.update(subscription).set({ status: "canceled" });
    expect((await deliver(stripe.add("sub_2"))).status).toBe(200);
    expect(await findRow("sub_2")).toMatchObject({ status: "active" });
  });
});
