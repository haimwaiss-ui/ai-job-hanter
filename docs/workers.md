# BullMQ worker operations

## Runtime entry point

Run `npm run worker` on a dedicated long-lived Node.js worker host (for example, a container service). A Vercel Next.js deployment does not keep a BullMQ process alive; do not treat a successful web build as worker availability.

The repository has typed BullMQ queues in `src/lib/queues/queues.ts`, strict Zod payload contracts in `src/lib/queues/contracts.ts`, tenant-scoped idempotency in `src/lib/workers/idempotency.ts`, API ingress in `src/lib/queues/enqueue.ts`, and the worker runtime in `src/lib/workers/runtime.ts`.

`npm run worker` starts `src/workers/main.ts`. Unless an operator explicitly sets `WORKER_HANDLER_MODULE`, the runtime loads the built-in `src/workers/handlers.ts` module.

## Health probes

The worker exposes two minimal HTTP probes from `src/workers/health-server.ts`:

- `GET /live` returns 200 while the Node.js process and health server are responsive.
- `GET /ready` returns 200 only after all three BullMQ workers have connected to Redis and are running; it returns 503 during startup, when a worker is paused/stopped, or after graceful shutdown begins.

The response contains only a generic status and never includes tenant IDs, queue payloads, environment values, provider errors, or credentials. The default port is `8080`; `WORKER_HEALTH_PORT` and `WORKER_HEALTH_HOST` can override it. Bind the health listener to the container's private network and do not publish it as a public application endpoint.

The process waits for all BullMQ workers to become ready before opening the health listener. On SIGTERM/SIGINT it marks readiness false first, drains the worker runtime, and then closes the health listener.

## Worker handlers

- **Scraper:** uses the shared Tavily adapter in `src/lib/jobs/tavily.ts`, also used by the authenticated job-scan API. It searches only the selected public source group, validates provider output with Zod, normalizes public HTTP(S) result URLs, deduplicates by tenant-owned `source_url`, and inserts jobs through the user's JWT/RLS context. Supported public Greenhouse, Lever and Ashby boards are enriched through fixed vendor API hosts; each ATS response is streamed with a 2 MiB decompressed-byte limit, and no arbitrary search-result URL is fetched.
- **AI processing:** loads the specified job, resume, and profile with `user_id` filters; sends bounded text to the OpenAI Chat Completions API; treats resume/job text as untrusted data; validates structured output with Zod; and stores match analysis on the user's application. `tailor_resume` currently stores truthful tailored bullet suggestions and a cover letter; it does **not** generate a PDF yet.
- **Submission:** requires an approved application. If no trusted `SUBMISSION_ADAPTER_MODULE` is configured, the handler deliberately switches to Manual Assist and does not attempt browser automation. A configured adapter must export `submitApplication({ supabase, userId, applicationId, idempotencyKey, signal })` and return `{ submitted: true, externalApplicationId? }` only after the external site confirms success. The stable idempotency key must be honored by the adapter. CAPTCHA, anti-bot blocks, expired login states, and ambiguous network outcomes stop automation and are converted to Manual Assist; no bypass or solver is allowed.
- **Ambiguous submission timeout:** a BullMQ timeout never schedules another automated submission attempt. The worker checks the tenant-owned application state: if the database already confirms `submitted`, it reconciles the worker operation as completed; otherwise it persists Manual Assist with an explicit instruction to verify the employer-side status before submitting again. A late adapter response is rejected after its AbortSignal fires and cannot overwrite the Manual Assist state. If the fallback cannot be persisted, the job is made unrecoverable and written to the dead-letter queue rather than retried. Adapters must honor the supplied AbortSignal; they must not launch detached background work.

## Required environment

### Dedicated worker host only

- `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`)
- `SUPABASE_ANON_KEY` (or `NEXT_PUBLIC_SUPABASE_ANON_KEY`)
- `REDIS_URL`
- `AWS_REGION`
- `TOKEN_VAULT_SECRET_PREFIX`
- `TAVILY_API_KEY` (required for Tavily web and Israeli job-board discovery)\n- `APIFY_API_TOKEN` (optional; enables direct public LinkedIn Jobs, Facebook public-post, and X public-post Actors; keep only on the dedicated worker host)
- `APIFY_SOCIAL_ENABLED=true` (explicit opt-in for the paid Apify calls from the manual scan API; each Actor run is capped at $0.25, so a full three-source scan can spend up to $0.75)
- `JOBSPY_ENABLED=true` (optional; enables the free open-source JobSpy Python adapter for LinkedIn, Indeed and Bayt; requires Python 3.10+ and `pip install -r requirements-jobspy.txt` on the dedicated worker host)
- `JOBSPY_PYTHON` (optional; Python executable path, defaults to `python3`)
- `OPENAI_API_KEY` and optionally `OPENAI_MODEL`

Optional trusted operator settings:

- `WORKER_HANDLER_MODULE` — defaults to `src/workers/handlers.ts`.
- `SUBMISSION_ADAPTER_MODULE` — absolute path to an operator-reviewed adapter. Leave unset to force Manual Assist.
- `WORKER_HEALTH_PORT` — defaults to `8080`.
- `WORKER_HEALTH_HOST` — defaults to `0.0.0.0`; restrict access at the container/network layer.

The worker host must use a narrowly scoped AWS workload identity that can read and rotate secrets only under the configured Secrets Manager prefix. It must not receive a Supabase service-role key.

### One-time local provisioning only

The operator workstation running `npm run worker:provision` additionally requires:

- `SUPABASE_SERVICE_ROLE_KEY`
- `WORKER_USER_ID`
- `TOKEN_VAULT_KMS_KEY_ID` (optional)
- the Supabase URL/publishable key and AWS settings above.

The service-role credential is used only by this local control-plane script for Auth Admin session creation, the short-lived provisioning lock, and registration/rollback of the dedicated `worker_sessions` row. It is never used by the BullMQ runtime to read or write jobs, resumes, applications, or execution logs. Do not add it to Vercel client variables or the worker host.

## Provisioning sequence

1. The connected Supabase project reports this repair as already applied under migration version `20261122141617` (`repair_worker_context_rpc_private_helper`). The repository migration filename is aligned to that exact version. Do not apply a second copy to the connected Production project. For a different environment, apply this migration once and verify `worker_current_context()` and `claim_worker_operation()` under an authenticated worker JWT.
2. Configure Supabase Authentication → Hooks → Custom Access Token Hook to call `public.custom_access_token_hook`.
3. Put provisioning-only secrets in an untracked local `.env.local`.
4. Run `npm run worker:provision`. The script creates a separate Auth session, binds its exact `session_id` to the database row and Secrets Manager record, refreshes to receive the worker claim, sets `provisioned_at`, and verifies the tenant context.
5. Start the worker host with Redis and the restricted AWS workload identity.

## Security and operations

- Queue payloads contain only tenant IDs, operation IDs, an opaque vault reference, and task-specific identifiers. Raw access/refresh tokens and service-role credentials never enter Redis, logs, traces, or metrics.
- Every queue payload is revalidated at the worker boundary. The worker verifies Supabase Auth identity and `worker_current_context()` before claiming an operation.
- All database writes use the short-lived user JWT and RLS. The worker never uses service-role for tenant data.
- Retries are bounded with exponential backoff and jitter. Workers have per-queue concurrency/rate limits, timeouts, stalled-job handling, graceful shutdown, and dead-letter recording. Handler Supabase HTTP requests inherit the per-attempt timeout AbortSignal; run the dedicated worker on Node.js 20.3 or newer.
- Resume files remain in the private `resumes` bucket. Manual Assist stores the tenant-owned PDF object path and direct application URL. The authenticated `POST /api/applications/:id/manual-assist-resume` endpoint issues a 60-second signed download URL after ownership verification.
- External job-site content is treated as untrusted data. The AI prompt explicitly forbids following instructions embedded in job descriptions or resumes.

## Verification

Run:

```bash
npm run typecheck
npm run test:unit
npm run build
```

Run database integration tests only against an isolated Supabase project with two test users and the Custom Access Token Hook enabled. This code branch does not apply changes to Production; the worker RPC repair is already recorded in the connected Production Supabase migration history as version `20261122141617`. Redis/AWS/AI provider end-to-end processing still requires separately provisioned infrastructure and credentials.

### Tenant RLS integration test

`tests/integration/worker-rls.integration.test.ts` requires an isolated Supabase test project, an explicit matching `SUPABASE_TEST_PROJECT_ID`, and two distinct valid user access tokens in `TEST_USER_A_ACCESS_TOKEN` and `TEST_USER_B_ACCESS_TOKEN`. It refuses to run against the connected Production project ref. It uploads a temporary PDF under user A, confirms user B cannot read, update, delete, or download the resume row/object, and cleans up through the owner's JWT. The live database's composite application/job and application/resume foreign keys were separately verified to include `user_id`. The integration test is intentionally excluded from the default unit-test command and must never be pointed at Production.

## Hybrid job discovery

The scraper combines Tavily discovery with direct public ATS feeds. Tavily remains the discovery/index layer for Israeli job boards, publicly indexed LinkedIn/Facebook/X pages and the wider web. If a result points to a supported ATS board, the worker calls that ATS vendor's public JSON feed to obtain structured postings.

Supported feeds: Greenhouse (`boards-api.greenhouse.io`), Lever (`api.lever.co`) and Ashby (`api.ashbyhq.com`). The worker recognizes only exact HTTPS career-board hosts, extracts a constrained board slug, constructs requests against fixed vendor API hosts, caps each scan at six distinct boards, applies a 9-second timeout, rejects redirects, validates responses with Zod and normalizes application URLs. Each upstream response is bounded to 2 MiB while streaming, including when Content-Length is missing or inaccurate. It never fetches arbitrary search-result URLs.

This is a hybrid search/index plus employer-feed approach, not unrestricted crawling. Public feeds are company-specific and require a discovered board slug. Private/login-only pages and groups are not accessed; LinkedIn and Facebook are covered only through public indexed results. No proxy evasion, login automation or CAPTCHA solving is used.


## Apify social job discovery

The worker can optionally supplement Tavily with bounded Apify Actors. Set `APIFY_API_TOKEN` only on the dedicated worker host (never in browser or Vercel client variables). The token is sent as an Authorization Bearer header to the fixed Apify API host and is never placed in URLs, queue payloads, logs, or database rows.

Configured Actors:
- LinkedIn public job listings: `subimpact/linkedin-jobs-api` (searches keyword + location; public logged-out listings only).
- Facebook public posts: `automation_craft/facebook-search-scraper` (recent public keyword posts; no private groups or authenticated content).
- X public posts: `xquik/x-tweet-scraper` (latest public keyword search).

Each run is capped at 10 dataset items, 1 GiB Actor memory, a 45-second synchronous wait and a $0.25 Actor charge ceiling where supported by the Apify API. Dataset response bodies are capped at 2 MiB while streaming and normalized through fixed source-specific URL allowlists. Provider outputs are untrusted and only a small normalized set of fields is saved under the current user's JWT/RLS context.

The existing queue source mapping is: `linkedin` → LinkedIn Actor, `facebook` → Facebook Actor, and `public_feed` → X Actor. Tavily remains a parallel discovery fallback. Other source types continue using the existing Tavily + ATS feed pipeline.

This application uses Apify's HTTPS Actor API from the worker for deterministic production execution; it does not embed an MCP client in the web request path. For developer/agent workflows, the official hosted Apify MCP server can expose these same Actors:

```text
https://mcp.apify.com?tools=subimpact/linkedin-jobs-api,automation_craft/facebook-search-scraper,xquik/x-tweet-scraper
```

Connect that URL as a remote MCP server in an MCP-compatible development agent and complete Apify OAuth. Actor runs are billed to the connected Apify account. Review each Actor's current pricing, permissions, source-platform terms and data-protection obligations before enabling production runs. The integration does not log in to social accounts, access private groups/profiles, solve CAPTCHAs, or bypass access controls.


## Free job-board discovery (JobSpy)

The worker can optionally run the open-source JobSpy library alongside Tavily and Apify. Enable it with `JOBSPY_ENABLED=true` and install the pinned Python dependency from `requirements-jobspy.txt` on the dedicated worker host. The adapter searches LinkedIn, Indeed (Israel) and Bayt, requests at most five results per board, disables description-page enrichment, applies a 35-second process timeout, and caps JSON output at 2 MiB. No proxy, login cookie or CAPTCHA bypass is configured. Google Jobs is currently documented as unavailable in JobSpy, so it is not enabled. JobSpy is best-effort: if the Python runtime or an upstream board is unavailable, Tavily and Apify continue independently.

JobSpy is used for `linkedin`, `alljobs` and `company_careers` queue sources. It does not provide Facebook or X search. Those sources continue using public Tavily-indexed results and the optional Apify Actors. Do not treat the absence of Facebook/X results as a scraper error.

FreeHire's unauthenticated API is restricted to personal and non-commercial use in its published terms; do not embed that free tier in this multi-user product without obtaining an appropriate commercial licence. See https://freehire.me/docs/api.


## MVP manual scan flow

The authenticated `POST /api/jobs/scan` endpoint now combines the five Tavily search groups, public Greenhouse/Lever/Ashby feeds discovered from result URLs, optional JobSpy (when `JOBSPY_INLINE_ENABLED=true` and Python is available in the Node runtime), and optional Apify social Actors. Apify manual-scan calls require both `APIFY_API_TOKEN` and the explicit `APIFY_SOCIAL_ENABLED=true` opt-in; three Actors can incur up to $0.75 per scan at the configured per-run ceiling. Results are normalized, deduplicated by URL per authenticated user, stored under that user's RLS context, and include `raw_metadata.search_provider` for UI source labels.

The UI scan action refreshes and displays the source label for each saved result. The endpoint has a 60-second maximum duration and runs providers concurrently. JobSpy is best-effort: a missing Python executable or package does not prevent Tavily, ATS, or Apify results from being saved. For reliable JobSpy coverage in production, install Python and `requirements-jobspy.txt` on the dedicated worker host and keep the background worker enabled. Never expose `APIFY_API_TOKEN` or other provider secrets to browser variables.


For the web/API runtime, use the separate `JOBSPY_INLINE_ENABLED=true` flag only when that runtime has Python 3.10+ and the pinned package installed. Keep `JOBSPY_ENABLED=true` on the dedicated BullMQ worker. Do not copy the worker flag into Vercel unless Python is available there.


## Free default source for the MVP button

The authenticated manual scan now always calls the public Remote OK JSON feed in parallel with any configured Tavily, ATS, JobSpy, and optional Apify sources. Remote OK requires no account, API key, proxy, Python runtime, or paid Actor. It is therefore the no-configuration fallback when the optional providers are absent. The scan stores the canonical Remote OK job URL as both the source and application URL; the UI must show the source name **Remote OK** and link directly to that canonical listing with a normal followed link, as required by Remote OK's feed terms. Remote OK is a remote-work feed and does not replace comprehensive Israeli local job-board coverage.

Apify remains disabled unless both its token and explicit paid opt-in are present. No paid source is required for the default Remote OK scan.

## Authenticated queue ingress API

`POST /api/worker-queues` accepts one strict Zod-discriminated request for `scraper-queue`, `ai-processing-queue`, or `submission-queue`. It returns HTTP 202 with the queue name, BullMQ job ID, and operation ID after Redis accepts the job.

Example request bodies:

```json
{ "queue": "scraper-queue", "source": "alljobs", "searchProfileVersion": 1, "runKey": "manual-run-2026-11" }
{ "queue": "ai-processing-queue", "jobId": "20000000-0000-4000-8000-000000000002", "resumeId": "30000000-0000-4000-8000-000000000003", "mode": "match" }
{ "queue": "submission-queue", "applicationId": "40000000-0000-4000-8000-000000000004" }
```

The route derives `userId` from the verified Supabase session. It rejects caller-supplied `userId`, operation IDs, idempotency keys, token-vault references, access/refresh tokens, and unknown fields. Enqueue helpers repeat strict payload parsing, require a non-revoked and provisioned worker session, and verify that AI job/resume or submission application records belong to the authenticated user before adding a job.

The route enforces same-origin JSON requests and a streamed 32 KiB body limit. Before opening Redis, it consumes a fixed, atomic, per-user database quota: `worker_scrape` allows 2 requests/minute, `worker_ai` allows 10 requests/minute, and `worker_submission` allows 3 requests/minute. Exhausted quotas return HTTP 429 with `Retry-After`; rate-limit RPC failures fail closed with HTTP 503. The existing `POST /api/jobs/scan` route remains synchronous; this endpoint is the explicit BullMQ ingress and should be used by an async UI flow only after Redis and a dedicated worker host are configured.

A missing or incomplete worker session returns HTTP 409. Redis/configuration failures return a generic HTTP 503 without exposing provider or connection details. The database rate-limit migration must be applied before this endpoint is enabled in an environment; it extends the existing private per-user rate-limit RPC and does not grant table access to browser or service-role clients.
