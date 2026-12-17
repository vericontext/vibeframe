---
provider: imagineart
checked: 2026-12-17
env: [IMAGINE_API_KEY]
models_endpoint: none
models_in_use:
  - imagineart-2.0              # default image model, text-to-image
  - imagineart-frame-1.0        # avatar video from a photo and a voice clip
models_recommended: []
---

# ImagineArt

VibeFrame uses ImagineArt for text-to-image (`imagineart-2.0`) and Frame avatar video (`imagineart-frame-1.0`) when `IMAGINE_API_KEY` is set.
Facts below come from the public model catalog and docs, checked 2026-12-17; no paid call has been made from this codebase yet, so treat response shapes as docs-verified, not live-verified.

## Models

| ID | Kind | Status | Price | Notes |
|---|---|---|---|---|
| `imagineart-2.0` | image | GA | $0.045 / image | Text-to-image only, 10 aspect ratios (catalog) |
| `imagineart-frame-1.0` | video | GA | $0.035 / second of audio | Talking avatar; needs a photo URL and a voice clip URL, 480p or 720p (catalog) |
| `imagineart-2.0-edit` | image | GA | catalog | Editing is a separate model; we do not call it yet (catalog) |
| `imagineart-1.5-pro` | image | GA | catalog | Older text-to-image model with a `style` input; we do not call it yet (catalog) |

## API shape

- Base URL `https://api.imagine.art/v1`; auth is a Bearer API key (docs).
- Async everywhere: `POST /image/generate` or `POST /video/generate` with `{ model, input }` returns 202 and a generation `id` (docs).
- Poll `GET /generations/{id}/status` until `completed` or `failed`; results carry signed `images` / `videos` URLs (docs).
- `GET /models` and `GET /cost` are public, no key needed, and publish each model's input schema and price (probe, 2026-12-17).
- Only fields in a model's published schema should be sent; unsupported fields are rejected rather than ignored (docs).

## Gotchas

- Frame inputs are public https URLs the service fetches itself; local files and data URIs do not work, so we refuse before submitting when either URL is missing.
- Signed result URLs expire; download immediately after completion instead of storing the URL.
- Editing is not a flag on `imagineart-2.0`; it is `imagineart-2.0-edit`, so image edits are refused locally rather than silently rerouted.
- Frame billing is per second of audio, not per second of output video, which is what the catalog price basis says.
- A rate-limited submit must not be blindly retried by resubmitting: that can start and charge a second generation. Polling errors are safe to retry; submits are not.

## In our code

- `packages/ai-providers/src/imagineart/ImagineArtProvider.ts` - submit, poll, download for image and Frame video; local refusals for edits, unknown aspect ratios, and missing Frame URLs.
- `packages/ai-providers/src/imagineart/index.ts` - `defineProvider` registration.
- `packages/ai-providers/src/imagineart/ImagineArtProvider.test.ts` - fake provider network tests, no paid calls.
- `packages/ai-providers/src/api-keys.ts` - `IMAGINE_API_KEY` registry entry.
- `packages/ai-providers/src/catalog/catalog.ts` - catalog entries and list prices.

## Recommended changes

- None yet. If editing lands later, wire `imagineart-2.0-edit` as its own model instead of overloading the text-to-image path.

## Sources

- https://platform.imagine.art/docs (2026-12-17)
- `GET https://api.imagine.art/v1/models` and `GET https://api.imagine.art/v1/cost` (probe, 2026-12-17, no key)
