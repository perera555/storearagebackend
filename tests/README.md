# API tests

These tests call a **running** backend over HTTP. There are three suites with 76 checks in total:

| Suite | Checks | What it covers |
| --- | --- | --- |
| `api.test.mjs` | 44 | Covers:<ul><li>Registration, login, admin login with PIN</li><li>Workspace isolation</li><li>Projects</li><li>Free-tier limits</li><li>Admin free-capacity grants and revoke</li><li>Add-ons: card checkout mode and admin-approval mode</li><li>Plan requests and approval</li><li>Suspension</li><li>Audit log</li></ul> |
| `billing-webhook.test.mjs` | 16 | Paddle webhooks signed locally. Covers:<ul><li>Bad, tampered or stale signatures</li><li>Duplicate and out-of-order events</li><li>Forged workspace data</li><li>Plan changes</li><li>Add-on quantities</li><li>Cancellation and grace period</li></ul> |
| `storage.test.mjs` | 16 | Covers:<ul><li>Presigned upload and download against a real Vercel Blob store</li><li>Quota</li><li>Blocked file types</li><li>Cross-customer isolation</li><li>Deletion</li></ul> |

## Run locally

```bash
npm run dev      # terminal 1: backend on http://localhost:4000 (uses your local database)
npm test         # terminal 2
```

`tests/run.mjs` reads `.env.local` and `.env`, the same files the backend uses.

**Required variables:**
- `ADMIN_EMAIL`, `ADMIN_PASSWORD` and `ADMIN_PIN`. Run `npm run db:seed` first so the admin exists.
- `PADDLE_WEBHOOK_SECRET`, `PADDLE_API_KEY` and `PADDLE_CLIENT_TOKEN`.
- `PADDLE_PRICE_STARTER`, `PADDLE_PRICE_GROWTH`, `PADDLE_PRICE_PRO` and `PADDLE_PRICE_BUSINESS`.
- `PADDLE_PRICE_ADDON_STORAGE` and `PADDLE_PRICE_ADDON_TRANSFER`.

**For local runs, use fake values** such as `pri_test_pro`, never real Paddle keys. `PADDLE_PRICE_ADDON_BUILD` must stay **unset**, because the suites use the BUILD add-on to test the admin-approval path.

**Storage suite:** it runs only when `BLOB_READ_WRITE_TOKEN` is set, and otherwise it is skipped. It uploads small files to that Blob store, then deletes them.

**GitHub security suite (`github.test.mjs`):** it starts a fake GitHub on `127.0.0.1:4010` and never contacts the real GitHub. It runs only when `DEPLOY_TESTS=1` and `GITHUB_API_URL=http://127.0.0.1:4010` are set.

Start the backend and `npm run worker` with these settings in your local `.env`:
- `GITHUB_API_URL` and `GITHUB_WEB_URL`: `http://127.0.0.1:4010`
- `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`: any test values
- `GITHUB_APP_PRIVATE_KEY`: a test RSA key you generate yourself
- `WORKER_RUNNER=process`

The backend ignores `GITHUB_API_URL` on Vercel and in production. The worker ignores it unless `WORKER_RUNNER=process`.

## Safety

- The suites create users, projects, files and billing events.
- `run.mjs` refuses to run against any host other than `localhost` unless `TEST_ALLOW_REMOTE=1` is set. **Do not point the tests at production.**

## CI

`.github/workflows/ci.yml` runs on every push to `main` and on every pull request:
- It starts a throwaway PostgreSQL 16 database.
- It generates random credentials for that run.
- It seeds the admin, builds and starts the backend, and runs `npm test`.

The storage suite is skipped in CI, so CI does not write to the production Blob store.
