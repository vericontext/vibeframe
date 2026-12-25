# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.118.3] - 2026-12-25

### CI/CD

- report every required check on Markdown-only pull requests (#487)

### Documentation

- say what a new provider needs before it is built in (#490)
- AGENTS.md describes the rulesets that guard main (#488)
- record the first live run of the execution layer (#486)

### Fixed

- estimate a Grok clip at what xAI bills, so its reservation is an upper bound (#485)

### Maintenance

- serve vibeframe.ai from the Cloudflare deployment (#493)
- point repository links at kiyeonjeon21/vibeframe (#492)
- export the website as static files and deploy it to Cloudflare (#491)

## [0.118.2] - 2026-12-13

### CI/CD

- run the slow tests once, skip tests for Markdown-only changes, and retry the FFmpeg install (#478)

### Documentation

- show The Receipt, a launch film made under a five-dollar ceiling (#483)
- lead with the execution engine, and keep only tool-facing files at the root (#480)
- MODELS.md keeps only what the model catalog cannot say (#477)
- one map for the docs, a generated OKF listing, and a link check (#476)
- shorten the README and the landing page to one message (#471)

### Fixed

- the compose prompt shows a scene shape that passes vibe scene lint (#482)
- price the character sheet in a stills-only build plan (#474)
- record the model of the video provider that ran in a take's params (#473)
- make a keyframe at its clip's ratio, so 16:9 clips are not cropped from 3:2 stills (#472)

### Maintenance

- name docs/models.md in the CI step, gate messages, and links (#481)
- make the edit hook report, lint Bash edits on stop, gate the pushed checkout, and trim skills and agents (#479)
- refresh the model catalog against the providers' live lists (#475)

## [0.118.1] - 2026-12-13

### CI/CD

- install FFmpeg in build-and-test so the media tests run (#460)

### Fixed

- render with the browser the preflight found, so a system Chrome works without puppeteer's download (#469)

## [0.118.0] - 2026-12-13

### Added

- outcome contracts, a bounded improvement loop and honest positioning docs (engine M8) (#466)
- explainable capability-aware routing and local/cloud placement (engine M7) (#465)
- caller context, runtime identity, remote profiles and an integration example client (engine M6) (#464)
- HTTP execution API with SSE events and a TypeScript SDK (engine M5) (#463)
- versioned media workflows on the job engine (engine M4) (#462)
- runtime-enforced execution policies and decimal budget accounting (engine M3) (#461)
- durable jobs and a local runtime (engine M2) (#459)
- execution contract with capability descriptors and receipts (engine M1) (#458)

### Fixed

- correct stale facts in the docs, the help text, and the cost tiers (#452)

### Maintenance

- include the SDK in /release bumps, and bring AGENTS.md and the README up to the execution layer (#467)
- trim duplicated and stale agent rules (#457)
- a user-only /publish skill that dispatches the npm publish workflow (#454)

## [0.117.2] - 2026-11-29

### Added

- --force takes a list of assets, so a clip can be remade from its keyframe (#446)
- vibe take sheet, a contact sheet of video takes to choose from (#441)
- a build checks each clip it receives and says what to do about a bad one (#440)
- clips run in their own pool, --video-concurrency wide, and --video-wait (#439)
- draft and final video tiers, and per-beat video model and resolution (#438)
- --beat takes several beats and first..last ranges (#437)

### Documentation

- a new showcase film, The Paper Boat, on the site and in the README (#450)
- README and site console show drafting a film and finishing the chosen shots (#444)

### Fixed

- inspect render times a footage cut by its assemble report (#449)
- the footage cut keeps the music bed playing after the last narration (#448)
- the plan keys stills and clips with their character sheets, as the build does (#447)
- site videos play in Safari, served from vibeframe.ai instead of the GitHub release (#445)
- build --dry-run names the provider, model, and tier the plan will use (#443)
- cost-cap retries build the same beats and tier, and skip backdrops only when there are any (#442)
- build clips follow the project aspect and their keyframe's bytes (#436)

## [0.117.1] - 2026-11-28

### Added

- vibe take prune removes take media copies no take can use (#427)
- vibe status job settles the take a job was submitted under (#426)
- meter Omni token usage and estimate Grok and Omni from what they bill (#425)
- review findings point at the takes behind each beat (#423)
- vibe take extend and take edit continue a video take through its provider session (#421)

### Documentation

- new showcase film and a take-graph clip on the README and site (#429)
- plainer README and landing copy, with Grok and the take record (#428)

### Fixed

- a build keeps its cost cap while it runs, and reads build.maxCostUsd (#434)
- a rebuild polls a running video job instead of paying for the clip again (#433)
- template composer scenes pass scene lint, and plan prices compose as build runs it (#431)
- build prices and reports clip cost from what the provider bills (#430)
- vibe take list shows take times in the reader's time zone (#424)

### Maintenance

- skip onnxruntime-node's CUDA download in CI (#432)

## [0.117.0] - 2026-11-06

### Added

- build records every beat asset as a take, and vibe take promote puts one back (#419)
- record every paid generation as a take, with vibe take list/show/log (#418)

### Breaking

- remove the JSON timeline project model and packages/core (#417)

### Fixed

- report the charge xAI and Runway say a video job cost (#416)

## [0.116.4] - 2026-11-05

### Added

- add Kling 4.0 and 3.0 Turbo on Kling's new API (#412)
- vibe audio transcribe --dry-run shows the provider and priced cost (#411)

### Documentation

- record the live Kling 4.0 probe (auth ok, account has no balance) (#413)

### Fixed

- motion and Gemini model choices follow the catalog (#414)

## [0.116.3] - 2026-10-31

### Added

- narration and transcription warn before OpenAI TTS and Whisper shut down (#404)
- Gemini TTS narration (--tts gemini), tried before OpenAI in --tts auto (#399)
- ElevenLabs Scribe v2 transcription with --stt provider selection (#398)

### Changed

- run remix highlights and auto-shorts on their executors (#407)

### Documentation

- record the Kling 4.0 API from the official docs (#409)
- record live probes of Gemini TTS and ElevenLabs Scribe (#403)

### Fixed

- report actual cost from metered provider usage (#406)
- rejected input is a usage error on every command, not a retryable API error (#408)
- temp files go in private mkdtemp dirs, not guessable /tmp paths (#405)
- vibe doctor and vibe setup name commands that exist (#401)
- cost estimates and --json labels name the commands that exist (#400)
- music, sound effects, and storyboards create their output directory (#397)
- a rejected ElevenLabs key fails voice listing instead of listing none (#396)
- --json stdout carries only the envelope (#395)
- Gemini and OpenAI helper failures carry their error kind to every surface (#394)
- reframe fails on the first frame Claude cannot analyze (#393)

## [0.116.2] - 2026-10-26

### Documentation

- give @vibeframe/cli an npm README (#387)

### Fixed

- Claude helper failures propagate as ProviderErrors instead of defaults (#391)
- every pipeline action runs, and a failed `vibe run` exits non-zero (#390)
- keep real provider keys out of every test run (#389)
- edit grade, speed-ramp, reframe, and upscale share one executor each (#388)
- point GPT Image 1.5 at its replacement and refresh the OpenAI reference (#386)

## [0.116.1] - 2026-10-25

### Fixed

- report a missing provider key as API_KEY_MISSING on every paid command (#384)
- paid images and videos land on disk even without `-o` (#381)
- an explicit `-p` provider is never swapped for another paid provider (#380)

### Maintenance

- publish to npm through Trusted Publishing instead of NPM_TOKEN (#383)
- run the provider model check daily and its offline half in CI (#382)

## [0.116.0] - 2026-10-24

### Breaking

- remove the provider methods that predate the typed contracts (#376)
- remove the `fal` alias for `seedance` (#374)
- remove the built-in agent and the LLM adapters only it used (#373)
- remove Veo now that Google shut it down, and stop builds from swapping in another provider (#372)

### Fixed

- count breaking `type!:` commits as unreleased work in release-status (#377)
- generate thumbnail prints "URL: undefined", reports $0, and bypasses the image contract (#375)

### Maintenance

- group breaking commits under "Breaking" in the changelog (#378)

## [0.115.10] - 2026-10-16

### Added

- add Nano Banana 2.1, Claude Haiku 5.5, Gemini 4 Argon and 3.6 Flash to the model catalog (#370)
- put text generation on one provider contract and move storyboard revise off the agent adapters (#368)

### Fixed

- draft init --from storyboards from the brief instead of a fixed demo script (#369)

## [0.115.9] - 2026-10-16

### Fixed

- stop MCP job heartbeats as soon as promoted work settles (#367)
- render scene Lottie overlays frame by frame and ship the runtime with the MCP server (#365)

## [0.115.8] - 2026-10-16

### Fixed

- render Lottie motion overlays over the source video instead of a black frame (#361)
- keep MCP-promoted jobs from reverting to running after they finish (#363)

### Maintenance

- remove the unused ui package and dead CLI helpers (#362)

## [0.115.7] - 2026-10-16

### Added

- put transcription on one contract and route every Whisper call through it (#357)
- put text-to-speech providers on one contract and open narration to all of them (#356)
- put image providers on one contract and drop CLI provider branches (#355)

### Changed

- run audio commands on their executors and the shared HTTP layer (#358)

### Fixed

- dub with a real translation, any TTS provider, and lines placed on time (#359)

## [0.115.6] - 2026-10-04

### Added

- run CLI video executors and job records on the job contract (#352)
- move Seedance and Omni video onto the job contract (#351)
- move Kling and Grok video onto the job contract (#350)
- add the video job contract and provider error taxonomy (#349)

### Changed

- run vibe generate video and fill-gaps on the video executor (#353)

## [0.115.5] - 2026-10-04

### Fixed

- show dry runs in the terminal and stop spinners from hanging them (#347)
- refuse Veo after its 2026-10-22 shutdown and warn until then (#346)

## [0.115.4] - 2026-10-04

### Added

- add a model catalog as the single source of model facts (#343)

### Fixed

- report an image cost estimate instead of zero (#341)
- expire uploaded images and keep S3 uploads private (#340)
- handle queued, cancelled, and square Runway tasks correctly (#339)
- stop the Remotion pre-check from failing on every fresh machine (#338)

### Maintenance

- deprecate vibe agent ahead of its removal before 1.0 (#344)

### Testing

- add a fake provider network and split integration tests (#342)

## [0.115.3] - 2026-10-04

### Added

- accept single Kling API keys (#336)
- upgrade ElevenLabs music and fix truncated Kokoro narration (#335)
- upgrade Grok, Kling, and Seedance video models (#334)
- make Gemini Omni 1.1 Flash the Google video provider (#332)
- move image models to current GA releases (#331)
- move text LLM defaults to current models (#330)

### Fixed

- repair model calls rejected by current provider APIs (#328)

### Maintenance

- add provider reference notes and a model drift check (#329)

## [0.115.2] - 2026-07-26

### Added

- ken-burns keyframe fallback for missing clips in the footage cut (#326)
- per-beat video provider cue + automatic Runway fallback on likeness 422 (#325)
- cinematic finish pass (vignette + film grain) for the footage cut (#324)
- pass --image-model through build to backdrop/keyframe/character generation (#323)
- unattended footage cut via vibe build --composer footage (#322)
- crossfade-cut generated clips with vibe assemble --footage (#321)

## [0.115.1] - 2026-07-26

### Documentation

- add the HyperFrames hybrid recipe and the Seedance face-filter note (#319)

### Fixed

- keep every beat in build-report.json across a --beat run (#318)
- stop real `generate video` runs reporting costUsd 0 (#317)
- stop `init --from` leaving starter scenes beside the draft's (#316)

## [0.115.0] - 2026-07-26

### Added

- make `vibe storyboard revise` work on a scenes/ bundle (#313)
- scaffold new projects as a scenes/ bundle (#312)
- let `vibe scene add` write into a scenes/ bundle (#311)
- let `storyboard set` and `move` write to a scenes/ bundle (#309)
- add `vibe storyboard migrate` to convert a project to the scenes/ bundle (#308)
- read storyboards from a scenes/ bundle as well as one STORYBOARD.md (#307)

### Changed

- make the cue vocabulary one list instead of five (#306)
- make each landing section say one thing, once (#304)

### Documentation

- teach the scenes/ bundle instead of beat blocks (#314)
- document the build and review reports, and link the hero cards to them (#303)

### Fixed

- stop silently merging leftover STORYBOARD.md beats into a scenes/ bundle (#310)
- link the CLI package from the landing, and give #install-to-mp4 a referrer (#305)

## [0.114.0] - 2026-07-25

### Changed

- remove the eight legacy commands, 101 -> 93 (#300)

### Documentation

- state the Hyperframes boundary before teaching any command (#301)

## [0.113.31] - 2026-07-25

### Changed

- group `vibe --help` by use case instead of listing it twice (#298)
- cut the landing page from ten sections to six (#295)

### Documentation

- restructure the README around reading order, 447 -> 306 lines (#297)

### Fixed

- stop promising per-host scaffolds that vibe init never writes (#296)
- drop a cue key that does not exist and trim the README to its own job (#294)

### Maintenance

- remove em dashes from the CLI reference by fixing its sources (#293)

## [0.113.30] - 2026-07-25

### Fixed

- point scene authors at the contract that is actually present (#290)
- make the --max-cost refusal use the structured error envelope (#289)

### Maintenance

- retire the two stale demo videos and the plumbing they needed (#291)

## [0.113.29] - 2026-07-25

### Documentation

- carry the generation positioning through the site body and installer (#285)
- converge every self-description on the generation-layer identity (#283)

### Fixed

- correct the Kokoro download size and cut duplicated README sections (#287)
- make runtime strings and generated templates match the shipped product (#284)

### Maintenance

- replace em dashes with plain dashes in remaining docs (#286)

## [0.113.28] - 2026-07-25

### Documentation

- lead with the generation layer instead of the zero-key path (#281)

### Fixed

- report where the Hyperframes rules actually live (#280)

## [0.113.27] - 2026-07-25

### Added

- lead with the zero-key flow and remove the editor prototype *(web)*

### Changed

- install the Hyperframes skill from upstream instead of vendoring it (#278)
- drop the CLI-internal LLM composer (#276)

### Documentation

- lead README with the verified zero-key first run

### Fixed

- keep render engine chatter off stdout so --json parses (#277)
- write job records atomically to prevent torn reads
- zero-key first-run frictions found in E2E measurement

### Maintenance

- upgrade @hyperframes/producer 0.4.10 to 0.7.71 (#275)

## [0.113.26] - 2026-07-22

### Added

- add experimental Gemini Omni video provider (-p omni)
- OKF-aligned frontmatter standard for docs + workflow files

### Fixed

- detect version bumps that do not cover HEAD *(release)*
- drop fictional /goal 'goal mode'; sync stale hero/provider copy *(web)*

## [0.113.24] - 2026-07-01

### Added

- feature the aurora flagship on the site; fix dead .tape demo refs *(web)*
- extract audio mux into a standalone assemble stage (vibe assemble, render --silent)
- add `vibe preview` cheap draft render command
- promote transcript to a first-class build stage (--stage transcript)
- COMPOSITION.md structural compose-contract (hard-gate parallel to DESIGN.md)
- SCRIPT.md (always) + CHARACTERS.md (kind-gated) + overlay cues
- project --kind drives pipeline stages + default composer
- vibe design validate + DESIGN.md google-labs token front-matter
- structured DESIGN.md parser (google-labs design.md standard)
- bound LLM compose fan-out concurrency (avoid provider rate limits)
- deterministic AI-video composer (vibe build --composer template)

### Changed

- remove orphaned exportCommand and dead helpers
- keep scene scaffolds lean by skipping redundant skill copies
- stop scaffolding legacy vibe.project.yaml; fix budget salvage
- lazy-load vendored Hyperframes skill content (HF-lean)
- replace invented host goal-mode names with host-agnostic agent-loop language

### Documentation

- migrate character-consistency examples from Nova to the aurora showcase
- rename showcase GIF to bust GitHub camo image cache
- upgrade showcase to the research-driven v3 render
- replace README showcase with the new aurora render
- declutter README hero; clarify host-sync scope in AGENTS.md
- document vibe preview and assemble in CLI surface
- retire stale FUNCTIONS.md, FUNCTIONS-TOBE.md, and DEMO-*.md
- sync agent docs with current CLI/MCP surface

### Fixed

- remove remaining VHS-tape wording from the demo page *(web)*
- make root-sync the single source of clip/narration refs (no doubled audio)

### Maintenance

- untrack showcase-aurora render project (committed by mistake)
- ignore flagship-nightshift output and commit attribution config
- add project-auditor agent and local-only agent convention

## [0.113.11] - 2026-06-22

### Added

- pass word-level transcript into per-beat compose prompt *(build)*

### Documentation

- rewrite README for clarity and structure

## [0.113.10] - 2026-06-20

### Documentation

- goal-loop recovery worked example + SFX cue note
- require PR route for all commits including releases

### Fixed

- never invent fallback SFX in scene composition *(scene)*

## [0.113.9] - 2026-06-20

### Added

- print usage on --help / --version *(mcp-server)*

### Documentation

- clarify npm package names in README install

## [0.113.8] - 2026-06-20

### Added

- add Evolink LLM provider

### Documentation

- refresh showcase media with character-consistent render

## [0.113.7] - 2026-06-19

### Fixed

- disable Seedance audio generation for build clips *(scene)*

## [0.113.6] - 2026-06-19

### Documentation

- lead README with the directed-video showcase

### Fixed

- keyframe face consistency + --skip-video asset generation *(scene)*

## [0.113.5] - 2026-06-19

### Fixed

- --skip-video produces a consistent keyframe storyboard *(scene)*

### Maintenance

- gitignore keyframe-demo/ (local demo media)

## [0.113.4] - 2026-06-19

### Added

- keyframe stills as a first-class asset (review before spend) *(scene)*

### Documentation

- add AI video prompting playbook (sheet → image storyboard → multi-scene i2v)

## [0.113.3] - 2026-06-19

### Added

- keyframe → Seedance image-to-video build mode *(scene)*

## [0.113.2] - 2026-06-18

### Added

- character pool → reference-to-video for consistent AI video *(scene)*
- token-accurate Seedance cost in video dry-run *(generate)*
- emit classified nextActions for every workflow state *(status)*
- sync scene add with storyboards *(scene)*

### Maintenance

- harden agent-host sync and document the topology
- enforce patch-primary versioning and document git/PR strategy
- align agent goals and manual release workflow

### Testing

- contract-test the structured error envelope *(cli)*

## [0.113.0] - 2026-06-12

### Added

- add OpenAI narration and bundle WASM kokoro in the Desktop extension *(tts)*

### Maintenance

- add Claude Desktop extension download to the landing page *(web)*
- ship the Desktop-recommended 512x512 extension icon *(mcpb)*

## [0.112.1] - 2026-06-11

### Fixed

- stop overstating backdrop image costs ~15-70x *(build)*

## [0.112.0] - 2026-06-11

### Added

- project_list tool for workspace overview *(mcp)*

## [0.111.3] - 2026-06-11

### Fixed

- pin the ffmpeg gate open in scene-render validation tests *(test)*

## [0.111.2] - 2026-06-11

### Fixed

- stop truncating audio when durations were synced without ffprobe *(scene)*

## [0.111.1] - 2026-06-11

### Fixed

- find ffmpeg under GUI-spawned PATH and decouple asset choices *(mcp)*

## [0.111.0] - 2026-06-11

### Added

- directory-ready extension metadata and tool safety annotations *(mcp)*

## [0.110.0] - 2026-06-11

### Added

- confirm build choices with the user before spending *(mcp)*

## [0.109.2] - 2026-06-10

### Fixed

- load workspace .env before resolving the composer key *(cli)*

## [0.109.1] - 2026-06-10

### Fixed

- drop unresolved ${user_config.*} env values from extension installs *(mcp)*

## [0.109.0] - 2026-06-10

### Added

- package the server as a Claude Desktop MCPB extension *(mcp)*

## [0.108.1] - 2026-06-10

### Fixed

- reject internal phase clips and warn on over-long beats *(scene)*

## [0.108.0] - 2026-06-10

### Added

- add scene_submit so file-less hosts can author scenes themselves *(mcp)*

## [0.107.1] - 2026-06-10

### Fixed

- omit optional deps in the packed MCP smoke install *(ci)*

## [0.107.0] - 2026-06-10

### Added

- rename vibe render --out to -o/--output with deprecated alias *(cli)*
- emit progress notifications and promote long build/render calls to polled jobs *(mcp)*

### Fixed

- pass JSON-RPC frames through the stdout capture and normalise progress scale *(mcp)*
- ignore float-epsilon clip overlaps in scene lint *(cli)*
- walk parent directories for .env discovery in loadEnv *(cli)*
- declare kokoro-js optional dependency so npx installs the TTS graph *(mcp-server)*
- cap beat primitive concurrency and retry ElevenLabs TTS once on 429 *(cli)*
- author and repair scenes at narration-synced beat durations *(build)*

### Testing

- update render describe snapshot for the --output flag rename

## [0.106.9] - 2026-06-09

### Fixed

- ship hyperframe runtime siblings with the bundled server *(mcp)*

## [0.106.8] - 2026-06-09

### Fixed

- improve MCP render output UX (#218)

## [0.106.7] - 2026-06-09

### Fixed

- anchor Claude Desktop MCP workspace

## [0.106.6] - 2026-06-09

### Fixed

- anchor MCP workspace paths

## [0.106.5] - 2026-06-09

### Fixed

- support host app MCP setup

## [0.106.4] - 2026-06-07

### Fixed

- build cli before mcp server in installer

## [0.106.3] - 2026-06-07

### CI/CD

- upgrade actions to Node 24 runtime
- opt into Node 24 action runtime

### Fixed

- handle root help and version shortcut

## [0.106.2] - 2026-06-07

### Testing

- update video-status schema snapshot for Veo

## [0.106.1] - 2026-06-07

### Fixed

- refresh video job status across providers

### Maintenance

- align release automation guidance

## [0.106.0] - 2026-05-23

### Added

- update Gemini defaults and Seedance video options
- add --lottie overlay support to vibe scene add (#212) *(scene)*

### Documentation

- align node setup requirements

## [0.105.2] - 2026-05-17

### Fixed

- harden package exports and shared push checks

## [0.105.1] - 2026-05-17

### Testing

- update provider-resolver expectations and describe snapshots

## [0.105.0] - 2026-05-17

### Added

- add Seedance 2.0 reference-to-video support *(fal)*

### Documentation

- regenerate CLI reference for Seedance reference flags
- add Lottie animation overlay recipe (#211)
- document brief.md and media/ conventions for scene projects
- reframe pitch as brief-to-MP4 with composition-engine boundary
- align README demo videos with valign="top"
- use github user-attachments URLs for README demo videos
- rename doc set + add public FUNCTIONS.md, repoint README to relative demo paths
- refresh landing + README around the new agentic-storyboard demo

### Fixed

- default OpenAI image generation to gpt-image-2 *(generate)*

### Maintenance

- add AGENTS.md as shared agent instructions + Codex config

## [0.104.3] - 2026-05-03

### Fixed

- stop text shimmer in screenshot-captured renders *(cli)*

## [0.104.2] - 2026-05-03

### Fixed

- generate/* honor vibe setup --scope project keys from nested directories *(cli)*

## [0.104.1] - 2026-05-03

### Fixed

- seed CLI bin placeholder before pnpm install + soften libass warning *(install)*

## [0.104.0] - 2026-05-03

### Added

- XDG-aware paths for setup --scope user/project + legacy ~/.vibeframe migration *(cli)*

## [0.103.1] - 2026-05-03

### Fixed

- truncate long setup prompt options to terminal width *(cli)*
- replace any scene-build test reports *(cli)*

## [0.103.0] - 2026-05-03

### Added

- expand build image providers (gemini/grok) + dogfood smoke + project AGENTS.md *(cli)*

### Fixed

- replace explicit any with proper types (#207) (#209) *(cli)*

## [0.102.0] - 2026-05-02

### Added

- asset metadata sidecars + product-surface filtering + storyboard draft hardening *(cli)*

## [0.101.0] - 2026-05-02

### Added

- cache-aware build planning + asset reference cues + review report fixOwners *(cli)*

## [0.100.0] - 2026-05-02

### Added

- add product-surface taxonomy + LLM storyboard revise + beat-scoped flows — FUNCTIONS-TOBE P2 *(cli)*

## [0.99.1] - 2026-05-02

### Added

- add vibe status job/project — completes FUNCTIONS-TOBE P1 #6 *(cli)*

## [0.99.0] - 2026-05-02

### Added

- wire inspect render --ai through Gemini + add --model/--dry-run *(cli)*

## [0.98.0] - 2026-05-02

### Added

- land FUNCTIONS-TOBE P1 — inspect project/render, scene repair, review-report *(cli)*

## [0.97.1] - 2026-05-02

### Fixed

- update CLI_TREE + tool count for 0.97 surface *(mcp-server)*

## [0.97.0] - 2026-05-02

### Added

- land FUNCTIONS-TOBE P0 — init --from, plan, storyboard, build stages *(cli)*

### CI/CD

- fix GitHub Release auto-creation for auto-tag dispatched runs
- add concurrency cancel + dedupe lint into single run

### Documentation

- require rebuild before gen:reference in manual flow *(release)*

### Fixed

- swap quickstart demo for coming-soon placeholder *(web)*

### Maintenance

- close pre-push gaps + add permissions allowlist *(.claude)*

## [0.96.2] - 2026-05-02

### Fixed

- use partial mock for ai-providers + regenerate cli-reference *(cli)*

## [0.96.1] - 2026-05-02

### Maintenance

- clean up legacy docs/demos and refresh infrastructure

## [0.96.0] - 2026-05-02

### Added

- add edit motion-overlay + rename walkthrough → guide *(cli)*

### Documentation

- align README, web, and docs with guide rename + motion-overlay
- rewrite DEMO_v2 to mirror real Claude Code flow + clarify two-yaml setup

## [0.95.2] - 2026-05-01

### Fixed

- disambiguate motion-graphics routing — generate motion vs edit text-overlay *(cli)*

## [0.95.1] - 2026-05-01

### Fixed

- scope DESIGN.md hard-gate to BUILD flow + verb-less paste defaults to ASSET *(cli)*

## [0.95.0] - 2026-05-01

### Added

- project-scope config walks up through ancestor directories *(cli)*

### Documentation

- add DEMO_v2 + ASSET/BUILD/REMIX routing in agent scaffolds

## [0.94.1] - 2026-05-01

### Fixed

- simplify isProviderChoiceConfigured — drop unused extra-keys lookup *(cli)*

## [0.94.0] - 2026-05-01

### Breaking

- drop FAL_KEY back-compat alias — FAL_API_KEY is the only canonical name *(providers)*

## [0.93.0] - 2026-05-01

### Added

- canonical FAL_API_KEY env name + envAliases back-compat mechanism *(providers)*

## [0.92.0] - 2026-05-01

### Added

- pluggable upload host (imgbb default, S3 optional) for image-to-video URLs *(cli)*

## [0.91.9] - 2026-05-01

### Fixed

- setup wizard — Esc/← keyboard shortcut for Back *(cli)*

## [0.91.8] - 2026-05-01

### Fixed

- setup wizard — Back navigation in features and providers steps *(cli)*

## [0.91.7] - 2026-05-01

### Fixed

- setup wizard — sticky pre-selection of already-configured providers *(cli)*

## [0.91.6] - 2026-05-01

### Fixed

- envelope snapshots — make CLI invocation hermetic so CI matches dev *(cli)*

## [0.91.5] - 2026-05-01

### Fixed

- tests — invoke built CLI instead of tsx, ~50% faster suite *(cli)*

## [0.91.4] - 2026-05-01

### Fixed

- setup wizard — chunked-input safety, post-section continue loop, no pre-checked provider *(cli)*

## [0.91.3] - 2026-05-01

### Fixed

- setup wizard multi-select — pick-focused must redraw + clearer hint *(cli)*

## [0.91.2] - 2026-05-01

### Fixed

- setup wizard header — make scope explicit with path + intent line *(cli)*

## [0.91.1] - 2026-05-01

### Fixed

- setup wizard — per-feature provider picker with Enter-selects-default *(cli)*

## [0.91.0] - 2026-05-01

### Added

- split fal/seedance — fal.ai is the gateway, Seedance is the model *(providers)*

## [0.90.0] - 2026-05-01

### Added

- config scope (user / project) — opt into per-project config.yaml *(cli)*

### Documentation

- 1.0 readiness audit + drift fixes

## [0.89.0] - 2026-04-30

### Added

- shell completion (zsh / bash / fish) generated from program tree *(cli)*

## [0.88.0] - 2026-04-30

### Added

- catalog clarity — label doctor counts, hide power-user, tag 24 free, dynamic footer *(cli)*

## [0.87.0] - 2026-04-30

### Added

- cost UX wrap-up — run dry-run rollup, arrow agent confirm, schema filter *(cli)*

## [0.86.0] - 2026-04-30

### Added

- cost-tier UX polish — REPL spend, doctor mix, build estimate *(cli)*

## [0.85.0] - 2026-04-30

### Added

- cost-aware agent — high-cost confirm gate + --budget-usd cap *(cli)*

### Maintenance

- refresh fal/Kling/ImgBB SKIP messages with check-dates *(cli)*

## [0.84.0] - 2026-04-30

### Added

- add architecture walkthrough topic *(cli)*
- cost in schema --list + colorize tier footer *(cli)*

### Maintenance

- add `pnpm typecheck` script + wire into pre-push hook *(ci)*
- fix strict tsc errors in open-url and key-live-test specs *(test)*

## [0.83.0] - 2026-04-30

### Added

- live-test Runway via /v1/organization *(cli)*
- cost-tier annotations on every paid subcommand *(cli)*

### Documentation

- add architecture audit for agent / build / run *(cli)*
- add mental-model boundary doc for 6 top-level verbs *(cli)*

### Maintenance

- soft-deprecate edit silence-cut --analyze-only *(cli)*

## [0.82.0] - 2026-04-30

### Added

- live key verification + first-run demo nudge *(cli)*

### Maintenance

- auto-create GitHub Release on tag push *(ci)*

## [0.81.0] - 2026-04-30

### Added

- clipboard auto-copy + live key test + fal/imgbb formats *(cli)*
- density cleanup — doctor / setup --show / --help *(cli)*

### Changed

- align source filenames with user-facing command names *(cli)*

### Fixed

- match `git -C <dir> push` and other arg variants *(hooks)*

## [0.80.1] - 2026-04-30

### Added

- browser-open hotkey + arrow Confirm + dual walkthrough surfacing *(cli)*

## [0.80.0] - 2026-04-30

### Added

- rework setup wizard UX + non-interactive mode *(cli)*

### Changed

- rename project commands to timeline + add timeline.json *(cli)*

### Fixed

- match scoped feat/fix commits in pre-push validator *(hooks)*

### Maintenance

- bump landing MCP tools fallback to 68
- wire `gen:reference` into the release skill (no CI gate)

## [0.79.3] - 2026-04-30

### Documentation

- auto-generated CLI reference + agent context overhaul (v0.79.3)

## [0.79.2] - 2026-04-29

### Documentation

- fix `-s` short flag in DEMO.md generate image example

## [0.79.1] - 2026-04-29

### Fixed

- v0.79.1 patch — doctor ffmpeg fix message + validation parity *(cli)*

## [0.79.0] - 2026-04-29

### Fixed

- v0.79 patch — broken help examples, stale walkthroughs, structured errors *(cli)*

## [0.78.0] - 2026-04-29

### Breaking

- v0.78 polish — critical bug fixes + short flag dedup *(cli)*

## [0.77.0] - 2026-04-29

### Breaking

- v0.77 polish — verb-first leaves + timeline symmetry *(cli)*

## [0.76.0] - 2026-04-29

### Breaking

- align MCP tool names with the v0.74 CLI surface *(mcp)*

## [0.75.0] - 2026-04-29

### Breaking

- drop v0.74 deprecation aliases (v0.75 cleanup) *(cli)*

## [0.74.0] - 2026-04-29

### Added

- redesign top-level command UX for v0.74 *(cli)*

### Documentation

- align all surface docs with v0.74 CLI redesign

## [0.73.0] - 2026-04-29

### Added

- align landing page with init / build / render headline *(web)*
- add top-level `vibe build` / `vibe render` and refactor scene flow *(cli)*
- surface Seedance as primary name with `seedance` alias *(providers)*
- improve --describe enum extraction (Issue #33 — 2d, final) (#201) *(cli)*
- --json coverage for timeline + project + export (Issue #33 — 2c-coverage) (#199) *(cli)*

### CI/CD

- resolve Vercel ignoreCommand from repo root
- add Vercel ignored build step for OSS preview cost control

### Documentation

- align docs / demo page / mcp README with Seedance + build/render rename
- rewrite README and DEMO around init / build / render flow
- agent-era headline + v0.72 sync across README, landing, ROADMAP

### Fixed

- align init.test.ts with new `--type scene` default *(cli)*
- make twitter-image runtime export static *(web)*

### Maintenance

- regenerate .env.example after Seedance rename *(env)*
- replace cinematic-v060 promo with sample-demo-final *(demos)*
- drop examples/ in favor of `vibe init` + docs walkthrough
- drop stale v0.69-deprecated test markdowns *(scripts)*
- standardize VHS tapes + new index README *(demos)*

### Testing

- --describe + --dry-run envelope snapshot tests (Issue #33 — 2e) (#200) *(cli)*

## [0.72.0] - 2026-04-28

### Added

- GEMINI.md scaffold for Gemini CLI parity (4c, deferred from #184) (#190) *(init)*

### Breaking

- complete envelope migration — scene/timeline/pipeline/analyze (Issue #33 — 2c-sweep-3) (#197) *(cli)*
- migrate edit/audio/detect/batch/project/export/init to outputSuccess (Issue #33 — 2c-sweep-2) (#196) *(cli)*
- migrate generate.* to outputSuccess envelope (Issue #33 — 2c-sweep-1) (#195) *(cli)*
- new --json envelope on generate image (Issue #33 — 2c-canary) (#194) *(cli)*

### Documentation

- CLI UX audit baseline (Issue #33 — 2a, no code changes) (#192)
- expand host coverage + Walkthrough section (4d, deferred from #184) (#191) *(mcp-server)*
- expand AGENTS.md template host list to all six (4b, deferred from #184) (#189) *(init)*

### Fixed

- exit code enforcement — replace raw process.exit (Issue #33 — 2b) (#193) *(cli)*

### Maintenance

- rename claude.tape → host-agent.tape (4a, deferred from #184) (#188) *(demos)*

### Release

- v0.72.0 — Issue #33 --json envelope standardization (#198)

## [0.71.0] - 2026-04-28

### Added

- vibe walkthrough — universal slash-command equivalent (#185)
- recognize Gemini CLI + OpenCode (#183) *(agent-detect)*

### Documentation

- fold "Claude Code deeper integration" into universal walkthroughs (#186)
- expand to all 6 detected agent hosts (closes #52) (#184) *(positioning)*

### Release

- v0.71.0 — agent-host coverage + universal walkthroughs (#187)

## [0.70.0] - 2026-04-28

### Added

- scene composer readiness section (Plan H — Phase 4) (#181) *(doctor)*
- mode dispatch on vibe scene build (Plan H — Phase 3) (#180) *(scene)*
- scene_compose_prompts agentic primitive (Plan H — Phase 2) (#178) *(scene)*
- install Hyperframes skill into user projects (Plan H — Phase 1) (#177) *(scene)*
- unlock multi-provider composer (Claude / OpenAI / Gemini) (#176) *(scene)*

### Release

- v0.70.0 — Plan H (agentic composer) + multi-provider composer (#182)

## [0.69.0] - 2026-04-28

### Documentation

- highlight scaffold workflow + OSS provider plugin row (#171) *(readme)*

### Release

- v0.69.0 — Plan G Phases 2–5 + CLI cleanup (~6,000 L removed) (#175)

## [0.68.0] - 2026-04-28

### Maintenance

- v0.68.0 release — Plan G Phase 1 (#163)

## [0.67.0] - 2026-04-28

### Added

- VHS tape files for v0.61+ wizard flow + DEMO.md rewrite (#147) *(demo)*

### Fixed

- align landing with v0.63 — drop deprecated script-to-video, add wizard section (#153) *(web)*

### Maintenance

- v0.67.0 release — bump version + CHANGELOG (#161)

## [0.63.0] - 2026-04-26

### Added

- add cinematic demo hero + drop redundant Features grid (v0.62 C5) (#146) *(web)*
- scene-build + scene-render pipeline actions (v0.62 C1) (#142) *(pipeline)*
- vibe doctor — scope-aware diagnostics + next-step hint (v0.61 C3) (#140) *(cli)*
- vibe init — project-scope scaffold (v0.61 C2) (#141) *(cli)*
- vibe setup overhaul — user-scope wizard + agent host detection (v0.61 C1) (#138) *(cli)*

### Documentation

- move ROADMAP-v0.58.md to docs/archive (v0.62 C4) (#145) *(archive)*
- refresh README + ROADMAP for v0.60.0 (#137)

### Maintenance

- BUILD vs PROCESS framing — pipeline group + AGENTS.md template (v0.63 C3+C4) (#151)
- delete viral / b-roll / narrate (v0.63 C2) (#149) *(pipeline)*
- widen script-to-video deprecation to the whole command (v0.63 C1) (#148) *(pipeline)*
- deprecate script-to-video --format scenes (v0.62 C3) (#144) *(pipeline)*
- consolidate skill pack 4 → 2 (v0.62 C2) (#143) *(skills)*

## [0.60.0] - 2026-04-26

### Added

- vibe scene build — one-shot storyboard → MP4 (v0.60 C3) (#135) *(scene)*
- YAML frontmatter + per-beat cues (v0.60 C2) (#133) *(storyboard)*

### Fixed

- bake timeline-duration rule into compose-scenes prompt (v0.60 demo black-hold fix) (#131) *(scene)*
- drop -q shorthand from quality flags (collides with --quiet) (#130) *(cli)*

### Maintenance

- commit v0.60 cinematic MP4 + restore MP4 hero on /demo (#132) *(demo)*

## [0.59.0] - 2026-04-26

### Added

- vibeframe-promo end-to-end pipeline (v0.59 C7) (#128) *(examples)*
- per-beat fanout + onProgress callback (v0.59 C6) (#127) *(scene)*
- register compose-scenes-with-skills action (v0.59 C5) (#126) *(pipeline)*
- lint retry loop wraps composeBeatHtml (v0.59 C4) (#125) *(scene)*
- single-beat Claude composer + input-hash cache (v0.59 C3) (#124) *(scene)*
- parse STORYBOARD.md into beats (v0.59 C2) (#123) *(scene)*
- vendor Hyperframes skill bundle for compose-scenes-with-skills (v0.59 C1) (#122) *(skills)*

### Changed

- remove deprecated 'narrations' field — use narrationEntries throughout (#118) *(pipeline)*
- drop 3 deprecated composite helpers (-96 lines) (#116) *(remotion)*
- strip continuous body-motion helpers (Pass 2 simplification) (#113) *(scene-emit)*
- extract shared OpenAI image helper (closes #58) (#112) *(image)*

### Documentation

- commit-by-commit plan for compose-scenes-with-skills (#121) *(v0.59)*
- slim 312→103 lines, point to ROADMAP-v0.58.md as canonical (#120) *(roadmap)*
- add catalog README, link from main README (#119) *(examples)*
- restore asciinema embeds + add v0.58 callout (R1 stopgap) (#114) *(demo)*

### Fixed

- cast commander strings to ImageOptions unions in shared helper (#115) *(image)*

### Maintenance

- drop vestigial entries for tracked dev docs (#117) *(gitignore)*

### Testing

- end-to-end smoke harness for compose-scenes-with-skills (C8) (#129) *(v0.59)*
- pre-flight experiment validates compose-scenes-with-skills hypothesis (#111) *(v0.59)*

## [0.58.0] - 2026-04-26

### Added

- DESIGN.md hard-gate + 8 visual styles (v0.58.0) (#107) *(scene)*
- comprehensive 5-scene dogfood with gpt-image-2 backdrops (#103) *(demo)*
- idle hero pulse + tighter durations (kill the dead body) (#102) *(scene)*
- crossfade transitions + bumped Ken-Burns (kill the pause) (#100) *(scene)*
- robust emit defaults — Ken-Burns motion + auto-fit text (#98) *(scene)*

### Documentation

- mark surface recordings 'coming soon' + rebuild DEMO.md follow-along (#108) *(demo)*
- honest positioning vs Hyperframes (build-on, not compete) (#96) *(readme)*
- refresh landing copy + share metadata for v0.57 defaults (#93) *(web)*

### Fixed

- treat --duration as minimum so narration never gets clipped (#109) *(scene)*
- z-index inversion eliminates mid-overlap luma dip (#101) *(scene)*
- restore narration on the v0.55 self-promo MP4 (audio was missing) (#99) *(demo)*
- MCP tool count is 58, not 59 (test fixtures over-count) (#97) *(counts)*

### Maintenance

- standardise README comparison table on 58 MCP tools + harden sync hook (#110) *(counts)*
- drop orphan binaries + components after hero pivot (#106) *(demo)*
- drop synthesised hero MP4, lead with asciinema, set v0.58 roadmap (#105) *(demo)*
- broaden sync drift detection (catches today's 7 missed cases) (#95) *(hooks)*

## [0.57.3] - 2026-04-25

### Documentation

- refresh AI provider list for v0.56 / v0.57 (#91) *(readme,web)*

### Fixed

- refresh onboarding for fal + Kokoro defaults (v0.57.3) (#92) *(cli)*

## [0.57.2] - 2026-04-25

### Fixed

- provider priority resolves correctly when multiple keys are set (v0.57.2) (#90) *(cli)*

## [0.57.1] - 2026-04-25

### Fixed

- allow -p fal in vibe generate video (v0.57.1) (#89) *(cli)*

## [0.57.0] - 2026-04-25

### Added

- add fal.ai provider hosting Seedance 2.0 (v0.57.0) (#88) *(fal)*

## [0.56.0] - 2026-04-25

### Added

- default text-to-image to OpenAI gpt-image-2 (v0.56.0) (#86) *(image)*

### Documentation

- polish v0.55 self-promo — unified visuals, BGM, no black tail (#84) *(web)*
- refresh /demo page with v0.55 self-promo + 3-surface section (#83) *(web)*
- clearer quickstart + agent-mode + Claude Code walkthrough (#82) *(demos)*
- vibe scene render vs npx hyperframes render (#81) *(comparison)*

### Fixed

- drop tail fade-out from announcement + simple presets (#85) *(scene)*

## [0.55.2] - 2026-04-25

### Documentation

- asciinema quickstart embed in README (#79) *(demo)*

### Fixed

- auto TTS fallback to Kokoro + actionable FFmpeg message (v0.55.2) (#80) *(cli)*

## [0.55.1] - 2026-04-25

### Fixed

- bundle CLI with esbuild so npm install actually works (v0.55.1) (#78) *(cli)*

## [0.55.0] - 2026-04-25

### Added

- post-render ffmpeg audio mux (v0.55 c2/3) (#76) *(scene)*
- scene-audio-scan helper for post-render mux (v0.55 c1/3) (#75) *(scene)*

### Maintenance

- release v0.55.0 — audio in rendered MP4 (v0.55 c3/3) (#77)

## [0.54.0] - 2026-04-25

### Added

- word-by-word GSAP timing in emitSceneHtml (v0.54 c5/6) (#72) *(scene)*
- auto Whisper transcribe + --narration-file (v0.54 c4/6) (#71) *(scene)*
- TTS router with Kokoro fallback + --tts flag (v0.54 c3/6) (#70) *(scene)*
- local Kokoro-82M TTS provider (v0.54 c2/6) (#69) *(kokoro)*
- word-level timestamps via granularity option (v0.54 c1/6) (#68) *(whisper)*

### Documentation

- TTS + word-sync examples, skill, smoke (v0.54 c6/6) (#73) *(scene)*

## [0.53.0] - 2026-04-25

### Added

- scene_init/add/lint/render tools + MCP mirror (MVP 1 c6/8) (#65) *(agent)*
- script-to-video --format scenes (MVP 1 c5/8) (#64) *(pipeline)*
- vibe scene render via Hyperframes producer (MVP 1 c4/8) (#63) *(scene)*
- vibe scene lint via runHyperframeLint (MVP 1 c3/8) (#62) *(scene)*
- add template-based vibe scene add (MVP 1 c2/8) (#61) *(scene)*
- scaffold vibe scene init + bilingual project layout (MVP 1 c1/8) (#60) *(scene)*
- auto-tag main on version bump (closes #51) (#59) *(ci)*

### Documentation

- /vibe-scene skill + scene-promo example + README (MVP 1 c7/8) (#66) *(scene)*

## [0.52.1] - 2026-04-24

### Fixed

- wire gpt-image-2 alias in "vibe generate image" (#57) *(generate)*

## [0.52.0] - 2026-04-24

### Added

- add GPT-Image-2 opt-in support (#56) *(openai-image)*

## [0.51.0] - 2026-04-24

### Added

- bump opus alias to Claude Opus 4.7 (#55) *(motion)*

## [0.50.0] - 2026-04-24

### Added

- Lottie overlay via Hyperframes backend (closes #41) (#54)

### Fixed

- bump @hyperframes/producer 0.4.4 → 0.4.6 (+ webgpu types) (#53) *(deps)*

## [0.49.1] - 2026-04-19

### Changed

- dedup CLI over executeScriptToVideo / executeRegenerateScene (#48)

### Fixed

- surface provider errors + correct billing hint for 429 balance (#50) *(pipeline)*

## [0.48.6] - 2026-04-19

### Fixed

- regenerate-scene reads YAML or JSON storyboard (#47) *(pipeline)*

## [0.48.5] - 2026-04-19

### Added

- support grok + veo in regenerate-scene *(pipeline)*

## [0.48.4] - 2026-04-19

### Fixed

- enforce integer/discrete duration for Grok and Veo *(providers)*

## [0.48.3] - 2026-04-19

### Added

- restore grok + veo for script-to-video CLI *(pipeline)*

## [0.48.2] - 2026-04-19

### Documentation

- correct Node version scope in upstream issue tracker
- track Hyperframes upstream issue heygen-com/hyperframes#334

### Fixed

- validate required tool args before dispatch *(mcp-server)*

### Maintenance

- gitignore *.tsbuildinfo

## [0.48.1] - 2026-04-19

### Fixed

- default Hyperframes to sequential capture *(pipeline)*

### Maintenance

- remove MCP beta label *(web)*

## [0.48.0] - 2026-04-18

### Added

- add pipeline_run for declarative YAML pipelines *(mcp-server)*

## [0.47.1] - 2026-04-18

### Added

- custom bitrate, fps, resolution, codec options *(export)*

### Fixed

- bundle runtime deps to prevent ERR_MODULE_NOT_FOUND *(mcp-server)*

### Testing

- cover HTTP/network/timeout provider error hints
- cover provider error hints (#42)

## [0.47.0] - 2026-04-18

### Added

- Hyperframes render backend v0.47.0 *(pipeline)*
- Hyperframes render backend scaffold *(pipeline)*

### Documentation

- Phase 1 Part B master plan for Hyperframes adapter
- Phase 0 discovery — Lottie + Hyperframes probe results

### Fixed

- add DOM lib to tsconfig for transitive @hyperframes types *(mcp-server)*
- add DOM lib to CLI tsconfig for @hyperframes/engine compatibility *(build)*
- skip Hyperframes render test in CI environment *(test)*

## [0.46.2] - 2026-04-18

### Fixed

- fail fast when script-to-video generator is unsupported *(cli)*
- surface error, seed budget, preserve action on resume *(pipeline)*

## [0.46.1] - 2026-04-18

### Fixed

- match "Incorrect API key" in provider error hints *(cli)*
- load .env before executing steps *(pipeline)*

## [0.46.0] - 2026-04-18

### Added

- add budget + effort (Opus 4.7 Task Budgets) *(pipeline)*
- add Claude Code Skills for CLI discovery
- add light/dark mode toggle *(web)*

### Documentation

- reposition as "The video CLI for AI agents"

### Fixed

- standardize demo/doctor JSON output + expand error hints *(cli)*
- include pnpm-lock.yaml for next-themes dependency

## [0.45.0] - 2026-04-11

### Added

- add Video as Code section to landing page

### Documentation

- update README and ROADMAP with Video as Code, MCP 53 tools, new features

## [0.44.0] - 2026-04-11

### Added

- add `vibe run` — Video as Code with declarative YAML pipelines

## [0.43.0] - 2026-04-11

### Added

- cost estimation in dry-run, setup wizard improvements, smart error hints

## [0.42.0] - 2026-04-11

### Added

- storyboard YAML format, GIF export, default provider settings

## [0.41.0] - 2026-04-11

### Added

- add generate_storyboard MCP tool (53 tools total)
- expand MCP server from 47 to 52 tools — grade, speed-ramp, reframe, interpolate, upscale

## [0.40.0] - 2026-04-11

### Added

- add --describe flag, schema drift tests, provider unit tests

## [0.39.0] - 2026-04-11

### Added

- add `vibe context` command + improve help text for agents

## [0.38.0] - 2026-04-11

### Added

- add `vibe demo` command — instant showcase without API keys

### Documentation

- add cookbook with 10 practical recipes + link from README
- add zero API key getting started section to README

## [0.37.0] - 2026-04-11

### Added

- expand MCP server from 36 to 47 tools — image, video, audio

## [0.36.0] - 2026-04-08

### Added

- add speech/sound-effect/music MCP tools + execute functions (33→36)
- add detection MCP tools + extract execute functions (30→33)
- add 3 MCP tools — motion, animated caption, regenerate scene (27→30)

### Maintenance

- add workflow_dispatch trigger to publish workflow

## [0.35.0] - 2026-04-08

### Added

- improve onboarding UX — single banner, key links, step progress

## [0.34.1] - 2026-04-08

### Fixed

- add Remotion fallback for text-overlay and improve Runway/Remotion reliability

## [0.34.0] - 2026-04-08

### Added

- improve CLI UX for agentic use — discoverability, safety, context

### Fixed

- improve narration-video sync and add FFmpeg filter checks to doctor

## [0.33.1] - 2026-04-06

### Fixed

- use ffprobe actual duration for freeze-frame detection
- freeze last frame when video is shorter than clip duration

## [0.33.0] - 2026-04-06

### Added

- add Grok as default video generator for pipeline script-to-video
- arrow key navigation for setup wizard select prompts
- rich context in setup wizard key collection
- redesign setup wizard with mix-and-match AI feature selection
- use-case-based setup wizard for API key onboarding
- auto-generate CHANGELOG from conventional commits via git-cliff
- expand --dry-run to all 84 mutating commands and enhance AGENTS.md
- add --stdin global flag for JSON input and fix path validation

### Changed

- de-emphasize agent mode, make CLI-first the default
- consolidate 7 rules into 4, remove 534 lines
- add output path validation to all commands with -o option
- standardize error handling for agentic CLI compliance
- derive landing page counts from source code at build time

### Documentation

- add AI agent integration section to DEMO.md
- update DEMO.md setup section to match arrow-key wizard
- rewrite DEMO.md as a story from install to wow moment
- rewrite DEMO.md to match use-case-based setup flow
- slim CLAUDE.md from 62 to 33 lines
- fix outdated references in .claude agents and README
- fix Audio provider count in MODELS.md (2 → 3)
- replace hardcoded counts with build-time extraction
- remove all hardcoded counts from README
- replace hardcoded test count with dynamic CI badge

### Fixed

- multi-track audio mixing in export engine
- remove all hardcoded Runway fallback in pipeline CLI wrapper
- add XAI_API_KEY and OPENROUTER_API_KEY to config lookup map
- revert symlink to copy for install.sh (CI prebuild needs real file)
- improve setup wizard accuracy and .env key detection
- rename "Smart editing" to "AI editing + motion" in setup wizard
- clarify AI feature labels in setup wizard
- polish onboarding flow
- update setup --claude-code and improve onboarding UX
- structured JSON errors and proper exit codes for all Commander.js errors

### Maintenance

- symlink apps/web/public/install.sh to scripts/install.sh
- add CHANGELOG sync check to pre-push hook

## [0.31.1] - 2026-04-05

### Fixed

- add SSOT count validation and sync tool/test counts

## [0.31.0] - 2026-04-05

### Added

- make CLI fully self-discoverable for AI agents without CLAUDE.md

### Fixed

- add dry-run validation before npm publish

## [0.30.0] - 2026-04-05

### Added

- improve schema introspection and subcommand help for AI agents

### Documentation

- add OpenRouter to landing page and ROADMAP

## [0.29.0] - 2026-04-05

### Added

- add automated npm publish workflow on tag push

## [0.28.1] - 2026-04-05

### Documentation

- add star/contributor badges and contributors section to README

### Fixed

- improve pre-push hooks and remove hardcoded version fallback

## [0.28.0] - 2026-03-31

### Added

- add dynamic OG image and bump version to 0.28.0
- add OpenRouter as 6th Agent LLM provider (#8)
- add /demo showcase page with self-made demo video

### Documentation

- add real-time subject tracking to ROADMAP

### Fixed

- show Demo nav link on mobile devices
- mark @vibeframe/cli as public for npm publishing

### Maintenance

- trigger Vercel redeploy
- improve GitHub templates and contributor experience

## [0.27.0] - 2026-03-28

### Added

- CLI UX improvements, structured errors, command aliases, and harness engineering

## [0.26.1] - 2026-03-16

### Fixed

- OpenAI image edit MIME type and Veo/Runway 1:1 aspect ratio fallback
- use atempo instead of hard-trimming audio in export pipeline

## [0.26.0] - 2026-03-13

### Added

- auto-detect image aspect ratio for image-to-video generation

### Documentation

- add contextual help text to CLI command groups

### Fixed

- use object format for Grok image-to-video API

## [0.25.0] - 2026-03-08

### Added

- add animated-caption pipeline + deprecate b-roll/narrate/viral

### Fixed

- derive landing page version from package.json at build time
- update landing page version badge to v0.24.0

## [0.24.0] - 2026-03-08

### Added

- update AI providers, skills docs, and agent tools
- add pre-push SSOT validation hook and /sync-check skill

### Changed

- consolidate docs — reduce SSOT duplication across files

## [0.23.4] - 2026-03-08

### Fixed

- correct image-to-video provider docs, Runway error messages, and Kling agent ImgBB upload

## [0.23.3] - 2026-03-08

### Maintenance

- require Node.js >=20 (drop EOL Node 18)

## [0.23.2] - 2026-03-08

### Fixed

- correct deprecated models, broken hashes, and stale display names across providers

## [0.23.1] - 2026-03-08

### Fixed

- align GrokProvider with xAI API spec (endpoints and response fields)

## [0.23.0] - 2026-03-07

### Added

- Grok Imagine as default video provider, Audio column in MODELS.md, fix landing page

## [0.22.1] - 2026-03-07

### Added

- apply input validation and response sanitization across CLI

## [0.22.0] - 2026-03-07

### Added

- add --json output, --dry-run, input validation, and AGENTS.md
- add 'latest' model alias for Gemini image generation
- add Gemini 3.1 Flash image model and Veo video API enhancements
- add vibe setup --claude-code and CLI reference for Claude Code integration
- show project .env keys in vibe setup --show
- support project-scoped .env for API keys

### Breaking

- restructure CLI into 5 semantic command groups

### Changed

- enforce strict TypeScript, clean up imports, and update configs

### Documentation

- add -m latest examples to CLI reference for Claude Code discovery
- restructure CLAUDE.md into modular rules, add OSS docs
- update README with demo links and accurate stats
- translate FUNC_TEST.md and CLAUDE_CODE_TEST.md to English, use vibe instead of pnpm vibe
- translate QUICK_TEST.md to English and use vibe instead of pnpm vibe
- restructure README and landing page to CLI → Claude Code → MCP → Agent order

### Fixed

- auto-upload images to ImgBB for Kling image-to-video
- add auth headers when downloading Veo videos from Google API
- add auto-fallback and better error messages for Gemini image generation
- improve vibe setup --claude-code UX for overwrites
- add build step before typecheck to resolve cross-package imports *(ci)*
- use H.264 codec (avc1) instead of AV1 for yt-dlp in FUNC_TEST
- add vibe setup --show to install script Quick Start
- auto-create output directories for image commands
- add setup --show hint after setup wizard completes
- suppress dotenv debug log and improve setup --show source display
- improve landing page mobile responsiveness
- commit pending package.json changes to match lockfile
- sync pnpm-lock.yaml with mcp-server package.json

### Maintenance

- add .mcp.json and demo/ to .gitignore to prevent secret leaks

## [0.20.0] - 2026-02-24

### Added

- expand MCP server from 12 to 28 tools with AI editing, analysis, and pipeline capabilities

## [0.19.4] - 2026-02-24

### Added

- add --storyboard-provider option to script-to-video
- OSS quality improvements, diverse motion styles, and test guides

### CI/CD

- enforce test failures and update Node matrix to 20/22

### Changed

- split ClaudeProvider, GeminiProvider, and ai-edit into modules
- split agent/tools/ai.ts into 3+1 modules (2,558 -> 21 lines)
- split ai-script-pipeline.ts into logic + CLI modules
- split ai.ts into 7 modules (3,549 -> 307 lines)
- extract analyze, highlights, review, script-pipeline, video modules from ai.ts
- extract edit commands + execute functions into ai-edit.ts (-1,790 lines)
- extract image commands into ai-image.ts (-1,050 lines)
- extract audio commands into ai-audio.ts (-891 lines)
- extract motion command into ai-motion.ts
- remove deprecated repl/ directory (-2,198 lines)

### Documentation

- add JSDoc module headers and interface documentation
- add package metadata, CHANGELOG, SECURITY, and enhance CONTRIBUTING
- add missing AI editing commands to GUIDE.md
- update version references to 0.19.3

### Fixed

- eliminate command injection across 95+ exec call sites
- add missing logo assets to web public directory

### Maintenance

- cleanup for OSS release

## [0.19.3] - 2026-02-20

### Documentation

- update version references to 0.19.2

### Fixed

- Gemini silence detection clamps timestamps before validation
- silence-cut uses trim+concat instead of broken aselect filter

## [0.19.2] - 2026-02-20

### Fixed

- use valid Remotion composition ID for video-wrapped components
- motion composite uses video-embedded rendering instead of broken alpha overlay
- add fps requirement to motion graphics system prompt

## [0.19.1] - 2026-02-20

### Documentation

- fix filming script — version, export syntax, .env note, mp4 output

### Fixed

- Remotion caption renders video+captions in single composition
- remotion CLI detection uses --help instead of --version

### Maintenance

- update landing page version badge to 0.19.1

## [0.19.0] - 2026-02-20

### Added

- add --use-gemini flag to silence-cut for context-aware detection

### Documentation

- update ROADMAP and README for Remotion caption fallback

## [0.18.0] - 2026-02-20

### Added

- caption via Remotion fallback when FFmpeg lacks libass/freetype
- upgrade demo script with Act 4 (Motion Graphics) and recording guide

### Documentation

- add filming script, English-only demo, and recording tools

### Fixed

- detect missing FFmpeg subtitle support in caption command
- caption subtitle filter quoting for FFmpeg 8.x, update demo to Tim Urban TED
- silence-cut re-encode for clean cuts, update demo sample to TED Talk

### Maintenance

- update landing page version badge to v0.17.1

## [0.17.1] - 2026-02-20

### Documentation

- sync feature counts, add missing commands, deprecate URL-only commands

### Maintenance

- update landing page version badge to v0.17.0

## [0.17.0] - 2026-02-19

### Added

- add Remotion motion graphics render & composite pipeline
- add wow demo script for screen recording

## [0.16.0] - 2026-02-19

### Added

- add noise-reduce, fade, thumbnail best-frame, and translate-srt commands

### Testing

- add unit tests for jump-cut detectFillerRanges and CLI validation

## [0.15.0] - 2026-02-19

### Added

- add jump-cut command to remove filler words from video

### Documentation

- add analyze command to CLI guide
- add analyze command to roadmap

### Maintenance

- remove progress.md, use ROADMAP.md as single progress tracker
- update landing page version badge to v0.14.0

## [0.14.0] - 2026-02-19

### Added

- add unified `vibe ai analyze` command for image/video/YouTube analysis
- comprehensive e2e-tester covering all 52 AI commands
- add pipeline-tester agent with Gemini quality gate
- add text overlay auto-composition and Gemini video review feedback loop
- add version-checker subagent for release sync validation
- publish MCP server to npm and restructure docs
- add Google Analytics 4 (G-FMDTLFTKXM)
- add sitemap.xml and robots.txt for Google Search Console

### Documentation

- sync README CLI reference with actual commands and fix counts
- sync README Kling version to v2.5/v2.6
- move cloud roadmap to internal-only file
- update landing page with latest project state

### Fixed

- auto-shorts output path missing .mp4 extension
- add drawtext filter check in text-overlay and clean up README
- prefer ~/.local/bin over /usr/local/bin in install script
- update landing page version badge to v0.13.6
- sync landing page info with README/MODELS.md
- sync pnpm-lock.yaml with mcp-server package.json
- update MODELS.md video default to Kling
- change default video provider to Kling (faster, cheaper)
- correct README inaccuracies found via E2E testing

### Maintenance

- clean up generated files and update .gitignore

## [0.13.5] - 2026-02-19

### Documentation

- update roadmap.md with E2E-verified status and missing commands
- update progress.md with full E2E test results and 7 bug fixes

### Fixed

- resolve 7 bugs found during full E2E testing (85 tests)

### Maintenance

- add tiktok/ to gitignore

## [0.13.4] - 2026-02-06

### Fixed

- enforce JSON-only response and add error logging *(storyboard)*

## [0.13.3] - 2026-02-06

### Documentation

- sync landing page version to 0.13.2 and add sync rule to CLAUDE.md

## [0.13.2] - 2026-02-06

### Documentation

- add demo GIF for README

### Fixed

- improve narration-video sync with 5 targeted fixes *(script-to-video)*
- sync video duration with narration *(script-to-video)*

## [0.13.0] - 2026-02-05

### Added

- improve file reading and add storyboard creativity option *(agent)*
- add character consistency with reference images *(regenerate-scene)*
- add ai_regenerate_scene tool *(agent)*
- improve regenerate-scene command *(ai)*
- add --sequential option to script-to-video *(ai)*
- add ImgBB API key to config *(setup)*
- add --show option for config diagnostics *(setup)*
- add auto-narrate for videos without voiceover *(ai)*
- add fill-gaps command for AI video generation *(ai)*
- improve character consistency in script-to-video *(cli)*
- add ImgBB upload for Kling image-to-video *(cli)*
- enable Kling image-to-video and add scene continuity *(cli)*

### Documentation

- add README.md sync rule and fix tool count
- improve system prompt with filesystem guidance *(agent)*
- add viral optimizer fix to progress log
- improve version management instructions to prevent sync issues

### Fixed

- use ~/.local/bin to avoid sudo requirement *(install)*
- fix sudo password prompt when running via curl pipe *(install)*
- change default providers to kling and gemini *(ai)*
- use relative path for auto-generated narration source *(viral)*
- include audio clips in platform variants *(viral)*
- prioritize audio sources over video for transcription *(viral)*
- fill timeline gaps with black frames *(export)*
- include narration audio in project output *(b-roll)*
- handle videos without audio streams *(export)*
- accept both 'project' and 'path' parameter names *(agent)*
- include video audio in export when no separate audio clips *(cli)*

## [0.8.5] - 2026-02-05

### Changed

- rename DalleProvider to OpenAIImageProvider *(ai-providers)*

## [0.8.4] - 2026-02-05

### Fixed

- handle GPT Image 1.5 base64 response in script-to-video *(cli)*

## [0.8.3] - 2026-02-05

### Changed

- rename dalle → openai as default image provider *(cli)*

### Fixed

- parse OpenAI error JSON for detailed error messages *(ai-providers)*
- show image generation error details in script-to-video *(cli)*

## [0.8.1] - 2026-02-05

### Added

- add SSOT docs, gemini-edit tool, and openai provider naming *(cli)*

### Changed

- rename cli-guide.md to guide.md *(docs)*

### Documentation

- add demo GIF to README
- update landing page stats to v0.8 *(web)*
- clarify vibe vs vibe agent usage *(roadmap)*
- update CLI status to reflect Agent mode as default *(roadmap)*
- add test addition entry for v0.8.0 *(progress)*
- update test counts to 281
- update with v0.8.0 changes *(readme)*
- update v0.8.0 changelog with all today's changes *(progress)*
- enforce models.md as SSOT with clear rules and code comments

### Fixed

- update OpenAI DALL-E image sizes for API changes *(ai-providers)*
- update ASCII banner to VIBEFRAME and fix ai_video tool *(cli)*
- sync version and counts across all docs

### Maintenance

- update code comments from REPL to Agent *(web)*

### Testing

- add smoke tests for core, ai-providers, and mcp-server packages

## [0.7.0] - 2026-02-05

### Added

- add Veo provider and fix Kling base64 support *(video)*
- add xAI Grok as LLM provider *(agent)*
- add xAI Grok Imagine and Google Veo 3, remove gen3a_turbo *(video)*
- upgrade to Runway Gen-4.5 and add Google Veo 3.1 *(video)*
- upgrade to GPT Image 1.5 and update Gemini models *(image)*
- upgrade to v2.5 turbo with text2video support *(kling)*

### Changed

- limit to v2.5 and v2.6 models only *(kling)*

### Documentation

- add v0.6.2 changes - xAI Grok, DALL-E fix, Runway update *(progress)*
- update Agent LLM model names to actual versions
- update supported models and capabilities documentation
- add XAI_API_KEY to .env.example
- update AI provider models in CLAUDE.md and cli-guide.md

### Fixed

- update model name to gen4_turbo *(runway)*
- support GPT Image 1.5 API changes *(dalle)*
- update Runway model name Gen-3 → Gen-4.5 *(test)*
- load .env file for API keys *(agent)*

## [0.4.2] - 2026-02-04

### Added

- update landing page for v0.4 *(web)*

### Documentation

- add v0.4.1 changes *(progress)*

## [0.4.1] - 2026-02-04

### Documentation

- add VibeFrame Cloud business direction
- update v0.4.0 and translate to English *(cli-guide)*
- add v0.4.0 changes *(progress)*

## [0.4.0] - 2026-02-04

### Added

- improve media pipeline and add 7 new tools *(agent)*
- add export reminder in system prompt *(agent)*
- add clarification prompts for vague requests *(agent)*
- improve welcome banner with ASCII art and status *(agent)*
- implement Claude Code-like agentic mode as default entry point *(agent)*
- add 4 AI pipeline tools and integration tests *(agent)*
- add natural language support for regenerate-scene command *(repl)*
- add retry logic and regenerate-scene command for script-to-video *(cli)*
- improve scene continuity and narration alignment for script-to-video *(ai)*
- implement per-scene TTS for script-to-video *(cli)*

### Changed

- convert Korean text to English in system prompt *(agent)*

### Documentation

- add v0.3.0 changes *(progress)*
- update for Agent mode and improve workflow examples *(cli-guide)*
- add regenerate-scene command to CLI guide
- add progress entry for narration field fix
- add progress entries for export fixes
- clarify script-to-video output in cli-guide.md
- add progress entry for Runway ratio fix
- reorganize cli-guide.md to reduce duplication
- add progress entry for TTS/SFX filename fix
- add progress entries for detect docs and trim fix
- add detect command documentation to cli-guide
- fix trim command option in cli-guide
- add progress entry for version and track fixes
- add progress entry for cli-guide fixes
- fix cli-guide inconsistencies and add documentation guidelines
- add natural language export examples to roadmap
- add progress entry for export natural language routing fix

### Fixed

- disable ora discardStdin to preserve readline input *(agent)*
- add rl.resume() before prompt after async operations *(agent)*
- add keepalive timer and stdin.ref() to prevent premature exit *(agent)*
- keep event loop alive until readline closes *(agent)*
- use null instead of undefined for projectPath in e2e tests *(agent)*
- use 10s video when narration exceeds 5s in script-to-video *(cli)*
- add narration field to storyboard for proper voiceover *(ai)*
- export mixed resolution videos with scale filter *(cli)*
- support directory paths in project info/set/export commands *(cli)*
- export FFmpeg error with mixed media + script-to-video output path *(cli)*
- create output directory for script-to-video if it doesn't exist *(cli)*
- map aspect ratio to API format *(runway)*
- route "ai voices" to list voices and enable video generation *(repl)*
- generate unique filenames for TTS and SFX *(repl)*
- read version from package.json and fix image track matching *(cli)*
- handle image files correctly in video export *(export)*
- route "export the video" natural language to export handler *(repl)*
- improve natural language routing to prevent greedy builtin matching *(repl)*

### Maintenance

- update music.mp3

## [0.2.1] - 2026-02-02

### Added

- add natural language "add X to project" support *(repl)*

## [0.2.0] - 2026-02-02

### Added

- LLM-unified natural language command routing *(repl)*

## [0.1.1] - 2026-02-02

### Added

- add AI generation command support *(repl)*
- change default image provider from DALL-E to Gemini *(cli)*
- add Docker test environment for workflow testing *(docker)*
- add multi-provider support to script-to-video and Gemini Video to highlights/auto-shorts *(cli)*
- add 4 missing scripts for complete CLI coverage *(skills)*
- add 15 helper scripts for complete CLI coverage *(skills)*
- add video understanding capabilities *(gemini)*
- add Nano Banana Pro support and image editing *(gemini)*
- add multi-provider demo script and fix Kling mode *(cli)*
- add Runway image generation and CLI support *(skills)*
- add Claude Code skills and multi-provider CLI support
- improve user experience with better onboarding and docs *(cli)*
- add Ollama provider for local LLM support *(ai-providers)*
- use configured LLM provider for natural language commands *(cli)*
- add install.sh to public for CLI installation *(web)*
- enhance landing page with interactive REPL demo *(web)*
- add interactive REPL mode and install script *(cli)*
- add smart editing commands *(ai)*
- add voice and audio processing commands *(ai)*
- add video understanding and generation commands *(ai)*
- add landing page for open source launch *(web)*
- add Viral Optimizer command for Phase 4 *(ai)*
- add B-Roll Matcher command for Phase 4 *(ai)*
- add Auto Highlights command for Phase 4 *(ai)*
- add Script-to-Video command for Phase 4 *(ai)*
- add DALL-E, Runway, Kling providers and MCP server
- add Phase 2 AI provider extensions *(ai)*
- add Claude integration with Remotion motion graphics *(ai)*
- add OpenAI GPT, ElevenLabs TTS, and scene detection *(ai)*
- add batch operations command *(cli)*
- add timeline operations (split, duplicate, delete, move) *(cli)*
- add export command with FFmpeg.wasm *(cli)*
- add media info command *(cli)*
- add CLI package for headless video editing

### Changed

- remove Korean text from source code
- update terminal ASCII art to full VIBE FRAME logo *(web)*

### Documentation

- add "When Do You Need a Project?" section *(cli-guide)*
- add supported REPL patterns section *(cli-guide)*
- show realistic REPL output format *(cli-guide)*
- add Core Concepts section explaining projects *(cli-guide)*
- fix REPL example to generate media first *(cli-guide)*
- add setup vs setup --full comparison *(cli-guide)*
- convert Korean text to English in documentation
- add comprehensive CLI Mode + REPL Mode examples *(cli-guide)*
- enhance CLI guide with step-by-step tutorial and workflow examples
- update progress.md with Gemini and Stability changes
- add CLAUDE.md with Skills → CLI → REPL architecture
- add advanced multi-provider workflow to CLI guide
- add export command fix to progress.md
- update roadmap.md with llama3.2 as default Ollama model
- update progress.md with llama3.2 as default Ollama model
- mark Ollama provider complete in roadmap
- add Ollama provider feature to progress log
- add LLM provider feature to progress log
- rename mcp-guide.md to mcp.md
- update test count to 157
- enhance MCP integration guide and documentation
- revamp README for open source launch
- sync README with docs/roadmap.md
- sync README with docs/roadmap.md
- address roadmap feedback on technical constraints
- expand roadmap with AI-native vision
- update roadmap with CLI progress
- translate Korean text to English in README
- reorganize documentation structure

### Fixed

- prevent exit after AI generation commands *(repl)*
- use AI providers directly instead of subprocess *(repl)*
- add default voice (Rachel) to TTS command *(cli)*
- update model versions to latest *(replicate)*
- correct API endpoint format for SD3.5 models *(stability)*
- rewrite Runway with SDK, complete video gen tests *(skills)*
- add text_to_video endpoint for Runway *(skills)*
- update Stability and Replicate API integrations *(skills)*
- fix JSON parsing in Claude API scripts *(skills)*
- use system FFmpeg instead of FFmpeg.wasm for export *(cli)*
- change Ollama default model to llama3.2 *(ai-providers)*
- resolve ESLint errors across all packages
- add OpenAI to optional providers in setup --full *(cli)*
- ensure setup exits cleanly and fix ASCII logo *(cli)*
- resolve REPL hang and API key masking issues *(cli)*
- redirect stdin from /dev/tty for vibe setup *(install)*
- actually open /dev/tty to verify accessibility *(tty)*
- improve TTY input handling and simplify setup UX *(cli)*
- use /dev/tty for input when stdin is piped *(setup)*
- use NodeNext module resolution for production CLI *(esm)*
- remove .js extension from ESM imports *(ai-providers)*
- use explicit ESM imports for interface directory *(ai-providers)*
- fix curl pipe execution and update branding *(install)*
- correct LICENSE copyright year to 2026
- resolve ESLint errors in web package

### Maintenance

- add generated output directories to gitignore
- sync install.sh to web public directory
- rebrand vibe-edit to vibeframe
- replace editor links with CLI/MCP docs *(web)*
- add REPLICATE_API_TOKEN to .env.example
- add vitest coverage support to CLI

### Testing

- add integration tests for CLI commands
- add unit tests for CLI Project engine

### Debug

- add REPL startup logging


