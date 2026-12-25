import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy - VibeFrame",
  description:
    "VibeFrame is local-first: no telemetry, no VibeFrame servers in the data path. Content goes only to the AI providers you configure.",
};

const PROVIDER_POLICIES: Array<{ name: string; url: string }> = [
  { name: "Anthropic", url: "https://www.anthropic.com/legal/privacy" },
  { name: "OpenAI", url: "https://openai.com/policies/privacy-policy" },
  { name: "Google", url: "https://policies.google.com/privacy" },
  { name: "ElevenLabs", url: "https://elevenlabs.io/privacy" },
];

export default function PrivacyPage() {
  return (
    <div className="min-h-screen bg-background">
      <main className="mx-auto max-w-3xl px-4 py-16">
        <Link href="/" className="text-sm text-muted-foreground hover:underline">
          ← vibeframe.ai
        </Link>
        <h1 className="mt-6 text-3xl font-bold">VibeFrame Privacy Policy</h1>
        <p className="mt-2 text-sm text-muted-foreground">Last updated: November 29, 2026</p>

        <div className="mt-8 space-y-8 text-sm leading-6">
          <section>
            <p>
              This policy covers the VibeFrame CLI (<code>@vibeframe/cli</code>), the VibeFrame
              MCP server (<code>@vibeframe/mcp-server</code>), and the VibeFrame Claude Desktop
              extension. The canonical source lives in the repository as{" "}
              <a
                className="underline"
                href="https://github.com/kiyeonjeon21/vibeframe/blob/main/docs/privacy.md"
              >
                docs/privacy.md
              </a>
              .
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Summary</h2>
            <p className="mt-2">
              VibeFrame is a local-first tool. It collects no telemetry, runs on your machine,
              and only sends data to AI providers <strong>you</strong> configure and invoke.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Data we collect</h2>
            <p className="mt-2">
              <strong>None.</strong> VibeFrame has no analytics, crash reporting, or usage
              tracking. No data is sent to VibeFrame&apos;s maintainers or any
              VibeFrame-operated server.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Where your content lives</h2>
            <p className="mt-2">Everything VibeFrame writes stays on your machine:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                Projects, storyboards, generated audio/images/video, render outputs, job records,
                and caches are written to the project folder you choose.
              </li>
              <li>
                Each paid generation is recorded as a take: inside a project in{" "}
                <code>&lt;project&gt;/.vibeframe/takes/</code>, and otherwise in{" "}
                <code>~/.vibeframe/takes/</code>. Every take also adds one line (provider, model,
                cost) to <code>~/.vibeframe/ledger.jsonl</code>, so spend can be totalled across
                projects.
              </li>
              <li>
                User-level settings and any keys saved with <code>vibe setup</code> are in{" "}
                <code>~/.vibeframe/config.yaml</code> (or <code>$VIBEFRAME_CONFIG_HOME</code>).
              </li>
              <li>
                The optional local Kokoro voice model is cached in{" "}
                <code>~/.cache/vibeframe/models</code> when the Desktop extension runs it, and in
                the Hugging Face cache otherwise.
              </li>
              <li>
                Retention is under your control: delete the project folder and{" "}
                <code>~/.vibeframe/</code> to remove it all.
              </li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Third-party AI providers</h2>
            <p className="mt-2">
              When you explicitly run a generation or AI-assisted operation, the relevant
              content (narration text, image prompts, media to transcribe or review) is sent to
              the provider you configured for that operation. Depending on the keys you supply,
              that is Anthropic, OpenAI, Google (Gemini), ElevenLabs, Replicate, fal (Seedance),
              Runway, Kling, or xAI. Each provider processes that data under its own privacy
              policy:
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {PROVIDER_POLICIES.map((p) => (
                <li key={p.name}>
                  <a className="underline" href={p.url}>
                    {p.name}
                  </a>
                </li>
              ))}
            </ul>
            <p className="mt-2">
              Seedance on fal accepts images only by URL. When you give it a local image,
              VibeFrame uploads that image to the upload host you configured (ImgBB with{" "}
              <code>IMGBB_API_KEY</code>, or your own S3 bucket) and passes the link to fal.
            </p>
            <p className="mt-2">
              Operations that do not name a provider (ffmpeg-based edits, media detection,
              scene linting, rendering, local Kokoro TTS) run fully locally and send nothing
              anywhere. Tool annotations in the MCP manifest mark which tools reach external
              services (<code>openWorldHint</code>).
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">API keys</h2>
            <p className="mt-2">
              API keys are supplied by you: in the Desktop extension&apos;s settings, a local{" "}
              <code>.env</code> file in your workspace, environment variables, or the config file{" "}
              <code>vibe setup</code> writes (<code>~/.vibeframe/config.yaml</code>, or{" "}
              <code>.vibeframe/config.yaml</code> in a project with <code>--scope project</code>).
              They are stored only on your machine, sent only to the corresponding provider to
              authenticate your own requests, and never transmitted to VibeFrame&apos;s
              maintainers.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Data sharing and selling</h2>
            <p className="mt-2">
              VibeFrame does not share, sell, or transfer your data to anyone. There are no
              VibeFrame servers in the data path.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">About the vibeframe.ai website</h2>
            <p className="mt-2">
              This marketing website (not the CLI, MCP server, or extension) uses Google
              Analytics for aggregate page-view statistics, subject to{" "}
              <a className="underline" href="https://policies.google.com/privacy">
                Google&apos;s privacy policy
              </a>
              . The tools themselves contain no analytics.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Children&apos;s privacy</h2>
            <p className="mt-2">
              VibeFrame is a developer tool and is not directed at children under 13.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold">Contact</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                Issues and questions:{" "}
                <a className="underline" href="https://github.com/kiyeonjeon21/vibeframe/issues">
                  github.com/kiyeonjeon21/vibeframe/issues
                </a>
              </li>
              <li>
                Security reports:{" "}
                <a
                  className="underline"
                  href="https://github.com/kiyeonjeon21/vibeframe/security/advisories/new"
                >
                  report a vulnerability privately
                </a>{" "}
                on GitHub
              </li>
            </ul>
          </section>
        </div>
      </main>
    </div>
  );
}
