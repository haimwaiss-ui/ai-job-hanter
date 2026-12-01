# Deploying the AI Job Hunter BullMQ worker

This repository packages the existing worker runtime as a vendor-neutral container. Use a **long-lived Node.js container host**; do not run BullMQ as a Vercel Function.

## Build

```bash
docker build -f Dockerfile.worker -t ai-job-hanter-worker:latest .
```

The image:
- uses Node.js 22 and Python 3.11 on Debian Bookworm;
- installs production Node dependencies only;
- installs the pinned `python-jobspy` adapter into an isolated `/opt/jobspy-venv`;
- runs as the unprivileged `node` user;
- copies only the app runtime, the bounded JobSpy adapter script, and its requirements file;
- excludes local environment files and Python/build caches from the Docker build context;
- provides an internal `/ready` health check on port 8080; and
- handles `SIGTERM` through the existing graceful-shutdown path.

The Python adapter is optional at runtime. It runs only when `JOBSPY_ENABLED=true`; the default remains disabled unless explicitly enabled.

## Runtime configuration

Inject these settings through the hosting platform at runtime:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `REDIS_URL`
- `AWS_REGION`
- `TOKEN_VAULT_SECRET_PREFIX`
- `TAVILY_API_KEY` (for Tavily web and job-board discovery)
- `OPENAI_API_KEY` (and optionally `OPENAI_MODEL` for AI processing)
- `JOBSPY_ENABLED=true` (optional; enables the free LinkedIn/Indeed/Bayt JobSpy adapter)
- `APIFY_API_TOKEN` and `APIFY_SOCIAL_ENABLED=true` (optional paid public-social integration; explicit opt-in required)

The image sets `JOBSPY_PYTHON` to the isolated venv. Override it only if the host intentionally supplies a separately managed Python runtime and the pinned JobSpy requirement is installed there.

Use a host workload identity / task role for AWS Secrets Manager access, restricted to the configured secret prefix. Do not inject `SUPABASE_SERVICE_ROLE_KEY`, browser session credentials, or raw worker-session access/refresh tokens. The provisioning-only service-role key belongs only on the trusted operator workstation running `npm run worker:provision`.

Keep the health probe on a private container/network interface. Do not publish port 8080 to the public internet. Configure an automatic restart policy and managed/persistent Redis.

## Shutdown and submission safety

Configure the host to send `SIGTERM` and allow at least **6 minutes** of shutdown grace. The longest submission handler timeout is 5 minutes plus the BullMQ lock margin. A shorter platform termination window can interrupt graceful draining.

Leave `SUBMISSION_ADAPTER_MODULE` unset until an operator-reviewed site adapter is installed. The built-in handler intentionally uses Manual Assist; CAPTCHA, anti-bot blocks, expired login states, and ambiguous outcomes stop automation. No CAPTCHA solver or bypass is permitted.

## Reproducibility note

The repository currently has no committed `package-lock.json`. Node dependencies therefore resolve the declared semver ranges during image build. The Python top-level package is pinned in `requirements-jobspy.txt`, but its transitive dependencies are not locked. Add and review lockfiles for both ecosystems before relying on bit-for-bit reproducible image builds.
