import type { MetadataRoute } from "next";
import { absoluteUrl } from "@/lib/utils";

/** /sitemap.xml: add each public page here, so search engines find it. */
export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: absoluteUrl("/"), lastModified: new Date(), changeFrequency: "weekly", priority: 1 }];
}
