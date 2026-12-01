import type { ReactNode } from "react";

export function MediaCardActions({ title, children }: { title: string; children: ReactNode }) {
  return <details className="roman-media-card-actions">
    <summary aria-label={`Actions for ${title}`}>•••</summary>
    <div>{children}</div>
  </details>;
}
