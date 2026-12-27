/**
 * @file Ends a subscription before its paid period does. Refunds, credits and
 * charges nothing, and refuses whatever could need one. See ADR-0027.
 */

import { type Database, organization, subscription } from "@repo/db";
import { TRPCError } from "@trpc/server";
import type { BetterAuthOptions, DBAdapter } from "better-auth/types";
import { and, eq } from "drizzle-orm";
import type Stripe from "stripe";

import { canManageOrgBilling, findMemberRole } from "./membership";

const toDate = (seconds: number | null) =>
  seconds === null ? null : new Date(seconds * 1000);

/**
 * Ends one subscription of an organization in Stripe and in the database, for an
 * owner or admin. `endsAt` is the end they were shown.
 *
 * Safe to repeat: one that has ended already counts as success, so a retry after a
 * lost response or a failed write finishes the job. No other subscription is
 * touched, whatever the organization has bought since.
 */
export async function endSubscription(
  db: Database,
  stripeClient: Stripe,
  {
    userId,
    organizationId,
    stripeSubscriptionId,
    endsAt,
  }: {
    userId: string;
    organizationId: string;
    stripeSubscriptionId: string;
    endsAt: Date;
  },
) {
  await requireBillingRole(db, organizationId, userId);

  const [row] = await db
    .select({ customer: organization.stripeCustomerId })
    .from(subscription)
    .innerJoin(organization, eq(organization.id, subscription.referenceId))
    .where(
      and(
        eq(subscription.referenceId, organizationId),
        eq(subscription.stripeSubscriptionId, stripeSubscriptionId),
      ),
    );
  if (!row?.customer) throw changedError();

  const isAlone = await hasNothingElseOpen(
    stripeClient,
    row.customer,
    stripeSubscriptionId,
  );

  // Last, because Stripe cannot cancel on a condition: what changes after this
  // read, such as a renewal turned back on, goes unnoticed.
  let current: Stripe.Subscription = await stripeClient.subscriptions.retrieve(
    stripeSubscriptionId,
    { expand: ["latest_invoice"] },
  );
  if (getId(current.customer) !== row.customer) throw changedError();

  if (current.status !== "canceled") {
    if (getPaidEnd(current)?.getTime() !== endsAt.getTime()) {
      throw changedError();
    }
    if (!isAlone || !isPlainSubscription(current) || endsAt <= new Date()) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This subscription cannot be ended early here, because the organization has a payment or a change that is not settled. Check the billing portal or contact support. Nothing has changed.",
      });
    }
    // Again, because Stripe can take long to answer
    await requireBillingRole(db, organizationId, userId);
    current = await cancelNow(stripeClient, stripeSubscriptionId);
  }

  // Not left to the webhook, which can be late or lost
  await recordEndedSubscription(db, current);
}

async function requireBillingRole(
  db: Database,
  organizationId: string,
  userId: string,
) {
  if (!canManageOrgBilling(await findMemberRole(db, organizationId, userId))) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only owners and admins can end the subscription",
    });
  }
}

/** Someone else, another tab or Stripe was faster. */
function changedError() {
  return new TRPCError({
    code: "CONFLICT",
    message:
      "The subscription has changed since this page loaded, so it was not ended. Check its current state first.",
  });
}

const getId = (value: string | { id: string }) =>
  typeof value === "string" ? value : value.id;

/** The end of the paid period, or undefined if the subscription does not end with it. */
function getPaidEnd({
  cancel_at,
  cancel_at_period_end,
  items,
}: Stripe.Subscription) {
  const periodEnd = items.data[0]?.current_period_end;
  if (periodEnd === undefined) return undefined;
  // Stripe uses either field, depending on the billing mode
  const end = cancel_at ?? (cancel_at_period_end ? periodEnd : null);
  return end === periodEnd ? new Date(end * 1000) : undefined;
}

/**
 * Whether it is active, paid, and has nothing that an early end could leave open: a
 * trial, usage, a schedule, a paused collection or an unpaid plan change. With a
 * second item, more would end than the plan the user was shown.
 */
function isPlainSubscription(sub: Stripe.Subscription) {
  const [item] = sub.items.data;
  return (
    sub.status === "active" &&
    typeof sub.latest_invoice === "object" &&
    sub.latest_invoice?.status === "paid" &&
    sub.items.data.length === 1 &&
    !sub.items.has_more &&
    item.price.recurring?.usage_type === "licensed" &&
    !item.current_trial &&
    !sub.schedule &&
    !sub.billing_schedules?.length &&
    !sub.pause_collection &&
    !sub.pending_update
  );
}

/**
 * Whether the customer has no other subscription, unpaid invoice or uninvoiced item.
 * All of the customer's, because a cancellation also stops the collection of their
 * other invoices. It drops prorations not invoiced yet, and with a second
 * subscription the organization would go on paying.
 */
async function hasNothingElseOpen(
  stripeClient: Stripe,
  customer: string,
  stripeSubscriptionId: string,
) {
  // Without canceled ones
  const subscriptions = await stripeClient.subscriptions.list({
    customer,
    limit: 100,
  });
  if (
    subscriptions.has_more ||
    subscriptions.data.some(
      ({ id, status }) =>
        id !== stripeSubscriptionId && status !== "incomplete_expired",
    )
  ) {
    return false;
  }

  // One after another, in the order in which an item becomes a draft and then an
  // open invoice. At the same time, one that moves on in between could be missed.
  const items = await stripeClient.invoiceItems.list({
    customer,
    pending: true,
    limit: 1,
  });
  if (items.data.length > 0) return false;
  for (const status of ["draft", "open", "uncollectible"] as const) {
    const invoices = await stripeClient.invoices.list({
      customer,
      status,
      limit: 1,
    });
    if (invoices.data.length > 0) return false;
  }
  return true;
}

async function cancelNow(stripeClient: Stripe, id: string) {
  let ended: Stripe.Subscription;
  try {
    ended = await stripeClient.subscriptions.cancel(
      id,
      // Stripe's defaults, spelled out because they decide about money
      { invoice_now: false, prorate: false },
      // The SDK would repeat it long after the checks. The user can, with new ones.
      { maxNetworkRetries: 0 },
    );
  } catch (error) {
    // It can have worked all the same: the response got lost, or another request
    // was faster, and Stripe refuses to cancel twice.
    ended = await stripeClient.subscriptions.retrieve(id);
    if (ended.status !== "canceled") throw error;
  }
  if (ended.status !== "canceled") {
    throw new Error(`Stripe left ${id} ${ended.status} after canceling it`);
  }
  return ended;
}

/**
 * Keeps an ended subscription ended. Stripe can deliver an older update after the
 * cancellation, and the plugin writes what it says, which would bring the plan back
 * for good. In Stripe, `canceled` is final.
 *
 * Part of the plugin's own UPDATE, not a check before it, so that an event handled
 * at the same time cannot slip through. The plugin takes a write that finds no row
 * for one to a deleted subscription, and moves on.
 */
export function keepEndedSubscriptions(
  createAdapter: (options: BetterAuthOptions) => DBAdapter<BetterAuthOptions>,
) {
  return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
    const adapter = createAdapter(options);
    return {
      ...adapter,
      update: (data) => {
        const { stripeSubscriptionId, status } = data.update;
        // Every write of a status from Stripe names the subscription, except the
        // one for its end
        if (
          data.model !== "subscription" ||
          !stripeSubscriptionId ||
          status === "canceled"
        ) {
          return adapter.update(data);
        }
        return adapter.update({
          ...data,
          where: [
            ...data.where,
            // Either of these. The plugin can reuse the row for another subscription.
            {
              field: "status",
              operator: "ne",
              value: "canceled",
              connector: "OR",
            },
            {
              field: "stripeSubscriptionId",
              operator: "ne",
              value: stripeSubscriptionId,
              connector: "OR",
            },
          ],
        });
      },
    };
  };
}

/** Writes what the Stripe plugin writes for `customer.subscription.deleted`. */
async function recordEndedSubscription(
  db: Database,
  ended: Stripe.Subscription,
) {
  await db
    .update(subscription)
    .set({
      status: "canceled",
      cancelAtPeriodEnd: ended.cancel_at_period_end,
      cancelAt: toDate(ended.cancel_at),
      canceledAt: toDate(ended.canceled_at),
      endedAt: toDate(ended.ended_at),
      stripeScheduleId: null,
    })
    .where(eq(subscription.stripeSubscriptionId, ended.id));
}
