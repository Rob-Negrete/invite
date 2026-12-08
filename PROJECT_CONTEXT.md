# XV Invite Project Context

## Scope and entry points

XV Invite is a guest-specific quinceañera invitation, RSVP form, and event check-in tool. The CommonJS Node HTTP server serves both active HTML pages, media, and the same-origin JSON API. The pages use inline JavaScript and CSS. The invitation shows separate mass and reception details with directions links when configured, and plays background music in response to user interaction.

| Area | Start here |
| --- | --- |
| Guest invitation and RSVP UI | [frontend/app/index-canva.html](frontend/app/index-canva.html), served at `/` and `/index-canva.html` |
| Hostess check-in UI | [frontend/app/host-check-in.html](frontend/app/host-check-in.html), served at `/host/check-in` and `/host/check-in.html` |
| HTTP routes, QR generation, and local storage | [api/server.js](api/server.js) |
| Guest schema, PIN verification, and guest sessions | [api/auth/service.js](api/auth/service.js) |
| Google storage adapter and endpoint | [api/rsvp/apps-script-rsvp.js](api/rsvp/apps-script-rsvp.js), [gas/rsvp/Code.gs](gas/rsvp/Code.gs) |

## Guest list and invitation

1. The organizer maintains the private `Guests` sheet in production and `api/data/guests.json` in development and sends each guest a private URL such as `/?token=<invitation-token>`. Node loads and validates the list at startup. Production reloads it about once per minute, retaining the previous valid list if a reload fails. Local file edits take effect on restart. Each record includes a unique `token`, display name in `guest`, `max_companions` (0–50), `relationship`, `table`, `last4_phone` as a four-digit string, and `type` (`SHARED` or `INDIVIDUAL`). Accepted relationships are `FRIEND`, `FAMILY_FRIEND`, `RELATIVES`, and `CORE_FAMILY`.
2. The URL opens the envelope screen. “Abrir invitación” reveals the phone PIN form. Opening the shared link inside WhatsApp is a product preference. The page is a normal website with static Open Graph preview metadata.
3. The browser sends `POST /api/auth` with `{token, pin}`. Node verifies the token and the last four digits, with in-memory failure limiting keyed by socket address and token. Failed authentication returns a generic message and logs the time, reason, and a short fingerprint when a token was provided.
4. On success, Node issues the signed, two-hour HttpOnly guest session cookie and returns the guest name, companion limit, invitation type, and whether an RSVP exists. The page opens the envelope, renders the personalized greeting, and shows companion options for eligible guests. Guest table and relationship fields stay out of the auth response.

The frontend requests the event details after PIN login. Both `/api/event` and the calendar download at `/api/event/calendar` require a valid guest session.

## RSVP and group QR

- `POST /api/rsvp` takes `{attendance, companions}`. The server resolves guest identity from the signed cookie and validates the exact attendance value (`Sí, asistiré` or `No podré asistir`) and integer companion count. Omitted companions default to zero. Individual passes and declines require zero companions. Shared passes allow up to the guest’s configured limit.
- Both storage modes save at most one RSVP per full SHA-256 token fingerprint. A duplicate returns HTTP 409. The stored record includes guest name, attendance, companions, and submission time.
- An affirmative RSVP returns a PNG data URL for one group QR. Its payload is `/host/check-in?ticket=<64-character SHA-256 fingerprint>` on the configured public origin when available. Declines receive no QR. On subsequent guest authentication, any existing RSVP makes the form read-only, and affirmative RSVPs receive the QR again.

## Event check-in

1. The hostess opens the group QR using the phone camera. The page reads the fingerprint from `ticket`, checks `GET /api/host/session`, and prompts for the shared access code if needed. `POST /api/host/login` sets a separate signed, eight-hour HttpOnly cookie. `POST /api/host/logout` clears it. Login failures are limited in memory by socket address.
2. With a valid host session, `POST /api/host/ticket` sends `{token_fingerprint}`, looks up the RSVP, records a zero-person `scan`, and returns the updated ticket. Reloading and successfully looking up the ticket adds another scan. Opening the page or authenticating alone does not admit anyone.
3. The hostess enters a headcount and calls `POST /api/host/check-in` with `{token_fingerprint, action, people_count}`. An `entry` counts people arriving for the first time. Multiple partial entries are allowed up to the authorized party size, which is one guest plus confirmed companions for an affirmative RSVP. A `reentry` requires explicit operator confirmation in the UI and a previous entry. Each reentry request is capped at the cumulative first-entry headcount and leaves the remaining first-entry allowance unchanged.
4. The returned ticket contains guest name, attendance, companions, authorized and remaining places, cumulative first-entry and reentry headcounts, scan count, and the ten latest events. Reentry totals count people per recorded movement. There are no exit events or individual identities within a group, so these totals cannot determine current occupancy. Node adds `ticket.relationship` and `ticket.table` from the current guest roster before returning a ticket to the hostess. Existing RSVPs and check-in records require no migration. If the roster entry is missing or its table is blank, the panel shows a fallback for the unavailable field.

## Storage and configuration

| Data | Local files in `api/data/` | With Apps Script enabled |
| --- | --- | --- |
| Guest roster and PIN verification | `guests.json` | Private `Guests` sheet in production |
| RSVP | `rsvps.json`, keyed by token fingerprint | `RSVP` sheet |
| Authentication failures | `auth-failures.jsonl` | `Events` sheet |
| Check-in history | `checkin-events.json`, array of scan, entry, and reentry records | `CheckInEvents` sheet |

Set both `GAS_RSVP_URL` and `GAS_RSVP_SECRET` to enable the server-to-server adapter. Node sends authenticated POST actions such as `get_rsvp`, `save_rsvp`, `record_checkin_event`, and `log_event`. The raw guest token and PIN remain on the browser-to-Node side. Local RSVP and check-in writes use a per-process queue and atomic file replacement. Apps Script uses a script lock for RSVP and check-in mutations. When changing a rule or ticket field, check both implementations and the adapter contract.

See the [root README](README.md) for startup and the [Apps Script README](gas/rsvp/README.md) for deployment and secrets. Node defaults to port 8000. Use `PUBLIC_BASE_URL` for canonical QR links and `HOST_ACCESS_CODE` to enable host login. Production requires a configured `SESSION_SECRET`; without a configured host code, the host login route returns HTTP 503. Keep real roster data, raw tokens, and secrets out of examples.

## Verification and future scope

Run `npm test` for [the Node integration suite](tests/invitation-api.test.js). It uses synthetic guests, temporary files, and loopback HTTP servers. It covers authentication, RSVP validation and duplicates, QR eligibility, check-in and reentry rules, private-file isolation, and the Apps Script adapter against a simulated endpoint. Live Google Sheets and WhatsApp behavior require separate verification.

The planned host manager would add guest creation, editing, and deletion plus event settings such as venue, date, time, and host. A possible later editor would manage invitation appearance, including colors, backgrounds, hero media, and music. Today the production roster is spreadsheet-managed and the invitation content and presentation are defined in the active HTML.
