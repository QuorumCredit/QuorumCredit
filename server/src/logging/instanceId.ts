/**
 * Identifier for this server process, attached to log entries so output from
 * different replicas can be told apart. Uses INSTANCE_ID when set; otherwise a
 * random id is generated once per process and reused for the process lifetime.
 */
let cached: string | undefined;

export function getInstanceId(): string {
  if (cached === undefined) {
    const fromEnv = process.env.INSTANCE_ID;
    cached = fromEnv && fromEnv.length > 0
      ? fromEnv
      : `inst-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return cached;
}
