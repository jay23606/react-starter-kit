import { planLimits } from "@repo/core";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { endSubscription } from "../lib/end-subscription.js";
import { canManageOrgBilling } from "../lib/membership.js";
import { findOrganizationPlan, hasUsedTrial } from "../lib/plans.js";
import { createStripeSettings, getStripeConfig } from "../lib/stripe.js";
import { organizationProcedure, router } from "../lib/trpc.js";

export const billingRouter = router({
  // Plan, limits and subscription of one organization, named by the request: the
  // session need not name the one on the page.
  subscription: organizationProcedure.query(async ({ ctx }) => {
    const config = getStripeConfig(ctx.env);
    // No plan or limits: without billing, there is no plan to be on
    if (!config) return { enabled: false as const };

    const { plan, subscription } = await findOrganizationPlan(
      ctx.db,
      ctx.organizationId,
    );

    // Tells the UI whether to offer changes. Every member sees the plan, but
    // only owners and admins may change it.
    const canManage = canManageOrgBilling(ctx.memberRole);

    // An existing subscription is changed in the portal instead
    const canCheckOut = canManage && !subscription;
    const isTrialUsed =
      canCheckOut && (await hasUsedTrial(ctx.db, ctx.organizationId));

    // Stripe uses either field, depending on the billing mode
    const cancelAt =
      subscription?.cancelAt ??
      (subscription?.cancelAtPeriodEnd ? subscription.periodEnd : null);

    // Whether to offer `end`, which asks Stripe and can still refuse
    const canEndNow =
      canManage &&
      subscription?.status === "active" &&
      !subscription.stripeScheduleId &&
      cancelAt !== null &&
      cancelAt.getTime() === subscription.periodEnd?.getTime(); // Or it renews first

    return {
      enabled: true as const,
      canManage,
      plan,
      limits: planLimits[plan],
      // Its plan is not always the one above: unpaid or paused, it entitles to
      // nothing.
      subscription: subscription
        ? {
            plan: subscription.plan,
            status: subscription.status,
            trialEnd: subscription.trialEnd,
            periodEnd: subscription.periodEnd,
            cancelAt,
            // What `end` takes, so that it ends the one the user has seen
            endNow:
              canEndNow && subscription.stripeSubscriptionId
                ? {
                    stripeSubscriptionId: subscription.stripeSubscriptionId,
                    endsAt: cancelAt,
                  }
                : null,
          }
        : null,
      // The plans the caller can check out. Picked field by field, so that no
      // price ID reaches the client.
      offers: canCheckOut
        ? config.plans.map(({ name, limits, freeTrial }) => ({
            plan: name,
            limits,
            trialDays: freeTrial && !isTrialUsed ? freeTrial.days : null,
          }))
        : [],
    };
  }),

  // Ends a subscription that is paid but no longer renews, before its last day. Not
  // through the Stripe plugin, whose cancel endpoint opens the portal instead.
  end: organizationProcedure
    .input(
      z.object({
        stripeSubscriptionId: z.string().min(1),
        endsAt: z.iso.datetime().transform((value) => new Date(value)),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!canManageOrgBilling(ctx.memberRole)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only owners and admins can end the subscription",
        });
      }
      const stripe = createStripeSettings(ctx.env);
      if (!stripe) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Billing is turned off",
        });
      }
      await endSubscription(ctx.db, stripe.client, {
        organizationId: ctx.organizationId,
        stripeSubscriptionId: input.stripeSubscriptionId,
        endsAt: input.endsAt,
      });
    }),
});
