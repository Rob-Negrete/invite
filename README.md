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

```sh
npm ci
npm start
```

Run `npm test` to run the integration suite with synthetic guest data.

With `GAS_RSVP_URL` and `GAS_RSVP_SECRET` unset, RSVP and authentication-failure
data use the local files under `api/data/`. Configure the Google Apps Script
integration and production environment variables as described in
[`gas/rsvp/README.md`](./gas/rsvp/README.md).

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
