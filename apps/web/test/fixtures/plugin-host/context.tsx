import { Link, useLocation } from "@tanstack/react-router";
import { useLocale } from "gt-react";

export function ContextProbe() {
  const hash = useLocation({ select: (location) => location.hash });
  const locale = useLocale();
  return (
    <>
      <Link to="/" hash="from-plugin">
        Open plugin target
      </Link>
      <output data-testid="plugin-context">
        {hash} · {locale}
      </output>
    </>
  );
}
