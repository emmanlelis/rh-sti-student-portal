# Hosted student portal pilot (Render + Supabase)

One public origin that students can reach from anywhere, run by this repository's own backend. The Admin
Web App is not deployed here: it stays on the laptop, on `http://localhost:5173` against
`rh_sti_id_fresh`. Nothing in this document touches the local development pair, the school laptop's Caddy
setup, or the ESP32 readers.

## What is being deployed

| Piece        | Where it runs                              | Built by                                                      |
| ------------ | ------------------------------------------ | ------------------------------------------------------------- |
| Student API  | Render web service                         | `npm run build -w @rh-sti/backend` → `backend/dist/server.js`  |
| Student UI   | Same Render process, same origin           | `npm run build:student -w @rh-sti/frontend` → `frontend/dist`  |
| Database     | Supabase Postgres                          | existing migrations, run by hand                               |
| Admin UI     | this laptop only                           | `npm run build:admin` (or the dev server)                      |
| Uploads      | `STORAGE_DIR` on the container's ephemeral disk, or a private Supabase bucket | none - the objects live where the provider puts them           |

The single origin is not a convenience. The refresh cookie is `httpOnly`, `sameSite: 'strict'`, `Secure`;
a portal on one host and an API on another cannot carry it, and the failure looks like a sign-in that
works until the page is reloaded. `SERVE_FRONTEND_DIST=true` is what lets `VITE_API_BASE_URL` stay empty.

## Steps

1. **Supabase** – create the project, copy the **pooled** connection string (port 6543) for the service
   and the **direct** one (5432) for migrations. Nothing in Storage is needed for the pilot as configured:
   uploads go to the container's disk. A bucket is the optional second provider — see the storage section.
2. **Render** – either import the repository's `render.yaml` Blueprint (it carries the two commands below,
   the health-check path and the non-secret environment), or create a Node web service by hand with the
   same values. Root directory `.`; Node version 22.
   - Build command:
     `npm ci && npm run build -w @rh-sti/backend && npm run build:student -w @rh-sti/frontend`
   - Start command: `node backend/dist/server.js`
   - Do not set `PORT`; Render assigns it.

   Committing `render.yaml` deploys nothing — Render reads it only when an operator points a new Blueprint
   app at the repository, and importing one does create and deploy the service it describes. It exists so
   the build command is reviewable: the root's own `npm run build` runs every workspace, and for the
   frontend that is the office application.

3. **Environment** – open `deploy/pilot.env.example`, and put those names and values into Render's
   environment editor (not a file in the repo, not into `deploy/prod-env.ps1`, which describes the
   laptop). Generate `JWT_SECRET` inside the editor. `VITE_API_BASE_URL` is either absent or **empty** -
   `frontend/src/lib/api.ts` treats both as same-origin, and a full URL to another host there breaks
   sign-in on reload rather than on the first click.
4. **Migrate** – from a shell that has the direct connection string, once:
   `npm run db:migrate -w @rh-sti/backend`. The 38 migrations are the same ones DEV and the release
   carry; the pilot adds no schema.
5. **Deploy** – push the branch the service builds from, then confirm `https://<host>/health` answers.
   A build that succeeds with no `frontend/dist/index.html` fails at boot on purpose: the log names
   `npm run build:student`.
6. **Decide the client-address question** – see the section below. Until it is decided the pilot runs
   with the default and the boot log says so.

## Uploads: `local-disk` or the bucket

`STORAGE_PROVIDER` picks the provider once, at boot, and `config/storage-settings.ts` is the guard: an
incomplete bucket configuration is a start-up failure that lists the missing keys, not a student's upload
that fails in the afternoon. The pilot's default is `local-disk`, which on Render means the photographs
vanish on the next restart.

`s3` requires four names — `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` — and
`S3_ENDPOINT_URL` is a fifth that is validated when written but never reported as missing. Omitting it is
the quiet one: the provider then addresses AWS instead of the Supabase project, boots fine, and fails on
the first request. So write all five lines even though the boot guard asks for four.

Neither provider makes a byte public. `student_documents.storage_key` holds the same key either way,
files leave only through the authorised streaming endpoint after the ownership check, and nothing in the
codebase signs a URL or sets an ACL. The bucket's own privacy settings are a Supabase-side step this
process cannot verify from here — check them once, by hand.

The provider moves with the bundle: tsup keeps `dependencies` external, so `backend/dist/server.js`
carries a bare `import from "@aws-sdk/client-s3"` and resolves it at boot. A deployed install needs
production dependencies present, not a dev-only tree.

## `TRUST_PROXY`, and what is unresolved about it

The three throttles (`LOGIN_ATTEMPTS_PER_WINDOW`, `TOTP_VERIFY_ATTEMPTS_PER_WINDOW`,
`CAMPUS_SCAN_ATTEMPTS_PER_WINDOW`) key on the request's client address, and the address is only real if
the process believes the proxy's `X-Forwarded-For`. `config/trust-proxy.ts` accepts addresses, networks
and the named ranges, and refuses at boot: `true` / `*` / `all`, a `/0` network, an empty list entry, and
a bare hop count. It also refuses nothing silently — a refused value stops the process rather than
falling back to a permissive one.

Render's documented advice is the hop-count form, and its proxy chain (edge protection, then the
platform's own proxy) is neither published as a CIDR nor fixed. That is the honest gap: the code will not
accept a setting it cannot verify, and this platform cannot supply a setting the code can verify. So the
pilot runs with `loopback`, which on Render means every student shares one login budget and one tap
budget. Nothing breaks; the protection is simply per-deployment until one of these is true:

- Render publishes the source range its proxies use, and `TRUST_PROXY` names it; or
- the operator decides that on Render nothing can reach the container's port except the platform proxy —
  in which case a hop count is safe *there*, and that decision has to be recorded in code, not in a
  comment, because the same binary runs on the laptop, where the port is reachable from the LAN.

Do not "fix" this by setting `true`.

## After the first deploy

Two checks, both read-only, that no unit test can make for you:

1. **Rate limits key individuals.** From two different networks (laptop, then a phone on cellular) sign
   in wrong a few times and read the log's `remoteAddress` on those requests. Two different addresses
   means per-client limiting; one repeated address means the proxy budget described above.
2. **The admin surface is genuinely absent.** Open `/admin/review`, `/admin/rfid`, `/gate-display` in the
   deployed portal. Each lands on the shell's Not Found page, and the DevTools network tab shows no
   `/api/v1/admin/*` call from it: the admin screens are not in the bundle, so there is nothing to reach
   even with the URL typed by hand. (An administrator who signs in on this surface gets a named
   "the office app runs on the desk" screen with no data on it - see `OfficeOnlyScreen` in
   `frontend/src/surface/root-student.tsx`. That heading is in the student bundle, so it cannot serve as
   the marker: compare an admin-only route such as `/admin/manual-application`, which a measured
   `build:student` output does not contain and a `build:admin` one does.)

Also worth one look: `GET /api/v1/health` answers JSON (the portal fallback must not have swallowed it),
and a mistyped API path still answers a JSON `NOT_FOUND` rather than the HTML shell.

## What this pilot is not

- Not a place for real student data. It runs on fictional records; uploads vanish on the next deploy
  because Render's disk is ephemeral.
- Not a public bucket. Student photographs and documents are served by the API after an authorization
  check and are never fetched from a storage URL by the browser. The S3 provider exists and is exercised
  by its suite, but the pilot as documented here runs on the disk provider: no bucket has been created,
  and no `S3_*` value is held anywhere in this repository.
- Not the school's production deployment. That stays on the laptop behind Caddy with
  `deploy/production.env.example` and `deploy/prod-env.ps1`, whose guards this document does not change.
