# RSVP storage with Google Apps Script

The browser continues to call the Node API. When Apps Script storage is enabled,
Node forwards RSVP lookups and writes to this Apps Script web app server-to-server;
the shared secret is never sent to the browser. With the Apps Script settings
unset, Node keeps using the local `api/data/rsvps.json` file.

## Configure Apps Script

1. Create a standalone Apps Script project and copy `Code.gs` into it.
2. Create or choose a Google spreadsheet. The script creates `RSVP`, `Events`,
   and `CheckInEvents` tabs with their required columns when a tab is missing
   or empty.
3. In **Project Settings > Script Properties**, add:
   - `RSVP_SPREADSHEET_ID`: the spreadsheet ID.
   - `RSVP_SHARED_SECRET`: a randomly generated secret with 32–256 characters.
   - `GUEST_SPREADSHEET_ID`: the ID of a separate private spreadsheet for the guest roster.
4. In the roster spreadsheet, create a tab named `Guests` with these columns in order:

   ```text
   token,guest,max_companions,relationship,table,last4_phone,type,encrypted_phone,active_devices,token_version,invitation_url
   ```

   Set the token and PIN columns to **Plain text** before pasting. Enter companion
   counts as numbers, including zero. Keep invitation tokens stable when editing a
   guest, since RSVP and check-in records are keyed by their fingerprints.
   Give the Apps Script deployment account access to both spreadsheets.
5. Deploy as a **Web app**, executing as the spreadsheet owner. Allow access to
   anyone; the endpoint requires the shared secret on every request.
6. Copy the deployed `/exec` URL. Do not put the shared secret in the URL or in
   client-side code.

The endpoint supports authenticated `POST` requests with these actions:

- `get_guests`: reads the private roster for server-side authentication.
- `has_rsvp`: checks whether a SHA-256 token fingerprint has already confirmed.
- `get_rsvp`: returns an existing RSVP to the authenticated Node server.
- `save_rsvp`: appends a validated RSVP once; repeated submissions are reported
  as duplicates.
- `record_checkin_event`: records a QR scan, first entry, or manually approved
  reentry in `CheckInEvents`, enforcing the RSVP's maximum group size for first
  entries. Exit events are not tracked, so the hostess panel does not claim to
  know how many people are currently inside.
- `log_event`: appends authentication failures to the `Events` tab, storing
  only the timestamp, a short token fingerprint, and failure reason.

RSVP writes include the token fingerprint, guest name, attendance, companion
count, and timestamp. The RSVP and check-in requests use fingerprints. The separate roster action
returns original tokens and PINs to the authenticated Node server.

## Configure Node

Set both environment variables on the Node server:

- `GAS_RSVP_URL`: the deployed Apps Script `/exec` URL.
- `GAS_RSVP_SECRET`: the same secret stored in Script Properties.
- `SESSION_SECRET`: a separate random secret with at least 32 characters, used
  to sign stateless HttpOnly session cookies across Node instances.
- `HOST_ACCESS_CODE`: a shared team code with 12–256 characters for the hostess
  panel. The Node API rate-limits failed login attempts and never sends this
  code to Apps Script.
- `PUBLIC_BASE_URL`: the canonical public invitation origin (for example,
  `https://invitacion.example.com`), used to generate QR links. In development,
  the request origin is used when this is unset.

The guest's QR contains only the check-in URL and token fingerprint, not their
name or companion count. A valid hostess session is required to retrieve or
update the RSVP. The guest can reopen the invitation independently; a confirmed
attendee sees the group QR again in read-only mode.

For local development, leave the Google settings unset to use files under
`api/data/`. Setting only one Google setting is an error. In production, both GAS settings are required. Node loads the roster before
listening and refreshes it about once per minute. A failed refresh retains the
last valid in-memory roster. `SESSION_SECRET` and `HOST_ACCESS_CODE` must be configured. The Node process
serves the invitation and API from the same origin, binds to `0.0.0.0`, and uses
the host-provided `PORT`. Set `NODE_ENV=production` and deploy it to a publicly
reachable HTTPS host; Apps Script stores RSVP and check-in records.

## Deploy with GitHub Actions

Enable the Apps Script API in the deploying Google account and authenticate
with `clasp login` as the owner of the existing Web App deployment. In GitHub
Actions, `CLASPRC_JSON` (secret) and the per-environment repository variables
(`GAS_SCRIPT_ID_PROD`, `GAS_SCRIPT_ID_PREVIEW`, `GAS_SCRIPT_ID_DEV` and
`GAS_DEPLOYMENT_ID_PROD`, `GAS_DEPLOYMENT_ID_PREVIEW`, `GAS_DEPLOYMENT_ID_DEV`)
are synced from Infisical Cloud by `infra/github.tf`. Each script ID comes from
Project Settings and each deployment ID comes from Manage deployments for that
environment's `/exec` endpoint.

The workflow pushes the source and manifest in this directory across the
`production`, `preview`, and `development` matrix, generating `.clasp.json`
dynamically per environment and updating each existing deployment. Bring any
additional files or manifest settings from the editor into this directory
before the first run. The workflow leaves the spreadsheet contents and Script
Properties in Google. It runs for matching pushes to `main` and supports manual
dispatch.
