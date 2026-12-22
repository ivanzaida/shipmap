/**
 * Messages the PostgreSQL driver uses for a lost connection. They carry no
 * hosts, addresses or values, so they may be logged as they are; every other
 * message stays out of the log.
 */
const SAFE_MESSAGES = new Set([
  'Connection terminated',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
]);

const field = (value: object, key: string): unknown =>
  key in value ? Reflect.get(value, key) : undefined;

/**
 * A loggable label for a failure: the error's name and code (ECONNREFUSED,
 * a PostgreSQL SQLSTATE, ...), taken from the driver error a TypeORM
 * `QueryFailedError` wraps when the wrapper has none, or else a known
 * connection-loss message. Never any other message, which can carry hosts,
 * addresses or query values. Duck-typed: errors from Node internals are not
 * always instances of this realm's Error.
 */
export function errorLabel(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return 'unknown';
  }
  const name = field(error, 'name');
  const label = typeof name === 'string' ? name : 'Error';
  const inner = field(error, 'driverError');
  const sources = typeof inner === 'object' && inner !== null ? [error, inner] : [error];
  for (const source of sources) {
    const code = field(source, 'code');
    if (typeof code === 'string' && code !== '') {
      return `${label} ${code}`;
    }
  }
  for (const source of sources) {
    const message = field(source, 'message');
    if (typeof message === 'string' && SAFE_MESSAGES.has(message)) {
      return `${label} (${message})`;
    }
  }
  return label;
}
