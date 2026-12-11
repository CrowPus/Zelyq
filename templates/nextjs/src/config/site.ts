/**
 * The app's name, words and address, in one place: the page titles, social previews, the
 * sitemap and the web app manifest all read them from here.
 */
export const siteConfig = {
  name: "{{projectName}}",
  description: "Built with Zelyq.",
  /** Where the app is served. Set NEXT_PUBLIC_SITE_URL when it has its own address. */
  url: (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, ""),
  locale: "en_US",
} as const;
