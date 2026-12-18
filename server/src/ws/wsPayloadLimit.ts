/**
 * Issue #2293: inbound WebSocket frame limits.
 *
 * The `ws` library defaults `maxPayload` to 100 MiB. With `perMessageDeflate` enabled,
 * that limit is checked against the inflated size, so a small compressed frame could
 * expand to a very large allocation before the JSON parser rejects it. Every server
 * therefore sets an explicit limit. Client frames on these sockets are small control
 * messages (subscribe, unsubscribe, ping, refresh_auth), so 64 KiB is generous.
 */
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 64 * 1024;

/** Resolve a configured payload limit, falling back to the default for unset or invalid values. */
export function resolveMaxPayloadBytes(configured: number | undefined): number {
  if (configured === undefined || !Number.isFinite(configured) || configured < 1) {
    return DEFAULT_WS_MAX_PAYLOAD_BYTES;
  }
  return Math.floor(configured);
}
