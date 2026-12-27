import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@repo/ui";
import { type RefObject, useRef, useState } from "react";

import { getErrorStatus } from "#lib/errors";
import { formatDate } from "#lib/format-date";
import {
  formatPlan,
  type Subscription,
  type useEndSubscription,
} from "#lib/queries/billing";

type Offer = { plan: string } & NonNullable<Subscription["endNow"]>;

/**
 * Ends a subscription before its last paid day, after a confirmation. Stay mounted
 * without an `offer`: a refetch can withdraw it, or the user can lose the role, while
 * the dialog is open.
 */
export function EndSubscription({
  offer,
  organizationLabel,
  end,
  isBusy,
  headingRef,
}: {
  offer: Offer | null;
  organizationLabel: string;
  end: ReturnType<typeof useEndSubscription>;
  isBusy: boolean;
  /** Gets the focus once the button is gone. */
  headingRef: RefObject<HTMLElement | null>;
}) {
  const [isOpen, setIsOpen] = useState(false);
  // As it was when the dialog opened, so that what is confirmed is what is sent
  const [shown, setShown] = useState<Offer | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // `isPending` arrives a moment later, and a double press can be faster
  const isSentRef = useRef(false);

  // The API has said why, and would say it again. Any other failure leaves open
  // whether the subscription has ended, which only another attempt can tell.
  const status = getErrorStatus(end.error);
  const isRefused = status !== undefined && status < 500;

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (end.isPending || (open && (isBusy || !offer))) return;
        if (open) {
          end.reset();
          setShown(offer);
        }
        setIsOpen(open);
      }}
    >
      {offer && (
        <DialogTrigger asChild>
          <Button
            ref={triggerRef}
            size="lg"
            variant="ghost"
            // Lines up with the text above on phones, where it has its own row
            className="text-destructive hover:text-destructive max-sm:-ml-3 max-sm:h-11 max-sm:px-3 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            aria-disabled={isBusy} // Keeps the focus, unlike `disabled`
          >
            End subscription now
          </Button>
        </DialogTrigger>
      )}
      {shown && (
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] scroll-py-6 overflow-y-auto"
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            // Once the dialog is gone, so that its text does not change on the way
            if (end.isError) end.reset();
            if (triggerRef.current) return;
            event.preventDefault();
            headingRef.current?.focus();
          }}
        >
          {/* Left on phones too, like the list */}
          <DialogHeader className="text-left">
            <DialogTitle className="leading-snug wrap-anywhere">
              {isRefused
                ? "The subscription was not ended"
                : `End the subscription of ${organizationLabel} now?`}
            </DialogTitle>
            {isRefused ? (
              <DialogDescription key="refusal" role="alert">
                {end.error?.message}
              </DialogDescription>
            ) : (
              <DialogDescription>
                The {formatPlan(shown.plan)} plan is paid until{" "}
                {formatDate(shown.endsAt)} and does not renew. If you end it
                now:
              </DialogDescription>
            )}
          </DialogHeader>
          {!isRefused && (
            <ul className="list-disc space-y-1.5 pl-5 text-sm">
              <li>All members lose the paid benefits at once.</li>
              <li>There is no automatic refund or credit for the time left.</li>
              <li>
                Nothing is deleted: the organization and your account stay.
              </li>
              <li>This cannot be undone.</li>
            </ul>
          )}

          {end.error && !isRefused && (
            <p role="alert" className="text-sm text-destructive">
              We could not confirm that the subscription has ended. Try again:
              if it has, nothing more happens.
            </p>
          )}

          <DialogFooter className="sm:flex-wrap">
            <DialogClose asChild>
              <Button
                variant="outline"
                size="lg"
                // Wraps on narrow phones, where a long date does not fit
                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-sm:h-auto max-sm:min-h-11 max-sm:px-3 max-sm:whitespace-normal"
                aria-disabled={end.isPending}
              >
                {end.error
                  ? "Close"
                  : `Keep access until ${formatDate(shown.endsAt)}`}
              </Button>
            </DialogClose>
            {!isRefused && (
              <Button
                variant="destructive"
                size="lg"
                className="max-sm:h-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                aria-disabled={end.isPending}
                onClick={() => {
                  // Not while animating out either
                  if (!isOpen || end.isSuccess || isSentRef.current) return;
                  isSentRef.current = true;
                  const { stripeSubscriptionId, endsAt } = shown;
                  end.mutate(
                    { stripeSubscriptionId, endsAt },
                    {
                      onSuccess: () => setIsOpen(false),
                      onSettled: () => {
                        isSentRef.current = false;
                      },
                    },
                  );
                }}
              >
                {end.isPending
                  ? "Ending..."
                  : end.error
                    ? "Try again"
                    : "End subscription now"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
