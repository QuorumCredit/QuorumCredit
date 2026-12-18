# QuorumCredit Dashboard

React + Vite admin dashboard for live loan status, protocol analytics and
credential analytics.

## Development

```bash
npm ci
npm start          # dev server
npm test           # vitest
npm run check:locales
```

## Configuration

The dashboard reads its configuration from Vite environment variables. Set
them in a `.env.local` file in this directory or in the build environment.

| Variable | Required | Description |
| --- | --- | --- |
| `VITE_WS_URL` | **Yes in production** | URL of the QuorumCredit event server (WebSocket / Socket.IO). In development it defaults to `http://localhost:3000`. A production build without it shows a configuration error and does not connect to localhost (#2306). |
| `VITE_BORROWER` | No | Borrower address to filter loans for. |
| `VITE_API_KEY` | No | API key sent when subscribing to the event server. |
| `VITE_API_BASE_URL` | No | Base URL of the REST API that serves `/analytics/credentials/:holderId`. Defaults to same-origin. |
| `VITE_ERROR_REPORT_URL` | No | Endpoint that receives sanitized error reports in production builds. When unset, production errors are not sent anywhere. Component stacks are never included (#2307). |

Example:

```bash
VITE_WS_URL=https://events.example.org npm run build
```
