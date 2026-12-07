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
