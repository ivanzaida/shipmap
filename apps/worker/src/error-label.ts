/**
 * A loggable label for a failure: the error's name and code (ECONNREFUSED,
 * a PostgreSQL SQLSTATE, ...). Never the message, which can carry hosts,
 * addresses or query values. Duck-typed: errors from Node internals are not
 * always instances of this realm's Error.
 */
export function errorLabel(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return 'unknown';
  }
  const name = 'name' in error && typeof error.name === 'string' ? error.name : 'Error';
  const code = 'code' in error && typeof error.code === 'string' ? error.code : null;
  return code ? `${name} ${code}` : name;
}
