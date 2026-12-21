# Audit Reports Guide

This guide covers the audit-report generation and retrieval workflow provided by the QuorumCredit server.

## Report lifecycle

1. Request a report for the supported subject and reporting period.
2. Store the report identifier returned by the server.
3. Retrieve the report using that identifier and the requested output format.
4. Use the report-history endpoint to discover reports available to the authenticated owner.
5. Treat missing or expired reports as unavailable and generate a new report when appropriate.

## Endpoints

Audit-report operations are exposed under the `/audit-report` route family, including report generation, retrieval, and history. The exact payload schemas and supported formats are defined by the server routes and the repository's OpenAPI specification; consult those sources before integrating.

## Operational guidance

- Keep report identifiers associated with the account that generated them.
- Handle **404** responses by checking the identifier and report history.
- Apply bounded retries to transient **5xx** failures.
- Do not expose report contents or identifiers to users who are not authorized to access them.
- Confirm retention behavior against the active server configuration rather than assuming a report is permanent.

See the [API Error Handling Guide](./API_ERROR_HANDLING_GUIDE.md) for retry and recovery patterns.
