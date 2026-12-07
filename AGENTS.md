# Repository Guidelines

Read [Project Context](PROJECT_CONTEXT.md) for the active invitation, RSVP, and check-in flows, storage contracts, and planned features.

## Project Structure

- `frontend/app/` contains the active invitation (`index-canva.html`) and host check-in page (`host-check-in.html`). Shared media lives under `frontend/assets/`, and earlier prototypes live under `frontend/archive/`.
- `api/server.js` serves the pages and handles HTTP requests. Guest authentication and signed sessions live in `api/auth/`, and RSVP storage adapters live in `api/rsvp/`.
- `gas/rsvp/` contains the Google Apps Script endpoint and setup instructions. `api/data/` holds private guest data and local RSVP, authentication, and check-in records.
- `tests/` contains API and storage integration tests.

## Development Commands

- `npm ci` installs dependencies from the lockfile.
- `npm start` starts the Node HTTP server. Open `/` for the active invitation and `/host/check-in` for the host page.
- `npm test` runs the suite with Node’s built-in test runner. The frontend is served directly from HTML files and requires no build step.

## Coding Style

Use two-space indentation, single quotes, and semicolons in server-side JavaScript. Follow the existing CommonJS style with `require()` and `module.exports`. Use camelCase for functions and variables and kebab-case for new filenames. Match the surrounding HTML and Apps Script style. The project defines no lint or format script.

## Testing

Use `node:test` and `node:assert/strict`. Name test files `*.test.js` and describe the expected behavior in each test name. Run `node --test tests/invitation-api.test.js` to target the integration suite. Use synthetic guest fixtures and temporary storage when testing authentication, RSVPs, or check-in. The project defines no coverage threshold.

## Commits and Pull Requests

Use short, imperative commit subjects such as “Fix duplicate RSVP updates.” In pull requests, describe the behavior change, report verification results, and link any related issue. Include screenshots for visible changes to the invitation or host check-in page. Keep real guest details, invitation tokens, and deployment secrets out of patches and screenshots.
