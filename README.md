# XV Invite

## Project layout

- `frontend/app/`: active invitation page.
- `frontend/assets/`: audio, image, and video files used by the page.
- `frontend/archive/`: earlier invitation prototypes.
- `api/server.js`: Node HTTP server and API entry point.
- `api/auth/`: guest authentication and signed sessions.
- `api/rsvp/`: RSVP storage adapters.
- `api/data/`: private guest data and local-development RSVP/access logs. Local
  RSVP records are stored in an object keyed by the token fingerprint, with
  guest name, attendance, companion count, and submission time; the raw
  invitation token is not persisted.
- `frontend/app/host-check-in.html`: hostess access panel opened by scanning
  the group QR with a phone camera.
- `gas/rsvp/`: Apps Script endpoint and setup instructions.
- `tests/`: API and storage integration tests.

The public routes `/` and `/index-canva.html` open the active invitation. The
older `/index.html`, `/index2.html`, `/index3.html`, and `/index4.html` routes
remain available for the archived prototypes.

## Run locally

Create the `api/data/` directory and a `guests.json` file inside it before starting the server. Use an empty JSON array
(`[]`) to start without guests or see [Project Context](PROJECT_CONTEXT.md) for
the guest schema. Keep the real guest roster and generated event records local.

To generate the guest roster TSV with encrypted phone numbers and invitation URLs:
```sh
PHONE_ENCRYPTION_KEY=<32-bytes-hex> INVITATION_BASE_URL=https://invitacion.example.com node api/scripts/encrypt-guests.js
```
This script adds the `invitation_url` column to `guests-sheets.tsv` formatted as `${INVITATION_BASE_URL}/#<envelopeToken>`, where `envelopeToken` is the AES-256-GCM encrypted payload containing `{ t: guestToken, n: guestName }`.

```sh
npm ci
npm start
```

With Infisical Cloud configured, run the local server with secrets injected from the `dev` environment:

```sh
infisical run --env=dev -- npm start
```

Run `npm test` to run the integration suite with synthetic guest data.

With `GAS_RSVP_URL` and `GAS_RSVP_SECRET` unset, RSVP and authentication-failure
data use the local files under `api/data/`. Configure the Google Apps Script
integration and production environment variables as described in
[`gas/rsvp/README.md`](./gas/rsvp/README.md).

### API Contract & Invitation Authentication Flow

- **`POST /api/envelope`**:
  - Receives `{ envelopeToken }` (payload encrypted in `base64url`).
  - Protected with `x-api-key` (when configured) and IP rate limiting (max 15 req/min).
  - Decrypts `envelopeToken` in RAM without querying Google Sheets and returns `{ displayName }`.
  - Responds with `Cache-Control: no-store, no-cache, must-revalidate, private` and `Pragma: no-cache` headers.
- **`GET /api/auth/mode`**:
  - Returns `{ mode }` (`"direct"` or `"inverted"` when `OTP_MODE` is configured on the server, or `null` to use the build-time `data-otp-mode` default `"direct"`).
- **`POST /api/auth/request-otp`**:
  - Receives `{ envelopeToken, turnstileToken }`.
  - Decrypts `envelopeToken` to extract `guestToken = payload.t`, validates guest status in Google Sheets, ensures `active_devices < 3`, sends OTP via WhatsApp, and returns `{ challengeToken, maskedPhone }`.
- **`POST /api/auth/verify-otp`**:
  - Receives `{ code, challengeToken }`.
  - Verifies `challengeToken`, increments active devices, and returns `{ sessionToken, guest, confirmed }`. `sessionToken` (persistent 30-day JWT) is stored in `localStorage`.

## Deploy the API separately

Set `API_ONLY=true` on Render to serve the `/api/*` endpoints without exposing
the invitation pages or static assets. Keep `/api/health` as the health check.
Use the repository root for the build because the API can read local map images
when generating passes.

Set `PUBLIC_BASE_URL` to the public frontend origin for check-in QR links.
The Cloudflare Worker must serve both pages and forward `/api/*` to Render.
Enable API-only mode once the frontend is available at that origin.

### Publish the Cloudflare Worker

From the repository root, authenticate with Wrangler and deploy using your
Render service origin as `API_ORIGIN`.

```sh
npx wrangler login
node frontend/cloudflare/build.mjs
npx wrangler deploy --config frontend/cloudflare/wrangler.jsonc --var API_ORIGIN:https://YOUR-SERVICE.onrender.com
```

Set Render's `PUBLIC_BASE_URL` to the HTTPS `workers.dev` origin printed by
Wrangler and redeploy Render. Verify `/`, `/host/check-in`, and `/api/health`
on the Worker origin. Then test PIN login, RSVP and QR check-in with a
synthetic guest.

### Protect the public deployment

1. In Cloudflare Turnstile, create a **Managed** widget for the exact public
   Worker hostname. Set the public site key as `TURNSTILE_SITE_KEY` when
   building the frontend. Turnstile appears on the guest PIN form.
2. Generate a shared credential with `openssl rand -hex 32`. Save it as
   `WORKER_ORIGIN_TOKEN` in the Worker's secret settings. Deploy the Worker
   and verify it can reach Render before enabling the same setting on Render.
3. On Render, add the same `WORKER_ORIGIN_TOKEN` and the widget's private
   `TURNSTILE_SECRET`. Keep `PUBLIC_BASE_URL` set to the exact frontend
   origin and redeploy. Render verifies the Turnstile action and hostname
   before checking the PIN. Direct API calls require the Worker credential.
   `GET /api/health` remains public for health checks.

Local development can leave these settings unset. To verify the deployed
configuration, check that direct Render requests to `/api/event` get HTTP 403
and anonymous requests through Cloudflare get HTTP 401. A synthetic guest
can log in through the widget, load the event details and calendar, and
complete RSVP and check-in.

### Pre-launch mode ("Próximamente")

- `COMING_SOON` (Cloudflare Pages): set to `true` in **Production** to serve [frontend/coming-soon.html](frontend/coming-soon.html) via [functions/_middleware.js](functions/_middleware.js) with `no-store` and `noindex, nofollow` (allowing only visual static assets), and `false` in **Preview**.
- `INVITATION_PUBLIC` and `PREVIEW_ACCESS_KEY` (Render): set `INVITATION_PUBLIC=false` and a secret `PREVIEW_ACCESS_KEY` to return HTTP 503 on `/api/envelope`, `/api/auth/*`, and guest endpoints unless the `x-preview-key` header matches.
- Launch order: set `INVITATION_PUBLIC=true` on Render first, then set `COMING_SOON=false` on Cloudflare Pages.

### Deploy Cloudflare and Render with GitHub Actions

Set the GitHub Actions secret `CLOUDFLARE_API_TOKEN` to a token with Workers
deploy permission for the account. Add the repository variables
`CLOUDFLARE_ACCOUNT_ID`, `API_ORIGIN` (the HTTPS Render origin without a
trailing slash), and `TURNSTILE_SITE_KEY`. The Worker secret and Render
environment secrets are configured directly on their respective platforms.

For Render, add the GitHub Actions secret `RENDER_API_KEY` with permission
to create and read service deploys, and the repository variable
`RENDER_SERVICE_ID` with the Web Service ID. In Render, set **Auto-Deploy**
to **Off** before pushing the coordinated workflow to `main`.

The **Deploy invitation** workflow selects components by changed paths.
Changes to the API, Node dependencies, or images used by the API for passes
trigger Render. When a push touches both components, the workflow runs
`npm test`, publishes Cloudflare, verifies both pages, deploys the same
commit to Render, and waits for its health check. Manual runs can select
both components or one. Use both when releasing a change that affects
the frontend and API contract.

Apps Script retains its separate workflow. See the [Apps Script setup](gas/rsvp/README.md#deploy-with-github-actions)
for its credentials and existing deployment ID.

### Infrastructure as Code (Terraform, Infisical, and Cloudflare R2)

The `infra/` directory manages Cloudflare Pages, Render (`production` and `preview`),
and GitHub Actions secrets/variables using Infisical Cloud (`prod`, `preview`,
and `dev` environments) as the centralized Vault and Cloudflare R2 (`xv-invite-tfstate`)
as the remote S3 state backend.

1. Initialize the R2 backend by setting `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
   and `AWS_ENDPOINT_URL_S3` (or `-backend-config="endpoints={s3=https://<account_id>.r2.cloudflarestorage.com}"`):
   ```sh
   cd infra && terraform init
   ```
2. Adopt existing Cloudflare Pages and Render services without recreating them by
   copying `infra/imports.tf.example` to `infra/imports.tf` with your IDs (and removing
   it afterward) or running `terraform import`:
   ```sh
   terraform import cloudflare_pages_project.invite <cloudflare_account_id>/xv-invite
   terraform import 'render_web_service.api["production"]' <srv-production-id>
   terraform import 'render_web_service.api["preview"]' <srv-preview-id>
   ```
3. CI automation in `.github/workflows/terraform.yml` runs `terraform plan` on pull
   requests and `terraform apply -auto-approve` on pushes to `main` touching `infra/**`.

## Event details and calendar

Configure each ceremony separately before starting Node.

| Ceremony | Start | Venue and address | HTTPS directions link |
| --- | --- | --- | --- |
| Mass | `MASS_START` | `MASS_LOCATION` | `MASS_MAPS_URL` |
| Reception | `RECEPTION_START` | `RECEPTION_LOCATION` | `RECEPTION_MAPS_URL` |

Use ISO 8601 with an explicit UTC offset for each start. For example, on a
test date, use `2027-02-13T17:00:00-06:00` for the mass and
`2027-02-13T19:30:00-06:00` for the reception. The invitation and pass display
local time in `America/Mexico_City`. The calendar file uses UTC and includes
one entry per configured start. The previous `EVENT_START`, `EVENT_LOCATION`,
and `EVENT_MAPS_URL` settings still provide fallback values for the reception.
Restart Node after updating these values.

Affirmative RSVPs can download a PNG group pass with the QR, confirmed party
size, and both ceremonies. Pending details display placeholders. The calendar
download becomes available once either start is configured.

The PNG includes a labeled map QR for each configured directions link.
To also include map screenshots in the pass, put PNG, JPEG, or WebP images in
`frontend/assets/images/` and set `MASS_MAP_IMAGE` and/or
`RECEPTION_MAP_IMAGE` to their public paths, for example
`/assets/images/mass-map.png`. Use images with readable labels and preserve
any required map attribution. The pass includes each image that loads.
