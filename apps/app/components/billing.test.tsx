/** @file What the billing page says and offers in each state of a subscription. */

import { act, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";

import {
  acme,
  expectAnnouncement,
  failure,
  hold,
  type Organization,
  renderApp,
  requestsTo,
  returnToTab,
  server,
} from "#components/test-app";
import type { Subscription } from "#lib/queries/billing";

const earlier = "2026-02-20T12:00:00.000Z";
const date = "2026-03-05T12:00:00.000Z";
const later = "2026-04-09T12:00:00.000Z";
const format = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

const buttons = () =>
  within(screen.getByRole("main"))
    .queryAllByRole("button")
    .map((button) => button.textContent);

async function openBilling(organization: Partial<Organization>) {
  server.organizations = [{ ...acme, ...organization }];
  const app = await renderApp("/acme/settings/billing");
  await screen.findByText("Subscription");
  return app;
}

it.each([
  ["active", { periodEnd: date }, "Active", 50, `Renews on ${format(date)}`],
  [
    "trialing",
    { trialEnd: date, periodEnd: date },
    "Trial",
    50,
    `Trial ends on ${format(date)}, then the paid subscription starts`,
  ],
  [
    "past_due",
    { periodEnd: date },
    "Payment failed",
    50,
    "The last payment did not go through. Settle it in the billing portal to keep the Pro plan.",
  ],
  [
    "unpaid",
    { periodEnd: date },
    "Unpaid",
    2,
    "The subscription is unpaid, so the limits of the Free plan apply. Settle the payment in the billing portal to get the Pro plan back.",
  ],
  [
    "paused",
    { periodEnd: date },
    "Paused",
    2,
    "The subscription is paused, so the limits of the Free plan apply. Check it in the billing portal.",
  ],
] as const)(
  "explains a subscription that is %s, and offers only the portal",
  async (status, dates, label, members, text) => {
    await openBilling({ plan: "pro", subscription: { status, ...dates } });
    const main = screen.getByRole("main");
    expect(main).toHaveTextContent(`Pro plan ${label}`);
    expect(main).toHaveTextContent(text);
    expect(screen.getByText(`Current limit: ${members} members`)).toBeVisible();
    expect(buttons()).toEqual(["Manage billing"]);
  },
);

// Neither renews nor becomes paid once it ends by then
it.each([
  ["active", { periodEnd: date, cancelAt: date }],
  ["active", { periodEnd: date, cancelAt: earlier }],
  ["trialing", { trialEnd: date, periodEnd: date, cancelAt: date }],
  ["trialing", { trialEnd: date, periodEnd: date, cancelAt: earlier }],
] as const)(
  "announces only the end of a subscription that is %s with %o",
  async (status, dates) => {
    await openBilling({ plan: "pro", subscription: { status, ...dates } });
    const main = screen.getByRole("main");
    expect(main).toHaveTextContent(`Ends on ${format(dates.cancelAt)}`);
    expect(main).not.toHaveTextContent("Renews");
    expect(main).not.toHaveTextContent("the paid subscription starts");
    expect(buttons()).toEqual(["Manage billing"]);
  },
);

// Whatever date is stored: each needs a payment or a decision first
it.each(["trialing", "past_due", "unpaid", "paused"] as const)(
  "promises no renewal while %s",
  async (status) => {
    await openBilling({
      plan: "pro",
      subscription: { status, periodEnd: date },
    });
    expect(screen.getByRole("main")).not.toHaveTextContent("Renews");
  },
);

it.each([
  ["past_due", "Ask an owner or admin to settle it"],
  [
    "unpaid",
    "Ask an owner or admin to settle the payment in the billing portal",
  ],
  ["paused", "Ask an owner or admin to check it in the billing portal"],
] as const)(
  "sends a member to an owner or admin while %s",
  async (status, text) => {
    await openBilling({
      role: "member",
      plan: "pro",
      subscription: { status },
    });
    expect(screen.getByRole("main")).toHaveTextContent(text);
    expect(buttons()).toEqual([]);
  },
);

it("shows what each plan includes before the user picks one", async () => {
  await openBilling({ plan: undefined });
  const [starter, pro] = within(
    screen.getByRole("list", { name: "Available plans" }),
  ).getAllByRole("listitem");
  expect(starter).toHaveTextContent("Up to 5 members");
  expect(starter).not.toHaveTextContent("Free for");
  expect(pro).toHaveTextContent("Up to 50 members");
  expect(pro).toHaveTextContent("Free for 14 days, then paid");
  expect(buttons()).toEqual(["Upgrade to Starter", "Upgrade to Pro"]);
});

it.each(["Starter", "Pro"])("checks out the %s plan", async (plan) => {
  // An admin, who may buy it as well as an owner
  const { user } = await openBilling({ role: "admin", plan: undefined });
  const answer = Promise.withResolvers<Response>();
  server.override = (path) =>
    path === "/subscription/upgrade" ? answer.promise : undefined;
  const upgrades = await screen.findAllByRole("button", { name: /^Upgrade/ });
  const upgrade = screen.getByRole("button", { name: `Upgrade to ${plan}` });
  upgrade.focus();
  await user.keyboard("{Enter}");
  expect(upgrade).toHaveTextContent("Opening checkout...");
  for (const button of upgrades) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    // In a browser `disabled` drops the focus, but not in Happy DOM
    expect(button).toBeEnabled();
  }
  expect(upgrade).toHaveFocus();

  answer.resolve(failure(500, undefined, "No Stripe"));
  await screen.findByText("No Stripe");
  for (const button of upgrades) {
    expect(button).toHaveAttribute("aria-disabled", "false");
  }
  expect(upgrade).toHaveFocus();
  expect(upgrade).toHaveTextContent(`Upgrade to ${plan}`);
  expect(requestsTo("/subscription/upgrade")).toMatchObject([
    {
      plan: plan.toLowerCase(),
      referenceId: acme.id,
      customerType: "organization",
    },
  ]);
});

it("opens one checkout, whatever is clicked while it opens", async () => {
  const { user } = await openBilling({ plan: undefined });
  const answer = Promise.withResolvers<Response>();
  server.override = (path) =>
    path === "/subscription/upgrade" ? answer.promise : undefined;
  const upgrades = await screen.findAllByRole("button", { name: /^Upgrade/ });
  for (const button of [...upgrades, ...upgrades]) await user.click(button);

  answer.resolve(failure(500, undefined, "No Stripe"));
  await screen.findByText("No Stripe");
  expect(requestsTo("/subscription/upgrade")).toMatchObject([
    { plan: "starter" },
  ]);
});

it("promises no trial to an organization that had one", async () => {
  await openBilling({ plan: undefined, hasUsedTrial: true });
  await screen.findByRole("button", { name: "Upgrade to Pro" });
  expect(screen.getByRole("main")).not.toHaveTextContent("Free for");
});

it("offers a member no plans", async () => {
  await openBilling({ role: "member", plan: undefined });
  await screen.findByText("No active subscription");
  expect(buttons()).toEqual([]);
});

it.each(["past_due", "unpaid", "paused"] as const)(
  "says when a subscription that is %s ends",
  async (status) => {
    await openBilling({
      plan: "pro",
      subscription: { status, cancelAt: date },
    });
    expect(screen.getByRole("main")).toHaveTextContent(
      `Ends on ${format(date)}`,
    );
  },
);

it.each([
  [
    "trialing",
    { trialEnd: date },
    `Trial ends on ${format(date)}, then the paid subscription starts`,
  ],
  ["active", { periodEnd: date }, `Renews on ${format(date)}`],
] as const)(
  "announces the payment before a later end while %s",
  async (status, dates, text) => {
    await openBilling({
      plan: "pro",
      subscription: { status, ...dates, cancelAt: later },
    });
    const main = screen.getByRole("main");
    expect(main).toHaveTextContent(text);
    expect(main).toHaveTextContent(`Ends on ${format(later)}`);
  },
);

// The second is the plugin's own, for an active subscription with the same plan
it.each([
  [409, "SUBSCRIPTION_EXISTS"],
  [400, "ALREADY_SUBSCRIBED_PLAN"],
])("replaces stale offers when the API answers %i %s", async (status, code) => {
  const { user } = await openBilling({ plan: undefined });
  const upgrade = await screen.findByRole("button", {
    name: "Upgrade to Pro",
  });
  // Another admin subscribed meanwhile
  server.organizations = [{ ...acme, plan: "pro" }];
  server.override = (path) =>
    path === "/subscription/upgrade"
      ? failure(status, code, "Already subscribed")
      : undefined;
  upgrade.focus();
  await user.keyboard("{Enter}");

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Already subscribed",
  );
  await screen.findByText("Active");
  expect(buttons()).toEqual(["Manage billing"]);
  expect(screen.getByRole("heading", { name: "Subscription" })).toHaveFocus();
});

it("leaves only the portal while just Stripe knows the subscription", async () => {
  const { user } = await openBilling({ plan: undefined });
  server.override = (path) => {
    if (path === "/subscription/upgrade") {
      return failure(409, "SUBSCRIPTION_EXISTS", "Already subscribed");
    }
    if (path === "/subscription/billing-portal") {
      return failure(500, undefined, "Stripe is down");
    }
  };
  const upgrade = await screen.findByRole("button", { name: "Upgrade to Pro" });
  upgrade.focus();
  await user.keyboard("{Enter}");
  const manage = await screen.findByRole("button", { name: "Manage billing" });
  expect(buttons()).toEqual(["Manage billing"]);
  expect(screen.getByRole("heading", { name: "Subscription" })).toHaveFocus();
  expect(screen.queryByText("No active subscription")).not.toBeInTheDocument();

  await user.click(manage);
  await screen.findByText("Stripe is down");
  expect(screen.getByText("Already subscribed")).toBeVisible();
  expect(buttons()).toEqual(["Manage billing"]);
  expect(requestsTo("/subscription/billing-portal")).toMatchObject([
    { referenceId: acme.id, customerType: "organization" },
  ]);
});

it("keeps the focus on the card when it moved to the other plan before the refusal", async () => {
  const { user } = await openBilling({ plan: undefined });
  const answer = Promise.withResolvers<Response>();
  server.override = (path) =>
    path === "/subscription/upgrade" ? answer.promise : undefined;
  const starter = await screen.findByRole("button", {
    name: "Upgrade to Starter",
  });
  starter.focus();
  await user.keyboard("{Enter}");
  await user.tab();
  expect(screen.getByRole("button", { name: "Upgrade to Pro" })).toHaveFocus();

  answer.resolve(failure(409, "SUBSCRIPTION_EXISTS", "Already subscribed"));
  await screen.findByRole("button", { name: "Manage billing" });
  expect(screen.getByRole("heading", { name: "Subscription" })).toHaveFocus();
});

it("leaves a focus that moved on before the refusal", async () => {
  const { user } = await openBilling({ plan: undefined });
  const answer = Promise.withResolvers<Response>();
  server.override = (path) =>
    path === "/subscription/upgrade" ? answer.promise : undefined;
  await user.click(
    await screen.findByRole("button", { name: "Upgrade to Pro" }),
  );
  const link = screen.getByRole("link", { name: "Members" });
  link.focus();

  answer.resolve(failure(409, "SUBSCRIPTION_EXISTS", "Already subscribed"));
  await screen.findByRole("button", { name: "Manage billing" });
  expect(link).toHaveFocus();
});

it("says so when Stripe cannot be reached", async () => {
  const { user } = await openBilling({ plan: "pro" });
  const answer = Promise.withResolvers<Response>();
  server.override = (path) =>
    path === "/subscription/billing-portal" ? answer.promise : undefined;
  const manage = await screen.findByRole("button", { name: "Manage billing" });
  manage.focus();
  await user.keyboard("{Enter}");
  expect(manage).toHaveTextContent("Opening portal...");
  expect(manage).toHaveAttribute("aria-disabled", "true");
  expect(manage).toBeEnabled(); // `disabled` would drop the focus in a browser
  expect(manage).toHaveFocus();

  // What the API answers to an unexpected error
  answer.resolve(
    Response.json({ error: "Internal Server Error" }, { status: 500 }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not open Stripe. Try again.",
  );
  expect(manage).toHaveFocus();
});

it("opens the portal once, however often it is clicked", async () => {
  const { user } = await openBilling({ plan: "pro" });
  const answer = Promise.withResolvers<Response>();
  server.override = (path) =>
    path === "/subscription/billing-portal" ? answer.promise : undefined;
  const manage = await screen.findByRole("button", { name: "Manage billing" });
  await user.click(manage);
  await user.click(manage);

  answer.resolve(failure(500, undefined, "No Stripe"));
  await screen.findByText("No Stripe");
  expect(requestsTo("/subscription/billing-portal")).toHaveLength(1);
});

it("shows a payment that failed since, when the user returns to the tab", async () => {
  await openBilling({ plan: "pro", subscription: { periodEnd: date } });
  server.organizations = [
    { ...acme, plan: "pro", subscription: { status: "past_due" } },
  ];
  returnToTab();
  await screen.findByText("Payment failed");
});

const endNow: NonNullable<Subscription["endNow"]> = {
  stripeSubscriptionId: "sub_1",
  endsAt: date,
};
/** Paid until `date` without renewing, so it can be ended before that. */
const endable = {
  plan: "pro",
  subscription: { periodEnd: date, cancelAt: date, endNow },
} as const;
/** What confirming sends, as a tRPC batch of one. */
const endInput = { 0: { organizationId: acme.id, ...endNow } };
const keepAccess = `Keep access until ${format(date)}`;

const trpcFailure = (
  status: number,
  code: number,
  name: string,
  message: string,
) =>
  Response.json(
    [{ error: { code, message, data: { code: name, httpStatus: status } } }],
    { status },
  );

async function openEndDialog() {
  const app = await openBilling(endable);
  const trigger = await screen.findByRole("button", {
    name: "End subscription now",
  });
  await app.user.click(trigger);
  const dialog = within(screen.getByRole("dialog"));
  return {
    ...app,
    trigger,
    dialog,
    confirm: dialog.getByRole("button", { name: "End subscription now" }),
  };
}

const heading = () => screen.getByRole("heading", { name: "Subscription" });

it("offers to end a subscription that the API says can end now", async () => {
  await openBilling(endable);
  await screen.findByRole("button", { name: "End subscription now" });
  expect(buttons()).toEqual(["Manage billing", "End subscription now"]);
});

it.each([
  ["a member", "member", { periodEnd: date, cancelAt: date }, []],
  [
    "an owner of a renewing subscription",
    "owner",
    { periodEnd: date },
    ["Manage billing"],
  ],
] as const)(
  "does not offer %s to end it",
  async (_, role, subscription, expected) => {
    await openBilling({
      role,
      plan: "pro",
      subscription: { ...subscription, endNow: null },
    });
    await screen.findByText("Active");
    expect(buttons()).toEqual(expected);
  },
);

it("says what ending does, and keeps access unless confirmed", async () => {
  const { user, trigger, dialog } = await openEndDialog();
  expect(screen.getByRole("dialog")).toHaveAccessibleName(
    "End the subscription of Acme Inc now?",
  );
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
    `The Pro plan is paid until ${format(date)} and does not renew. If you end it now:`,
  );
  expect(
    dialog.getAllByRole("listitem").map((item) => item.textContent),
  ).toEqual([
    "All members lose the paid benefits at once, and the limits of the Free plan apply.",
    "You get no automatic refund or credit for the time that is left.",
    "Nothing is deleted: the organization and your account stay.",
    "This cannot be undone.",
  ]);

  const keep = dialog.getByRole("button", { name: keepAccess });
  expect(keep).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(requestsTo("billing.end")).toEqual([]);
});

it("ends what was shown, once, and says that it has ended", async () => {
  const { user, dialog, confirm } = await openEndDialog();
  const release = hold("/api/trpc/billing.end");
  // In one tick, before the button can show that it is busy
  act(() => {
    confirm.click();
    confirm.click();
  });
  await dialog.findByText("Ending...");

  const keep = dialog.getByRole("button", { name: keepAccess });
  expect(confirm).toHaveTextContent("Ending...");
  for (const button of [keep, confirm]) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toBeEnabled(); // `disabled` would drop the focus in a browser
  }
  await user.keyboard("{Escape}");
  await user.click(keep);
  await user.click(confirm);
  expect(screen.getByRole("dialog")).toBeVisible();

  release();
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(requestsTo("billing.end")).toEqual([endInput]);
  expect(screen.getByRole("main")).toHaveTextContent("Free plan");
  expect(buttons()).toEqual(["Upgrade to Starter", "Upgrade to Pro"]);
  await expectAnnouncement("The subscription has ended.");
  await waitFor(() => expect(heading()).toHaveFocus());
});

it.each([
  [409, -32009, "CONFLICT", "The subscription has changed."],
  [412, -32012, "PRECONDITION_FAILED", "A payment is not settled."],
])(
  "shows why the API refused with %i, and loads billing again",
  async (status, code, name, message) => {
    const { user, dialog, confirm } = await openEndDialog();
    server.override = (path) => {
      if (path !== "/api/trpc/billing.end") return;
      // Why it is refused: the subscription renews again
      server.organizations = [
        { ...acme, plan: "pro", subscription: { periodEnd: later } },
      ];
      return trpcFailure(status, code, name, message);
    };
    await user.click(confirm);

    expect(await dialog.findByRole("alert")).toHaveTextContent(message);
    expect(
      dialog.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Close"]);
    expect(screen.getByText(`Renews on ${format(later)}`)).toBeInTheDocument();

    await user.click(dialog.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(heading()).toHaveFocus());
  },
);

it("shows a refusal to an admin who has just lost the role", async () => {
  const { user, dialog, confirm } = await openEndDialog();
  server.override = (path) => {
    if (path !== "/api/trpc/billing.end") return;
    server.organizations = [
      {
        ...acme,
        role: "member",
        plan: "pro",
        subscription: { periodEnd: date, cancelAt: date },
      },
    ];
    return trpcFailure(403, -32003, "FORBIDDEN", "Only owners and admins");
  };
  await user.click(confirm);
  expect(await dialog.findByRole("alert")).toHaveTextContent(
    "Only owners and admins",
  );
  await user.click(dialog.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(heading()).toHaveFocus());
  expect(buttons()).toEqual([]);
});

it("lets the user try again when it cannot tell whether it ended", async () => {
  const { user, dialog, confirm } = await openEndDialog();
  server.override = (path) =>
    path === "/api/trpc/billing.end"
      ? trpcFailure(
          500,
          -32603,
          "INTERNAL_SERVER_ERROR",
          "Internal Server Error",
        )
      : undefined;
  await user.click(confirm);

  expect(await dialog.findByRole("alert")).toHaveTextContent(
    "We could not confirm that the subscription has ended. Try again: if it has, nothing more happens.",
  );
  expect(screen.getByRole("dialog")).not.toHaveTextContent(
    "Internal Server Error",
  );
  expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();

  server.override = undefined;
  await user.click(dialog.getByRole("button", { name: "Try again" }));
  await expectAnnouncement("The subscription has ended.");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(requestsTo("billing.end")).toEqual([endInput, endInput]);
});

it.each([
  [
    "another subscription",
    {
      periodEnd: later,
      cancelAt: later,
      endNow: { stripeSubscriptionId: "sub_2", endsAt: later },
    },
    `Ends on ${format(later)}`,
  ],
  ["a renewing one", { periodEnd: later }, `Renews on ${format(later)}`],
])(
  "confirms what was shown, although billing has since changed to %s",
  async (_, subscription, text) => {
    const { user, dialog, confirm } = await openEndDialog();
    server.organizations = [{ ...acme, plan: "pro", subscription }];
    returnToTab();
    await screen.findByText(text);
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      expect.stringContaining(format(date)),
    );
    expect(dialog.getByRole("button", { name: keepAccess })).toBeVisible();

    await user.click(confirm);
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "The subscription has changed since this page loaded.",
    );
    expect(requestsTo("billing.end")).toEqual([endInput]);
  },
);

it("says that it has ended when billing cannot be loaded afterwards", async () => {
  const { user, confirm } = await openEndDialog();
  let isEnding = false;
  server.override = (path) => {
    if (path === "/api/trpc/billing.end") isEnding = true;
    else if (isEnding && path === "/api/trpc/billing.subscription") {
      return trpcFailure(500, -32603, "INTERNAL_SERVER_ERROR", "No database");
    }
  };
  await user.click(confirm);

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The subscription has ended, but its new state could not be loaded. Reload the page.",
  );
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("still offers to try again when billing cannot be loaded either", async () => {
  const { user, dialog, confirm } = await openEndDialog();
  server.override = (path) =>
    path.startsWith("/api/trpc/billing.")
      ? trpcFailure(500, -32603, "INTERNAL_SERVER_ERROR", "No database")
      : undefined;
  await user.click(confirm);
  expect(await dialog.findByRole("alert")).toHaveTextContent(
    "We could not confirm that the subscription has ended.",
  );

  server.override = undefined;
  await user.click(dialog.getByRole("button", { name: "Try again" }));
  await expectAnnouncement("The subscription has ended.");
  expect(requestsTo("billing.end")).toEqual([endInput, endInput]);
});

it("says that billing could not be loaded once that dialog is closed", async () => {
  const { user, dialog, confirm } = await openEndDialog();
  server.override = (path) =>
    path.startsWith("/api/trpc/billing.")
      ? trpcFailure(500, -32603, "INTERNAL_SERVER_ERROR", "No database")
      : undefined;
  await user.click(confirm);
  await user.click(await dialog.findByRole("button", { name: "Close" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not load billing.",
  );
});
