# Batch Verification Guide

This guide describes the batch credential-verification API exposed by the QuorumCredit server.

## Lifecycle

1. Submit a batch containing the credential identifiers to verify.
2. Persist the returned batch ID; use it for all subsequent requests.
3. Poll the batch progress endpoint rather than repeatedly submitting the same work.
4. Fetch the completed results and handle each credential independently. A batch may contain both successful and failed verifications.
5. Retry only failed credentials in a new batch.

## Endpoints

The server exposes batch operations under the `/batch-verification` route family:

- Create a verification batch.
- Query a borrower's available batches.
- Read batch progress.
- Retrieve batch results.

Consult the server route implementation and the OpenAPI specification for the authoritative request and response schemas. Do not assume a batch ID remains available indefinitely; expired batches should be recreated when the underlying credentials are still eligible for verification.

## Error handling

- **400** — correct malformed input or missing required fields before retrying.
- **404** — verify the batch ID and whether the batch has expired.
- **429** — back off with jitter and reduce polling frequency.
- **5xx** — retry safe reads with bounded exponential backoff; avoid blindly resubmitting a batch-creation request.

For the general retry patterns and partial-failure guidance, see the [API Error Handling Guide](./API_ERROR_HANDLING_GUIDE.md).
