import type { ReactElement } from "react";

interface GatewayIconProps {
  readonly src: string;
  readonly mono?: boolean;
}

/**
 * A gateway logo, decorative: the provider's name is always printed next to it. It owns no state on
 * purpose: it is created inside memoised lists. An icon that fails to load hides itself; the main
 * process has already vetted `src`, so no broken image shows. A mono glyph has no colour of its own
 * (`currentColor`, which is black inside an `<img>`), so it is drawn as a mask in the colour of the
 * text around it.
 */
export function GatewayIcon({ src, mono = false }: GatewayIconProps): ReactElement | null {
  if (!src) return null;
  if (mono) {
    return (
      <span
        aria-hidden="true"
        className="block size-3.5 shrink-0 bg-current"
        style={{ WebkitMask: `url("${src}") center / contain no-repeat`, mask: `url("${src}") center / contain no-repeat` }}
      />
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      onError={(e) => {
        e.currentTarget.style.display = "none";
      }}
      className="size-3.5 shrink-0 rounded-[3px] object-contain"
    />
  );
}
