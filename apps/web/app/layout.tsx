import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Inter } from "next/font/google";
import Script from "next/script";
import { ThemeProvider } from "next-themes";
import "./globals.css";

const inter = Inter({ subsets: ["latin"] });

// Counts come from next.config.js (auto-derived from packages/ai-providers
// directory listing + MCP tool name regex), so they stay in sync with the
// source. Falls back to conservative static numbers if env var lookup fails.
const AI_PROVIDERS = process.env.NEXT_PUBLIC_AI_PROVIDERS ?? "13";
const MCP_TOOLS = process.env.NEXT_PUBLIC_MCP_TOOLS ?? "86";
const SHARE_TITLE = "VibeFrame - the media execution engine for humans and agents";
const SHARE_DESCRIPTION = `Any media. Any model. Any agent. One execution layer. Run generation on your own provider keys with a price before you pay, a ceiling a run cannot cross, and a record of every result. Video is the first workload. ${AI_PROVIDERS} AI providers, ${MCP_TOOLS} MCP tools, MIT.`;

const SHARE_IMAGE = {
  // The version is drawn in the image, so a release gets a fresh URL.
  url: `/og.png?v=${process.env.NEXT_PUBLIC_VERSION}`,
  width: 1200,
  height: 630,
  alt: SHARE_TITLE,
};

export const metadata: Metadata = {
  title: SHARE_TITLE,
  description: SHARE_DESCRIPTION,
  keywords: ["media execution engine", "AI video generation", "Seedance", "Grok", "Runway", "Kling", "Gemini Omni", "BYO key", "cost cap", "video CLI", "storyboard to video", "STORYBOARD.md", "DESIGN.md", "AI agent", "agentic CLI", "build-report.json", "review-report.json", "MCP", "YAML pipelines", "Claude Code", "OpenAI Codex", "Cursor", "Aider", "Gemini CLI", "OpenCode", "agents.md", "open source"],
  metadataBase: new URL("https://vibeframe.ai"),
  openGraph: {
    title: SHARE_TITLE,
    description: SHARE_DESCRIPTION,
    type: "website",
    url: "https://vibeframe.ai",
    siteName: "VibeFrame",
    images: [SHARE_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: SHARE_TITLE,
    description: SHARE_DESCRIPTION,
    images: [SHARE_IMAGE],
  },
};

export default function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="icon" href="/logo.svg" type="image/svg+xml" />
        <Script src="https://www.googletagmanager.com/gtag/js?id=G-FMDTLFTKXM" strategy="afterInteractive" />
        <Script id="gtag-init" strategy="afterInteractive">
          {`window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','G-FMDTLFTKXM');`}
        </Script>
      </head>
      <body className={inter.className}>
        <ThemeProvider attribute="class" defaultTheme="dark" enableSystem>
          {children}
        </ThemeProvider>
      </body>
    </html>
  );
}
