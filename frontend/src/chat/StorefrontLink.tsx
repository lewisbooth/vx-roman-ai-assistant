import { useContext, type ReactNode } from "react";
import { parseInformationalNavigation } from "../../../shared/navigation-tool";
import { RomanViewContext } from "./views";
import type { StorefrontNavigation } from "../navigation/shared";
import { readStoreSupport } from "../tools/store-support";

/** PDF sources stay in model context and the admin audit, never customer links. */
export function isPdfLink(url: string): boolean {
  try {
    return /\.pdf$/i.test(new URL(url, window.location.origin).pathname);
  } catch {
    return false;
  }
}

export function StorefrontLink({
  url,
  navigation,
  className,
  children,
}: {
  url: string;
  navigation: StorefrontNavigation;
  className?: string;
  children: ReactNode;
}) {
  const showView = useContext(RomanViewContext);
  if (isPdfLink(url)) return null;
  const label = <span className={className}>{children}</span>;
  try {
    const origin = window.location.origin;
    const target = new URL(url, origin);
    if (!/^https?:$/.test(target.protocol) || target.username || target.password)
      return label;
    if (target.origin !== origin) {
      if (target.protocol !== "https:" || readStoreSupport().contactUrl !== target.href)
        return label;
      return (
        <a
          href={target.href}
          className={className}
          target="_blank"
          rel="noopener noreferrer"
        >
          {children}
        </a>
      );
    }
    const { path, isCart } = parseInformationalNavigation(
      target.pathname + target.search + target.hash,
    );
    return (
      <a
        href={new URL(path, origin).href}
        className={className}
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          if (showView && isCart) showView("cart");
          else void navigation.navigate(path, undefined, { source: "model" });
        }}
      >
        {children}
      </a>
    );
  } catch {
    return label;
  }
}
