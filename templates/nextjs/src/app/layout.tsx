import type { Metadata, Viewport } from "next";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { siteConfig } from "@/config/site";
import "./globals.css";

/**
 * What every page says about itself unless it says otherwise: a page sets its own title with
 * `export const metadata = { title: "Pricing" }` and gets "Pricing · {{projectName}}".
 */
export const metadata: Metadata = {
  metadataBase: new URL(siteConfig.url),
  title: { default: siteConfig.name, template: `%s · ${siteConfig.name}` },
  description: siteConfig.description,
  applicationName: siteConfig.name,
  icons: { icon: "/favicon.ico" },
  openGraph: {
    type: "website",
    siteName: siteConfig.name,
    title: siteConfig.name,
    description: siteConfig.description,
    url: siteConfig.url,
    locale: siteConfig.locale,
  },
  twitter: { card: "summary_large_image", title: siteConfig.name, description: siteConfig.description },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // next-themes sets the class on <html> before React does: the warning that would cause is expected.
    <html lang="en" suppressHydrationWarning>
      <body>
        <ThemeProvider>
          {/* TooltipProvider lets any <Tooltip> work anywhere; <Toaster> shows what `toast("Saved")` sends. */}
          <TooltipProvider>
            {children}
            <Toaster />
          </TooltipProvider>
        </ThemeProvider>
        {/* Zelyq's element inspector: lets the person point at something in the preview. It does nothing until Zelyq's editor asks it to. */}
        <script src="/zelyq-inspector.js" defer />
      </body>
    </html>
  );
}
