import type { MetadataRoute } from "next";
import { absoluteUrl } from "@/lib/utils";

/** /robots.txt: every page may be indexed, except the API. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: "/api/" }],
    sitemap: absoluteUrl("/sitemap.xml"),
  };
}
