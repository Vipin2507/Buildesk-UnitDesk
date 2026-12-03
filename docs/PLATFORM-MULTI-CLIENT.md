# Platform Super Admin + multi-client accounts

How UnitDesk isolates one product into many client workspaces, and how to copy that design into another app.

This is an implementation guide, not a user manual. File paths below are this repo. Names (`Employee`, `unit`, SQLite) are UnitDesk-specific — swap them for your domain.

## Decision we shipped

| Choice | What it means |
| --- | --- |
| Control plane | A separate **platform** database: operators, plans, client accounts, global email directory. UI at `/admin`. |
| Database per client | Each client gets its own SQLite file (`prisma/tenants/{slug}.db`) with the **same app schema** as the original product. |
| Login has no slug | Users sign in at `/login` with email + password. The server looks the email up in a global directory and opens that client’s database. |
| Legacy fallback | `LEGACY_SINGLE_DB=true` still serves the original single `DATABASE_URL` when no tenant header is present. Existing data is **not** copied into a tenant automatically. |

Two different “admins”:

- **Platform operator** (`PlatformUser`) — signs in at `/admin/login`, manages clients. JWT `kind: "platform"`. Lives only in the platform DB.
- **Client Super Admin** (`Employee` with the Super Admin role) — signs in at `/login`, runs one workspace (users, inventory, bookings). JWT `kind: "employee"`. Lives only in that tenant DB.

They do not share a user table.

## Layout

```
platform.db                         ← control plane
  PlatformUser                      platform operators
  Plan                              free / basic / pro limits
  ClientAccount                     one row per client (slug, status, plan, db file)
  WorkspaceEmail                    email → slug, unique across every client

prisma/tenants/acme.db              ← full app schema, client A
prisma/tenants/demo.db              ← full app schema, client B
prisma/dev.db                       ← legacy single DB (optional)
```

```
Browser
  /admin/*          platform token only          → /api/platform/*
  /login + app      employee token + X-Tenant-Slug → /api/*  (not /api/platform)

Express
  /api/health, /api/platform     no tenant
  resolveTenant                  binds Prisma to the tenant file for the rest of the request
  authRequired                   loads the employee from THAT prisma client
```

## Platform schema

`prisma/platform/schema.prisma` is a **second Prisma schema**. It must not share the generated client with the app schema.

```prisma
generator client {
  provider = "prisma-client-js"
  output   = "../../node_modules/@prisma/platform-client"
}

datasource db {
  provider = "sqlite"
  url      = env("PLATFORM_DATABASE_URL")
}
```

Models:

- `PlatformUser` — `email` unique, `passwordHash`, `status` (`active` | `inactive`).
- `Plan` — `code` unique (`free`, `basic`, `pro`), display `name`, `maxUsers`, `maxProjects`, `maxUnits`, `sortOrder`.
- `ClientAccount` — `slug` unique, `status` (`trial` | `active` | `suspended` | `expired`), `planId`, optional `expiresAt`, optional limit overrides (`maxUsers` / `maxProjects` / `maxUnits` null = use the plan), `dbFile` (path relative to `prisma/`), `adminEmail` **unique**, `adminName`, `notes`.
- `WorkspaceEmail` — `email` **unique**, `slug`, `accountId` (cascade delete with the account). This is the login directory.

`adminEmail` unique and `WorkspaceEmail.email` unique are both required. The first stops two accounts claiming the same owner. The second stops two workspaces claiming the same login, including staff created later.

Scripts:

```json
"db:generate": "prisma generate && prisma generate --schema=prisma/platform/schema.prisma",
"db:platform:generate": "prisma generate --schema=prisma/platform/schema.prisma",
"db:platform:push": "prisma db push --schema=prisma/platform/schema.prisma"
```

`build` must generate **both** clients before `tsc`. Import the platform client as `@prisma/platform-client`, never `.prisma/platform-client` (that path is not resolvable from app code).

`PLATFORM_DATABASE_URL` is resolved from the schema directory (`prisma/platform/`). A value of `file:../platform.db` becomes `prisma/platform.db`. `server/lib/platform-prisma.ts` rewrites relative `file:` URLs to an absolute path so the process cwd does not matter. Cache the client on `globalThis` in development the same way as the app Prisma client, or `tsx watch` will leak connections.

## Request-scoped tenant Prisma

App code keeps calling `prisma.company.findMany()`. It must hit the **current request’s** database.

`server/lib/prisma.ts`:

1. `defaultPrisma` — legacy `DATABASE_URL`.
2. `AsyncLocalStorage` holding `{ client, dbPath }`.
3. `export const prisma` is a `Proxy`. Every property read uses the ALS client when present, otherwise `defaultPrisma`. Methods are `.bind(client)` so `this` stays correct.
4. `runWithPrisma(store, fn)` runs the rest of the request inside that store.
5. `activeDbPath()` returns the file currently bound (used by backup/restore).

`server/middleware/tenant.ts` `resolveTenant`:

- Skip `/api/platform` and `/api/health`.
- Read slug from `X-Tenant-Slug` or `?tenant=`.
- No slug + `LEGACY_SINGLE_DB` → bind `defaultPrisma`.
- No slug + legacy off → `400 Workspace slug required`.
- Load `ClientAccount` + plan. `404` unknown slug. `403` if `suspended`, `expired`, or `expiresAt` is in the past (and mark status `expired`).
- Effective limits: account override if set, else plan.
- `getTenantPrisma(slug)` and `runWithPrisma(...)`.

Mount order in `server/index.ts` matters:

```ts
app.use("/api/platform", platformRouter); // before tenant middleware
app.use(resolveTenant);
app.use("/api/auth", authRouter);
app.use("/api/...", authRequired, ...);
```

`authRequired` uses the proxied `prisma`, so the employee lookup is already inside the tenant DB. Do not open a second `PrismaClient` inside route handlers.

SQLite clients are cached in a `Map<slug, PrismaClient>` (`server/lib/tenant-prisma.ts`). Call `forgetTenantPrisma(slug)` before deleting or replacing the file, and disconnect. Also delete `-wal`, `-shm`, and `-journal` sidecars.

Provisioning a new file:

```ts
// prisma db push --schema prisma/schema.prisma --skip-generate --accept-data-loss
// env DATABASE_URL=file:/abs/path/tenants/{slug}.db
```

Then seed the minimum the app needs to boot: Super Admin role + permissions, the admin employee, default settings. UnitDesk does this in `seedTenantWorkspace`. Do not run the full demo seed unless you want demo data (`ensureDemoWorkspace` / `npm run db:seed:demo`).

## Platform auth

`server/middleware/platform-auth.ts`:

- `signPlatformToken(id)` → JWT `{ sub, kind: "platform" }`, 7 days, same `JWT_SECRET` as the app.
- `platformAuthRequired` rejects missing token, `kind !== "platform"`, or inactive user.
- Employee tokens (`kind: "employee"`) cannot call platform routes. Platform tokens cannot pass `authRequired` (that middleware rejects `kind: "partner"` and looks the subject up as an employee, which will 401).

Keep the two tokens in different `localStorage` keys (`unitdesk.token` vs `unitdesk.platform.token`) and two API clients (`src/lib/api.ts` vs `src/lib/platform-api.ts`). A 401 on `/api/platform/*` redirects to `/admin/login`. A 401 on app APIs redirects to `/login`. Do not clear one session from the other’s 401 handler.

## Login without a slug

Users never type a workspace id.

1. `POST /api/auth/login` `{ email, password }` — this route is mounted **after** `resolveTenant`, but the client clears the stored slug before calling, so the request usually has no `X-Tenant-Slug`.
2. `resolveSlugByEmail(email)` reads `WorkspaceEmail`. If the account is suspended, expired, or past `expiresAt`, return 403 before checking the password (so you do not leak “password was right”).
3. If a slug is found, `getTenantPrisma(slug)` and check the password **in that file**.
4. Response includes `tenantSlug`. The client stores it (`setTenantSlug`) and sends `X-Tenant-Slug` on every later `/api/*` call that is not `/api/platform`.
5. If no directory row and `LEGACY_SINGLE_DB`, try `defaultPrisma`.

Every staff email must be registered when created and removed when deleted (`server/routes/employees.ts`). On boot, `syncWorkspaceEmailDirectory` re-indexes admin emails and tenant employees so a missed write can heal. `assertEmailAvailable` checks both `WorkspaceEmail` and `ClientAccount.adminEmail`.

Changing the account admin email uses `moveWorkspaceEmail` (delete old row, insert new) inside the platform patch route. The tenant `Employee.email` is a separate update if you also rename the person inside the tenant DB — UnitDesk’s platform screen updates the directory and `ClientAccount.adminEmail`; password reset looks up that email inside the tenant via `resetTenantAdminPassword`.

## Creating a client (the important transaction)

`POST /api/platform/accounts` (platform auth):

1. Validate slug `^[a-z0-9]+(?:-[a-z0-9]+)*$`.
2. Reject duplicate slug.
3. `assertEmailAvailable(adminEmail)`.
4. Load plan by `planCode`.
5. `provisionTenant` — create empty SQLite, push app schema, seed Super Admin.
6. Insert `ClientAccount` (`status` default `trial`, `dbFile`, limits, `expiresAt`).
7. `registerWorkspaceEmail` for the admin.

If step 6 fails after step 5, you have an orphan file. Delete it or retry with the same slug (provision currently **wipes** an existing `{slug}.db` before push — do not point provision at a live client).

Other account operations (`server/routes/platform.ts`):

| Route | Effect |
| --- | --- |
| `GET /dashboard` | counts, plan mix, recent accounts, expiring in 14 days |
| `GET /accounts` | search name/slug/adminEmail, filter status, attach `tenantUsage` |
| `PATCH /accounts/:id` | name, plan, status, expiry, limit overrides, notes, admin name/email |
| `POST /accounts/:id/suspend` | status `suspended` (login + API 403) |
| `POST /accounts/:id/activate` | status `active` |
| `POST /accounts/:id/extend` | add N days to expiry; expired/suspended becomes active unless a status is passed |
| `POST /accounts/:id/reset-admin-password` | bcrypt hash inside the **tenant** employee row |
| `POST /accounts/:id/delete` | body `{ confirmSlug }` must match; delete account (cascades emails) then `destroyTenantDb` |
| `GET /emails/lookup?email=` | which account owns a login |
| `GET/POST/PATCH /operators` | platform users; cannot deactivate yourself |
| `POST /auth/change-password` | current platform operator |

`GET /accounts/:id` usage is `employee` / `project` / `unit` counts in that file. If the file is missing, return zeros and `unavailable: true` instead of 500ing the whole list.

## Plan limits

`effectiveLimits(req)` is null on the legacy DB (no cap). On a tenant it is the account override or the plan.

Call before create:

- `assertCanCreateUser` — employee create
- `assertCanCreateProject` — company→project and project create
- `assertCanCreateUnit(req, addCount)` — single unit and bulk generate (`addCount` is the preview size)

Count with the request-scoped `prisma`, then 403 with the limit in the message. Limits are not enforced by the database.

## Frontend

| Piece | Role |
| --- | --- |
| `src/lib/tenant.ts` | `localStorage` slug. `tenantPath()` prefixes `/t/{slug}` for in-app links. Leave `/admin` and `/partner` alone. |
| `src/lib/api.ts` | Employee token + `X-Tenant-Slug` when a slug is stored. `apiFetch` for blobs. |
| `src/pages/login.tsx` | Clear slug, login, store `res.tenantSlug`, navigate `tenantPath("/")`. |
| `src/components/layout/protected.tsx` | If the URL is `/t/:slug/...`, write that slug into storage so a shared link selects the workspace. |
| `src/lib/platform-api.ts` | Platform token only. No tenant header. |
| `src/stores/platform-auth.ts` | Separate persisted session. |
| `src/components/layout/platform-shell.tsx` | `/admin` nav: Overview, Accounts, Plans, Operators, Settings. |
| `src/App.tsx` | `/admin/login` public. `/admin/*` behind `PlatformProtectedRoute` + `PlatformShell`. App routes also mounted under `/t/:slug` via `TenantLayout`. |

**Every** app HTTP call must go through `api` / `apiFetch`. A raw `fetch` with only `Authorization` hits the legacy DB, `authRequired` does not find the user, and the UI shows 401. That was the bulk-import bug.

Platform UI features worth copying: search + status filter, email lookup, usage bars, trial presets, extend, suspend/activate, password reset, delete with slug confirmation, plan editor, operator invite, operator password change.

## Environment

```env
DATABASE_URL="file:./dev.db"                          # legacy / prisma default
PLATFORM_DATABASE_URL="file:../platform.db"           # relative to prisma/platform
LEGACY_SINGLE_DB="true"                               # false once every client is a tenant
JWT_SECRET="..."                                      # shared by both token kinds
PLATFORM_ADMIN_EMAIL="platform@buildesk.com"
PLATFORM_ADMIN_PASSWORD="Platform@123"                # used only if the operator row does not exist
PLATFORM_ADMIN_NAME="Platform Admin"
```

Boot (`bootstrapPlatform`):

1. Upsert Free / Basic / Pro.
2. Create the platform operator if missing. **Does not reset the password** if the row exists.
3. Re-index workspace emails.
4. Ensure the demo tenant (optional; failures are logged, not fatal).

Deploy (`/.github/workflows/deploy.yml`):

- Append the env keys above if an old server `.env` lacks them.
- `mkdir -p prisma/tenants`
- `prisma generate` for **both** schemas before `tsc` / `vite build`.
- `prisma db push` for the app schema and for the platform schema.
- Platform `db push` uses `--accept-data-loss` because adding `@unique` on `adminEmail` can require a rebuild of that table. Do not use that flag on the tenant/app schema unless you intend to drop columns.

## What deploy does not do

Turning this on does **not** move rows from `dev.db` into `prisma/tenants/*.db`. Old logins keep working only while `LEGACY_SINGLE_DB=true` and those emails are absent from `WorkspaceEmail` (directory match wins and will not fall through).

To move an existing database onto the platform you must, as a one-off:

1. Copy the sqlite file to `prisma/tenants/{slug}.db`.
2. Insert `ClientAccount` pointing `dbFile` at it, with a plan and the real admin email.
3. Register every employee email into `WorkspaceEmail`.
4. Confirm those emails are not also in another tenant.

## Porting checklist

1. Second Prisma schema + generated client + env URL. Generate it in CI and in `build`.
2. Platform models: operator, plan, account, email directory. Unique email globally.
3. ALS (or equivalent request context) so existing `prisma` calls hit the tenant. Do not thread a client argument through every query.
4. Middleware: platform routes first; then resolve tenant; then app auth.
5. Two JWTs (`kind`), two browser sessions, two API wrappers.
6. Login: email → directory → tenant DB → return slug. Client stores slug and sends it on every later call, including uploads and downloads.
7. Provision: new database, push **app** schema, seed one admin, insert account, register email. Wipe only on first create.
8. On user create/update/delete inside a tenant, update the directory in the same request. Bootstrap should reconcile.
9. Enforce plan caps at create sites. Suspend and expiry must 403 both login and API.
10. Account delete: confirm slug, delete platform row (cascade emails), destroy the file, drop the cached client.
11. Keep a legacy switch until you have migrated old data.
12. UI: `/admin` shell that never sends `X-Tenant-Slug`; app shell that always does.

## Failures we already hit

| Symptom | Cause |
| --- | --- |
| `TS2307` cannot find platform client | Generate into `node_modules/@prisma/platform-client` and import that package. Run generate in `build` and deploy, not only locally. |
| `P1012` missing `PLATFORM_DATABASE_URL` | `prisma db push --schema=platform` reads env. Deploy must write the default and `source .env` before push. |
| Unique `adminEmail` push fails | Needs `--accept-data-loss` on the **platform** schema only, once. |
| 401 on one feature after login works | That call used raw `fetch` without `X-Tenant-Slug`, so auth queried the wrong file. |
| Login works for legacy user but not the new client | Email not in `WorkspaceEmail`, or legacy lookup ran first because the directory row was missing. |
| Two clients, same email | Reject at account create and at tenant user create. Do not rely on per-database unique email; that only prevents duplicates inside one file. |
| Backup/restore touched the wrong file | Database tools must use `activeDbPath()` from ALS, not a hardcoded `dev.db`. Backups in this repo are still one shared folder — name them by slug if clients must not see each other’s files. |

## File map

| Path | Responsibility |
| --- | --- |
| `prisma/platform/schema.prisma` | Control-plane models |
| `server/lib/platform-prisma.ts` | Second Prisma client |
| `server/lib/platform-bootstrap.ts` | Plans, operator, email backfill, demo |
| `server/lib/tenant-prisma.ts` | File path, cache, schema push, seed, usage, destroy |
| `server/lib/prisma.ts` | ALS proxy |
| `server/lib/workspace-email.ts` | Global email → slug |
| `server/lib/plan-limits.ts` | Create caps |
| `server/middleware/tenant.ts` | Bind DB + status/expiry |
| `server/middleware/platform-auth.ts` | Platform JWT |
| `server/middleware/auth.ts` | Employee JWT against current prisma |
| `server/routes/platform.ts` | Control-plane API |
| `server/routes/auth.ts` | Email login |
| `server/routes/employees.ts` | Directory sync + user cap |
| `src/lib/api.ts`, `src/lib/tenant.ts` | Tenant header |
| `src/lib/platform-api.ts`, `src/stores/platform-auth.ts` | Platform session |
| `src/pages/platform/*`, `src/components/layout/platform-shell.tsx` | Admin UI |
| `scripts/seed-demo-workspace.ts` | Optional full demo tenant |
