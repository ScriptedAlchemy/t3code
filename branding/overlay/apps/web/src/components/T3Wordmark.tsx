import type { SVGProps } from "react";

// Pink Code's mark. The export keeps upstream's name so its call sites stay unchanged.
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 39 53" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M0 0H21A18 18 0 0 1 21 36H12V53H0ZM12 11V25H21A7 7 0 0 0 21 11Z"
        fill="currentColor"
      />
    </svg>
  );
}
