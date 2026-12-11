import { ImageResponse } from "next/og";
import { siteConfig } from "@/config/site";

/**
 * The picture shown when a link to the app is shared (social posts, chats). Drawn from the
 * app's name and description; a page can have its own by adding opengraph-image.tsx next to it.
 */
export const alt = siteConfig.name;
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpengraphImage() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        padding: 80,
        background: "linear-gradient(135deg, #0a0a0a 0%, #262626 100%)",
        color: "#fafafa",
      }}
    >
      <div style={{ fontSize: 76, fontWeight: 700, letterSpacing: -2 }}>{siteConfig.name}</div>
      <div style={{ fontSize: 34, marginTop: 20, color: "#a3a3a3" }}>{siteConfig.description}</div>
    </div>,
    size,
  );
}
