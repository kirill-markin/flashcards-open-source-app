# MCP card images: educational prompt templates

Status: the `card_images` MCP tool is implemented for self-hosted deployments
only; hosted (AWS) MCP does not list it, and REST has no image routes. Its wiring
and configuration are in [Tool and configuration](#tool-and-configuration).

This page owns the product guidance an assistant follows when it writes an
image prompt and alt text for a card. Rendering, the `fcasset:` reference
forms, and galleries are owned by
[review Markdown rendering](review-markdown-rendering.md#managed-media); upload
formats and byte limits are owned by
[`mediaAssets/validators.ts`](../apps/backend/src/mediaAssets/validators.ts).
Manual validation lives in the
[managed media cross-client smoke](managed-media-cross-client-smoke.md#mcp-card-images).

## Rules for every mode

- An image must improve understanding or recall of this card. If it would only
  decorate, do not add one.
- Put images on the back by default. A front image may show only the question's
  context; it must never show, label, or hint the answer
  ([side contract](../AGENTS.md#engineering-principles)).
- Ground the image in the card text. Read the card first and name the card and
  side before generating.
- Alt text states what the image teaches, not how it looks: lead with the
  concept, then the key visual elements in reading order, in the card's
  language. One or two sentences; no "image of". A front-side alt text follows
  the same no-answer rule as the front image.
- Prefer one clear subject, high contrast, and no small text. Generated images
  are unreliable at spelling, numbers, formulas, and exact geometry, so never
  ask a generator for labels a learner must read correctly.
- Precise diagrams (labels, formulas, axes, arrows that carry meaning) are drawn
  by a deterministic renderer outside the generator, exported as a raster image
  in an accepted upload format, and uploaded as a managed image. Do not upload
  SVG, HTML, or anything with scripts; do not hotlink third-party images.
- Keep diagram and illustration topics educational and benign: how a system
  works, not how to break, attack, or bypass one. Do not illustrate weapons,
  exploit steps, attack paths, intrusion techniques, or dangerous procedures,
  and do not put credentials, real personal data, or real hostnames in any
  image or alt text.
- People in scenes are generic and invented. No real, identifiable people,
  logos, or copyrighted characters.
- Images complement text; they never replace the answer in `backText`.

## Prompt skeleton

Every mode fills the same skeleton. Keep prompts short and concrete.

```text
Purpose: <what the learner should recall after seeing this>
Card: <one-line summary of the front question and back answer>
Mode: <one of the six modes below>
Scene: <concrete subject, action, setting>
Must show: <2–4 elements that carry the meaning>
Must not show: <answer leakage for front images, any text, real people/brands>
Style: <flat illustration | clean photo-real | simple line art>, plain background, high contrast
Aspect: <square for single scenes | wide for sequences and comparisons>
```

```text
Alt: <concept>: <key elements in reading order>.
```

## The six modes

### 1. Conceptual illustration

Turns an abstract idea into one concrete metaphor.

```text
Purpose: recall that each retrieval strengthens the memory path.
Card: Q "What does retrieval practice strengthen?" / A "The retrieval route to a memory, not just the memory itself."
Mode: conceptual illustration
Scene: a person walks into a vast library inside a stylized brain and pulls a glowing book from a shelf; the path behind them glows brighter than other paths.
Must show: brain-shaped library, glowing book, one brightened path.
Must not show: any text or labels.
Style: flat illustration, plain background, high contrast
Aspect: square
```

Alt: Retrieval practice: a person pulls a glowing book from a library inside a
brain, and the path they used glows brighter than the others.

Use when the concept has a single core relationship. If you need more than one
metaphor, the card probably needs splitting, not a busier image.

### 2. Real-life example

Shows the principle happening in an ordinary, recognizable situation.

```text
Purpose: recall that reflective practice means reconstructing what happened and rehearsing the better response.
Card: Q "What turns an incident into learning in reflective practice?" / A "Reconstructing it, finding the cause, and rehearsing the corrected response."
Mode: real-life example
Scene: after a service outage, an engineer at a whiteboard rebuilds the timeline from printed graphs, circles one point, then walks a teammate through the corrected recovery checklist.
Must show: timeline, circled cause, rehearsal with a teammate.
Must not show: readable text, real company logos, real system names, any attack or misuse.
Style: clean photo-real, neutral office, soft light
Aspect: wide
```

Alt: Reflective practice: an engineer rebuilds an outage timeline, marks the
cause, and rehearses the corrected recovery with a teammate.

Pick an example from the learner's likely life (work, study, home, sport)
before an exotic one; the closer to their experience, the better it cues
recall.

### 3. Chain linking (storyboard)

For lists, sequences, and frameworks. Each scene is a vivid, slightly absurd,
moving image, and each one physically hands off to the next.

Principles: start with a strong anchor; make each link bizarre, active, and
sensory; exaggerate size and motion; let one object carry from one scene into
the next; keep the order identical to the card's answer.

```text
Purpose: recall the three memory stages in order: encoding, consolidation, retrieval.
Card: Q "What are the three stages of memory, in order?" / A "Encoding, consolidation, retrieval."
Mode: chain linking, 3-panel storyboard, left to right
Panel 1 (anchor): a giant camera flashes and captures a glowing picture.
Panel 2: the glowing picture drops into a roaring bookbinding press and comes out as a heavy, durable book.
Panel 3: a huge magnet yanks that same book off a library shelf toward the viewer.
Links: the glowing picture travels from panel 1 into 2; the book travels from 2 into 3.
Must not show: words, numbers, or panel labels.
Style: bold flat illustration, saturated colors, plain background
Aspect: wide
```

Alt: Memory stages in order: a giant camera captures a glowing picture, a press
binds it into a durable book, and a magnet pulls the book off a shelf.

Delivery options, in order of preference:

1. One wide storyboard image when the chain has 3–4 links.
2. Several images on the same side, one per link, placed as a gallery so they
   read left to right (see [image galleries](review-markdown-rendering.md#image-galleries)).
   Give each image its own alt text naming its position, e.g. "Link 2 of 5:".
3. For long frameworks, split the list across cards and keep one shared anchor
   object so the chain continues between cards.

### 4. Comparison diagram

Separates two or three concepts learners confuse. Same layout, same scale, one
visible difference per pair.

```text
Purpose: recall that spaced practice beats massed practice for long-term retention.
Card: Q "Why does spaced practice outlast massed practice?" / A "Gaps force effortful retrieval, which strengthens long-term memory."
Mode: comparison, two side-by-side panels with identical framing
Left: one student crams a stack of books in a single late night; the stack crumbles a week later.
Right: the same student reviews one book on several separate days on a calendar; the stack stands solid a week later.
Must show: identical student and books on both sides, only timing differs.
Must not show: text, numbers, or a verdict label.
Style: flat illustration, muted left, brighter right
Aspect: wide
```

Alt: Massed versus spaced practice: cramming in one night leaves a crumbling
stack; reviewing on separate days leaves a solid one.

Other pairs that suit this mode: fixed versus growth mindset, retrieval versus
recognition, analytical versus creative versus practical intelligence (three
panels). If the comparison needs labeled axes or values, use mode 6 instead.

### 5. Memory anchor

Ties one hard term to a distinctive object, character, or place the learner
will not forget. Sound-alike or shape-alike hooks work well.

```text
Purpose: recall that "myelin" speeds signals along a nerve.
Card: Q "What does myelin do for a neuron?" / A "It insulates the axon so signals travel faster."
Mode: memory anchor
Scene: a nerve drawn as a long racetrack wrapped in thick, glossy insulating sleeves; a tiny race car zips along, jumping from gap to gap between sleeves.
Must show: sleeves, gaps, fast car.
Must not show: text or anatomical labels.
Style: playful flat illustration, plain background
Aspect: wide
```

Alt: Myelin as racetrack insulation: sleeves wrap a nerve track and a race car
leaps between the gaps, moving fast.

Keep one anchor per term across a deck: reuse the same object in later cards
about the same term so the association compounds.

### 6. Technical diagram

For architecture, engineering, mathematics, physics, biology, scientific
processes, systems thinking, decision frameworks, and flowcharts.

Precision first: if a learner must read a label, a formula, a value, or an
arrow's direction correctly, do not use the image generator. Instead:

1. Describe the diagram as data: nodes, edges, labels, formulas, axes.
2. Render it with a deterministic tool the author controls (a diagram or
   plotting library, a LaTeX renderer) to a raster image in an accepted upload
   format, at a size that stays readable on a phone.
3. Check every label, number, and arrow against the card text before upload.
4. Upload it as a managed image and write alt text that states the relationships,
   so the image is not the only carrier of the facts.

Where the card itself can hold the structure, prefer card Markdown: math and
code render natively ([Markdown subset](review-markdown-rendering.md#markdown-subset)).

A generated image is acceptable for a technical card only as an unlabeled
mood or metaphor (mode 1) next to an accurate rendered diagram.

```text
Diagram spec (rendered, not generated):
Purpose: recall the request path through a typical web application.
Nodes: Browser, CDN, API server, Database
Edges: Browser -> CDN -> API server -> Database; responses return the same way
Labels: node names only, large sans-serif
Layout: left to right, one row, white background
Output: raster image, wide
```

Alt: Request path: the browser calls the CDN, which forwards to the API server,
which reads the database; responses return along the same path.

Keep technical topics to how a system works for its legitimate users. Do not
diagram attack paths, exploitation, bypasses, or weapon or hazardous-process
details.

## Batches (book-scale decks)

For a deck of hundreds of cards, pick one mode per card from its content rather
than one style for the whole deck, skip cards where an image would not teach
anything, and reuse anchors across related cards. Batch parameters, cost and job
status are in the tool's `action=guide`.

## Reviewer checklist for a generated or uploaded image

- Front image or alt text reveals nothing of the answer.
- The image carries the card's meaning and matches the chosen mode.
- No readable text in generated images; every label in rendered diagrams is
  correct.
- Alt text states the concept and key elements, in the card's language.
- No real people, brands, personal data, or harmful technical content.
- Existing card text, other images, tags, and review state are unchanged.

## Tool and configuration

One MCP tool, `card_images`, takes an `action`. Fields per action, the guide
text and the input rules live in
[`cardImageTools.ts`](../apps/backend/src/aiTools/toolRegistry/cardImageTools.ts);
the binding to the asset and job services, the actor and the replica live in
[`mcp/cardImages.ts`](../apps/backend/src/mcp/cardImages.ts).

| Setting | Effect |
| --- | --- |
| `NIBOMO_DEPLOYMENT=standalone` and `NIBOMO_MCP_CARD_IMAGES_ENABLED=true` | Lists `card_images` with `guide`, `list`, `attach`, `remove`, `status`, `cancel`. Hosted deployments never list it. |
| All `MEDIA_ASSETS_*` RustFS settings present | Also lists `upload` and its `imageBase64` field. With none, `upload` is not listed and the guide points at the on-demand path: add the image to a card in the app, `list` it for its `mediaAssetId`, `attach` it. A partial set or a non-`rustfs` profile refuses startup. |
| `NIBOMO_CARD_IMAGE_GENERATION_FUNDING=operator` | Also lists `generate` and `retry`. The same setting starts the job worker loop ([`cardImageJobs/standalone.ts`](../apps/backend/src/aiTools/cardImageJobs/standalone.ts)); any other value lists neither, so nothing is admitted without a worker to run it. |

Self-hosted, the operator sets only `NIBOMO_MCP_CARD_IMAGES_ENABLED` in `.env`.
[`compose.yml`](../infra/selfhost/compose.yml) passes it to `backend`, which
serves MCP on `mcp.<base>` in the same process as the API and already holds the
bucket-scoped RustFS application user and the internal `storage` network, and
to `worker`; the flag adds no Compose file, network or credential. Compose sets
`NIBOMO_DEPLOYMENT` and derives the funding from the operator key: `operator`
when `OPENAI_API_KEY` is set, `user-key` with `NIBOMO_AI_PROVIDER=user-key`
([`compose.ai-user-key.yml`](../infra/selfhost/compose.ai-user-key.yml)), none
otherwise; the `.env` cannot set it. `compose.sh` and `setup.sh --check` refuse
a malformed flag, and `backend` and `worker` refuse to start on one or on the
flag without `NIBOMO_DEPLOYMENT=standalone`, instead of failing each request.

Launch: set the flag, run `compose.sh "$PWD" up -d` (backend and worker are
recreated with it), then check the logs. The `backend` start record carries
`cardImages` (`disabled`, `generating`, or `refused:<code>`) and
`cardImageUpload` (`disabled`, `no_storage` or `rustfs`). Enabled, `backend`
first runs a read-only probe for the
[`0268`](../db/migrations/0268_card_image_jobs.sql) tables and functions it
uses and refuses to start without them. The worker's `chat_worker_config` record carries
`cardImageJobs` and the loop's settings. With generation on, the worker also
refuses to start without the
[`0268`](../db/migrations/0268_card_image_jobs.sql) job schema, and its
`/health/ready` fails while the loop's last batch failed. The backend's
in-process generated-media promotion attaches each finished image.

- Upload: `upload` takes the image inline as base64 (or a `data:` URL),
  at most `MAX_MCP_CARD_IMAGE_UPLOAD_BYTES` decoded bytes
  ([`requestLimits.ts`](../apps/backend/src/mcp/requestLimits.ts)), so the MCP
  body limit is unchanged. The existing image ingestion decodes it, accepts only
  still JPEG, PNG or WebP, and stores a normalized JPEG. The server never
  fetches a URL, and MCP does not offer the presigned upload, which stores
  bytes without decoding them.
- Writes (`upload`, `attach`, `remove`) carry the connection's own sync replica,
  the same one its SQL writes and reviews carry.
- Generation is paid by the operator only. A personal OpenAI key cannot fund a
  queued job, so the tool offers no funding choice. Cost is `null` unless the
  server has an image price; then `maxUsd` is refused and `maxImages` is the cap.
- Manual checks are in the
  [managed media cross-client smoke](managed-media-cross-client-smoke.md#mcp-card-images).

### Generation quotas

Images paid with the operator's key, from chat or queued jobs, are bounded per
sync replica per UTC day and per workspace per UTC month. Self-hosted only, the
`.env` keys `NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT` and
`NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT` change them: empty keeps the
built-in ceilings, an integer 1-100000 replaces one, and `unlimited` lifts that
local window only. Rules and defaults:
[`generationQuotaPolicy.ts`](../apps/backend/src/chat/cardImages/generationQuotaPolicy.ts).

- `setup.sh --check` refuses any other value; `backend` and `worker` refuse to
  start on one, or on an override without `NIBOMO_DEPLOYMENT=standalone`.
  Hosted deployments always run the built-in ceilings.
- Compose passes the same values to `backend` (admission) and `worker` (the check
  before every provider call); both log them as `cardImageQuota`. Apply a change
  with `compose.sh "$PWD" up -d`.
- A `generate` plan with both windows lifted reports `budget.kind: "unlimited"`
  and `upstreamLimit: "unknown"`: the provider or proxy may still refuse, and
  cost stays `null` without an image price. The 1000-card job maximum, the
  caller's `maxImages`/`maxUsd` caps and the personal-key ceiling are unchanged.
- Concurrent admissions can still overshoot a limited window (no atomic
  reservation), and each item that reaches an exhausted window fails as
  `GENERATION_LIMIT_REACHED` instead of pausing until the reset.

Current self-hosted limits:

- The worker loop runs on its built-in defaults (lease, batch size,
  parallelism, poll interval: `readStandaloneCardImageJobWorkerConfig`).
  Compose does not pass the `CARD_IMAGE_WORKER_*` overrides through.
- Items still running when the worker stops keep their lease until it
  expires; the next worker replays them under the same identity.
