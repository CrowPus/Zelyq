import type { IntegrationInfo } from "../lib/integrations";
import { BrandIcon } from "./BrandIcon";

/** A service's logo on a soft tile of its own colour. */
export function IntegrationLogo({
  info,
  size = "md",
}: {
  info: Pick<IntegrationInfo, "brand" | "color" | "name" | "dark">;
  size?: "sm" | "md" | "lg";
}) {
  const box =
    size === "lg"
      ? "size-12 rounded-xl"
      : size === "sm"
        ? "size-7 rounded-md"
        : "size-10 rounded-lg";
  const icon = size === "lg" ? 26 : size === "sm" ? 15 : 21;
  // A near-black logo vanishes on a dark page: it takes the text colour instead.
  const dark = Boolean(info.dark);
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center border border-border-default ${box} ${dark ? "text-fg" : ""}`}
      style={{
        backgroundColor: `color-mix(in srgb, ${dark ? "var(--text)" : info.color} 9%, transparent)`,
        ...(dark ? {} : { color: info.color }),
      }}
    >
      <BrandIcon brand={info.brand} size={icon} />
    </span>
  );
}
