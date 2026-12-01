import type { ReactNode } from "react";

export function MediaCardTarget({ label, onActivate, disabled, children }: {
  label: string;
  onActivate?: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  if (!onActivate) return <>{children}</>;
  return <button type="button" className="roman-window-choice" aria-label={label} disabled={disabled} onClick={onActivate}>
    {children}
  </button>;
}
