"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import Link from "next/link";
import { Terminal, Github, ArrowRight, Film } from "lucide-react";
import { ThemeToggle } from "../components/theme-toggle";
import { FlagshipCard } from "../components/demo-showcase";

const REPO_URL = "https://github.com/kiyeonjeon21/vibeframe";
/** The value cards deep-link into these headings, so an anchor change has to be matched in the docs. */
const DOCS_PROJECTS_URL = `${REPO_URL}/blob/main/docs/projects.md`;
const DOCS_TAKES_URL = `${REPO_URL}/blob/main/docs/take-graph.md`;
const INSTALL_COMMAND = "curl -fsSL https://vibeframe.ai/install.sh | bash";

/** Who reaches the engine, through what, and a command that shows it. */
const WAYS_IN = [
  ["People", "The CLI, with a dry run before every paid step", "vibe build launch --dry-run", false],
  ["Coding agents", "Claude Code, Codex, or Cursor through the CLI or MCP tools", "vibe host setup all", false],
  ["Applications", "A versioned HTTP API and a TypeScript SDK", "vibe runtime start --api-port 8787", true],
  ["Automation", "YAML workflows of operations, with a budget and resume", "vibe run workflow.yaml", true],
] as const;

const STEPS = [
  ["vibe init launch --from brief.md", "a storyboard you can edit"],
  ["vibe build launch --dry-run --max-cost 5", "the price, with no key and no spend"],
  ["vibe build launch --max-cost 5", "generate"],
  ["vibe render launch -o renders/final.mp4", "render"],
  ["vibe inspect render launch --cheap", "check the result"],
] as const;
/** Commands are padded to one width so their comments line up. */
const STEP_WIDTH = Math.max(...STEPS.map(([command]) => command.length)) + 2;

export default function LandingPage() {
  return (
    <div className="min-h-screen bg-background overflow-hidden">
      {/* Structured product backdrop */}
      <div className="fixed inset-0 -z-10 bg-background">
        <div className="absolute inset-0 bg-[linear-gradient(to_right,hsl(var(--border))_1px,transparent_1px),linear-gradient(to_bottom,hsl(var(--border))_1px,transparent_1px)] bg-[size:64px_64px] opacity-[0.05]" />
      </div>

      {/* Navigation */}
      <nav className="fixed top-0 left-0 right-0 z-50 border-b border-border/50 bg-background/80 backdrop-blur-md">
        <div className="mx-auto max-w-6xl px-4 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <img src="/logo.svg" alt="VibeFrame" className="w-8 h-8" />
            <span className="text-xl font-bold bg-gradient-to-r from-foreground to-foreground/70 bg-clip-text">
              VibeFrame
            </span>
          </div>
          <div className="flex items-center gap-4">
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe"
              target="_blank"
              className="flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors"
            >
              <Github className="w-5 h-5" />
              <span className="hidden sm:inline">GitHub</span>
            </Link>
            <ThemeToggle />
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe/blob/main/docs/README.md"
              target="_blank"
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors shadow-lg shadow-primary/25"
            >
              Docs
            </Link>
          </div>
        </div>
      </nav>

      {/* Hero */}
      <section className="pt-32 pb-16 px-4 relative">
        <div className="mx-auto max-w-5xl text-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/5 px-4 py-1.5 text-sm text-primary mb-8 animate-fade-in">
            <Terminal className="w-4 h-4" />
            <span>Open source: CLI, MCP server, HTTP API</span>
            <span className="px-2 py-0.5 rounded-full bg-primary/20 text-xs font-medium">
              v{process.env.NEXT_PUBLIC_VERSION}
            </span>
          </div>

          <h1 className="text-5xl sm:text-6xl lg:text-7xl font-bold tracking-tight mb-6 animate-fade-in-up">
            The media execution engine
            <br />
            <span className="text-primary">for humans and agents.</span>
          </h1>

          <p className="text-2xl font-semibold text-foreground/90 mb-4 animate-fade-in-up delay-75">
            Any media. Any model. Any agent. One execution layer.
          </p>

          <p className="text-xl text-muted-foreground max-w-2xl mx-auto mb-10 animate-fade-in-up delay-100">
            VibeFrame runs generation on your own provider keys with a price before you pay, a
            ceiling a run cannot cross, and a record of every result. Video is the first workload:
            Claude Code, Codex, or Cursor turns a brief into a finished MP4 with Seedance, Grok,
            Runway, Kling, or Gemini Omni.
          </p>

          <div className="bg-secondary rounded-xl p-1 max-w-xl mx-auto mb-4 animate-fade-in-up delay-200 shadow-xl border border-border/50">
            <div className="flex items-center gap-2 px-4 py-3 bg-background rounded-lg font-mono text-xs sm:text-sm overflow-x-auto">
              <span className="text-primary flex-shrink-0">$</span>
              <span className="text-foreground whitespace-nowrap">{INSTALL_COMMAND}</span>
              <CopyButton text={INSTALL_COMMAND} />
            </div>
          </div>
          <p className="text-sm text-muted-foreground mb-8 animate-fade-in-up delay-200">
            You can try it without an API key: the whole pipeline runs locally for $0.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 animate-fade-in-up delay-300">
            <Link
              href={REPO_URL}
              target="_blank"
              className="group flex items-center gap-2 rounded-lg bg-primary px-6 py-3 font-medium text-primary-foreground hover:bg-primary/90 transition-all shadow-lg shadow-primary/25"
            >
              <Github className="w-5 h-5" />
              View on GitHub
              <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
            </Link>
            <Link
              href="#demo"
              className="flex items-center gap-2 rounded-lg border border-border px-6 py-3 font-medium hover:bg-secondary hover:border-primary/30 transition-all"
            >
              <Film className="w-5 h-5" />
              Watch a result
            </Link>
          </div>
        </div>
      </section>

      {/* Demo: the one finished artifact on the site */}
      <section id="demo" className="pb-20 px-4 relative">
        <div className="mx-auto max-w-4xl">
          <FlagshipCard />
        </div>
      </section>

      {/* What it adds */}
      <section className="py-20 px-4 border-t border-border/50 relative">
        <div className="mx-auto max-w-6xl">
          <h2 className="text-3xl sm:text-4xl font-bold mb-12 text-center">
            What the provider call does not give you
          </h2>
          <div className="grid lg:grid-cols-3 gap-4">
            <ValueCard
              title="A price before you pay"
              description="A dry run prices the whole build without a key. Over the ceiling, the build refuses to start, and the ceiling holds while it runs."
              href={`${DOCS_PROJECTS_URL}#cost-cap`}
            >
              <code className="text-foreground">vibe build film --max-cost 2 --json{"\n"}</code>
              <code className="text-red-400">{'"code": "COST_CAP_EXCEEDED",\n'}</code>
              <code className="text-red-400">{'"error": "Estimated cost $2.80 exceeds ..."'}</code>
            </ValueCard>
            <ValueCard
              title="A record of every run"
              description="Each generation is saved as a take: the prompt, the files by hash, and what it cost, with where that figure came from. Compare takes and put a better one back."
              href={DOCS_TAKES_URL}
            >
              <code className="text-foreground">vibe take log --since 2026-11-01{"\n"}</code>
              <code className="text-foreground">vibe take sheet --project film{"\n"}</code>
              <code className="text-foreground">vibe take promote &lt;take id&gt;</code>
            </ValueCard>
            <ValueCard
              title="Results that are checked"
              description="The file that came back is measured against what was asked. A failure or a flawed render returns the next commands as JSON, marked safe to run or needing your yes."
              href={`${DOCS_PROJECTS_URL}#host-agent-loop`}
            >
              <code className="text-foreground">vibe inspect render launch --cheap --json{"\n"}</code>
              <code className="text-foreground">vibe scene repair launch --json{"\n"}</code>
              <code className="text-foreground">vibe render launch --json</code>
            </ValueCard>
          </div>
        </div>
      </section>

      {/* Ways in */}
      <section className="py-20 px-4 border-t border-border/50 relative">
        <div className="mx-auto max-w-6xl">
          <h2 className="text-3xl sm:text-4xl font-bold mb-4 text-center">
            One execution layer, four ways in
          </h2>
          <p className="text-muted-foreground text-lg text-center max-w-2xl mx-auto mb-12">
            The same executors, and the same refusals, whichever way a run arrives. The API and
            workflows are experimental: built and tested, verified on mock providers so far.
          </p>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {WAYS_IN.map(([who, how, command, experimental]) => (
              <div key={who} className="rounded-xl border border-border/60 bg-secondary/35 p-5">
                <div className="flex items-center justify-between mb-1">
                  <h3 className="font-semibold">{who}</h3>
                  {experimental ? (
                    <span className="text-[10px] uppercase tracking-wide rounded-full border border-amber-500/40 text-amber-500 px-2 py-0.5">
                      experimental
                    </span>
                  ) : null}
                </div>
                <p className="text-sm text-muted-foreground mb-3">{how}</p>
                <code className="block text-xs text-foreground bg-background/60 border border-border/50 rounded-lg p-2 whitespace-pre-wrap break-words">
                  {command}
                </code>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* How to start */}
      <section id="start" className="py-20 px-4 border-t border-border/50 relative">
        <div className="mx-auto max-w-3xl">
          <h2 className="text-3xl sm:text-4xl font-bold mb-4 text-center">
            One instruction to your agent
          </h2>
          <p className="text-muted-foreground text-lg text-center mb-8">
            After the install, say this in Claude Code, Codex, or Cursor.
          </p>
          <div className="rounded-xl border border-primary/30 bg-primary/5 p-5 mb-8">
            <p className="text-foreground italic">
              &quot;Read <code className="not-italic">vibe context</code>, then make a 30-second
              launch video in <code className="not-italic">launch/</code> from{" "}
              <code className="not-italic">brief.md</code>. Stay under{" "}
              <code className="not-italic">--max-cost 5</code>.&quot;
            </p>
          </div>
          <p className="text-muted-foreground text-center mb-4">Or run the same steps yourself.</p>
          <pre className="rounded-xl border border-border/60 bg-secondary/45 p-5 text-xs sm:text-sm leading-relaxed overflow-x-auto shadow-xl">
            {STEPS.map(([command, comment]) => (
              <span key={command} className="block">
                <code className="text-foreground">{command.padEnd(STEP_WIDTH)}</code>
                <code className="text-muted-foreground">{`# ${comment}`}</code>
              </span>
            ))}
          </pre>
          <p className="text-center text-sm text-muted-foreground mt-8">
            For typed tool calls, <code className="text-primary">vibe host setup all</code> prints
            MCP config for Claude Code, Codex, and Cursor ({process.env.NEXT_PUBLIC_MCP_TOOLS}{" "}
            tools). In Claude Desktop, install the{" "}
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe/releases/latest/download/vibeframe.mcpb"
              className="text-primary hover:underline"
            >
              extension
            </Link>{" "}
            and pick a workspace folder.
          </p>
        </div>
      </section>

      {/* CTA */}
      <section className="py-20 px-4">
        <div className="mx-auto max-w-2xl text-center">
          <h2 className="text-3xl sm:text-4xl font-bold mb-4">
            An open source media execution engine.
          </h2>
          <p className="text-muted-foreground text-lg mb-8">
            MIT licensed, v{process.env.NEXT_PUBLIC_VERSION}. Runs on your keys, under your ceiling,
            from a terminal, an agent, or your own application.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-4">
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe"
              target="_blank"
              className="group flex items-center gap-2 rounded-lg bg-foreground text-background px-6 py-3 font-medium hover:bg-foreground/90 transition-all shadow-lg"
            >
              <Github className="w-5 h-5" />
              Star on GitHub
              <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
            </Link>
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe/blob/main/docs/README.md"
              target="_blank"
              className="flex items-center gap-2 rounded-lg border border-border px-6 py-3 font-medium hover:bg-secondary hover:border-primary/30 transition-all"
            >
              Read the docs
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-border/50 py-8 px-4">
        <div className="mx-auto max-w-6xl flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-muted-foreground">
            <img src="/logo.svg" alt="VibeFrame" className="w-6 h-6" />
            <span>VibeFrame</span>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-muted-foreground">
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe"
              target="_blank"
              className="hover:text-foreground transition-colors"
            >
              GitHub
            </Link>
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe/blob/main/CHANGELOG.md"
              target="_blank"
              className="hover:text-foreground transition-colors"
            >
              Changelog
            </Link>
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe/blob/main/docs/roadmap.md"
              target="_blank"
              className="hover:text-foreground transition-colors"
            >
              Roadmap
            </Link>
            <Link
              href="https://www.npmjs.com/package/@vibeframe/cli"
              target="_blank"
              className="hover:text-foreground transition-colors"
            >
              CLI (npm)
            </Link>
            <Link
              href="https://www.npmjs.com/package/@vibeframe/mcp-server"
              target="_blank"
              className="hover:text-foreground transition-colors"
            >
              MCP server (npm)
            </Link>
            <Link
              href="https://github.com/kiyeonjeon21/vibeframe/blob/main/LICENSE"
              target="_blank"
              className="hover:text-foreground transition-colors"
            >
              MIT License
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

// Copy Button Component
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button
      onClick={handleCopy}
      className="ml-auto text-muted-foreground hover:text-foreground transition-colors"
      title="Copy to clipboard"
    >
      {copied ? (
        <svg
          className="w-4 h-4 text-green-400"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
        </svg>
      ) : (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" strokeWidth="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" strokeWidth="2" />
        </svg>
      )}
    </button>
  );
}

/** One thing VibeFrame adds, with the commands that show it. */
function ValueCard({
  title,
  description,
  href,
  children,
}: {
  title: string;
  description: string;
  href: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col rounded-xl border border-border/60 bg-secondary/35 p-6">
      <h3 className="text-lg font-semibold mb-2">{title}</h3>
      <p className="text-muted-foreground text-sm mb-4">{description}</p>
      <pre className="mt-auto rounded-lg border border-border/50 bg-background/60 p-3 text-xs leading-relaxed overflow-x-auto">
        {children}
      </pre>
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="mt-4 text-sm text-primary hover:underline"
      >
        How it works
      </a>
    </div>
  );
}
