/** Returns the violated constraint name for a PostgreSQL unique violation. */
export function uniqueViolation(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const driverError: unknown = 'driverError' in error ? error.driverError : error;
  if (
    typeof driverError === 'object' &&
    driverError !== null &&
    'code' in driverError &&
    driverError.code === '23505' &&
    'constraint' in driverError &&
    typeof driverError.constraint === 'string'
  ) {
    return driverError.constraint;
  }
  return null;
}
