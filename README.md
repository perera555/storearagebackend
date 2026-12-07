# STORLYTIC Cloud — Backend API

The control-plane API for STORLYTIC Cloud. It is a Next.js 16 app that serves only Route Handlers (`app/api/**`), backed by PostgreSQL through Prisma 7.

The **user** app ([storearageuser](https://github.com/perera555/storearageuser)) and the **admin** app ([storearageadmin](https://github.com/perera555/storearageadmin)) call this API from the server, so browsers never talk to it directly.

## What it does

- **Accounts:** registration, login and JWT sessions. User tokens and admin tokens are kept separate (`aud: user | admin`).
- **Workspaces and projects:** every query is scoped to the caller's workspace (tenant isolation).
- **Plans and entitlements:** quotas are enforced on the server. The UI never grants access.
- **Free capacity grants:** an admin gives a chosen customer free capacity (Full / Business / Pro / Growth / Custom), with an optional expiry. While a grant is active, the customer gets the larger of their plan and the grant on each metric.
- **Plan requests:** customers ask for a paid plan, and an admin approves the request after payment is confirmed.
- **Usage metering:** `POST /api/internal/usage`, protected by `x-internal-key`, for storage, CDN and build services.
- **Audit log:** every sensitive action is recorded.

## Setup

```bash
cp .env.example .env        # fill DATABASE_URL, JWT_SECRET, INTERNAL_API_KEY, ADMIN_*
npm install                 # also runs `prisma generate`
npm run db:push             # create tables (or `npm run db:migrate` for migrations)
npm run db:seed             # create the first admin from ADMIN_EMAIL / ADMIN_PASSWORD
npm run dev                 # http://localhost:4000
```

## Environment variables

| Name | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string (Neon, Supabase, Prisma Postgres, ...) |
| `JWT_SECRET` | 32+ character random secret used to sign sessions |
| `INTERNAL_API_KEY` | Shared secret for metering services |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` | First admin, used only by `npm run db:seed` |

## Deploy on Vercel

1. Import this repository in Vercel (framework: Next.js).
2. Add the environment variables above.
3. Deploy. The build runs `prisma generate && next build`.
4. Run `npm run db:push` and `npm run db:seed` once from your machine, with `DATABASE_URL` pointing at the production database.

## API

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/health` | DB health |
| GET | `/api/plans` | Plan catalogue + grant presets |
| POST | `/api/auth/register` | `{ name, email, password }` |
| POST | `/api/auth/login` | `{ email, password, audience }` |
| GET | `/api/auth/me` | `?audience=admin` for admin tokens |
| GET | `/api/workspace` | Plan, entitlements, usage meters, active grant |
| GET/POST | `/api/projects` | Project limit enforced |
| GET/DELETE | `/api/projects/:id` | Workspace-scoped |
| GET/POST | `/api/upgrade-requests` | Customer plan requests |
| GET | `/api/admin/stats` | Admin |
| GET | `/api/admin/users?q=` | Admin |
| GET/PATCH | `/api/admin/users/:id` | Admin: plan, role, status |
| GET/POST | `/api/admin/grants` | Admin: give free capacity |
| POST | `/api/admin/grants/:id/revoke` | Admin |
| GET | `/api/admin/requests` | Admin |
| POST | `/api/admin/requests/:id` | `{ decision: APPROVED \| REJECTED }` |
| GET | `/api/admin/audit` | Admin |
| POST | `/api/internal/usage` | Metering services (`x-internal-key`) |

Plan prices and quotas in `lib/plans.ts` are illustrative. Check them against real provider costs before you publish them.
