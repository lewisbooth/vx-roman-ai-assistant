import { useSyncExternalStore } from "react";
import { BrandedDialog } from "./BrandedDialog";

export function createClearCartConfirmation() {
  let pending: { itemCount: number; finish: (approved: boolean) => void } | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => pending,
    cancel: () => pending?.finish(false),
    request(itemCount: number, signal: AbortSignal): Promise<boolean> {
      if (signal.aborted || pending) return Promise.resolve(false);
      return new Promise((resolve) => {
        const abort = () => finish(false);
        const finish = (approved: boolean) => {
          if (pending?.finish !== finish) return;
          pending = undefined;
          signal.removeEventListener("abort", abort);
          resolve(approved && !signal.aborted);
          notify();
        };
        pending = { itemCount, finish };
        signal.addEventListener("abort", abort, { once: true });
        notify();
      });
    },
  };
}

export function ClearCartConfirmation({ confirmation }: {
  confirmation: ReturnType<typeof createClearCartConfirmation>;
}) {
  const pending = useSyncExternalStore(confirmation.subscribe, confirmation.getSnapshot);
  if (!pending) return null;
  const count = pending.itemCount;
  return (
    <BrandedDialog
      title="Empty your cart?"
      description={`This will remove all ${count} ${count === 1 ? "item" : "items"} currently in your cart.`}
      onClose={() => pending.finish(false)}
    >
      <button type="button" className="roman-dialog-secondary" onClick={() => pending.finish(false)}>
        Keep items
      </button>
      <button
        type="button"
        className="roman-dialog-primary"
        onClick={(event) => {
          if (event.isTrusted) pending.finish(true);
        }}
      >
        Empty cart
      </button>
    </BrandedDialog>
  );
}
