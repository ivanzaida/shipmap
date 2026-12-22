import { QueryFailedError } from 'typeorm';
import { errorLabel } from './error-label';

describe('errorLabel', () => {
  it('names the error and its code, never its message', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), {
      code: 'ECONNREFUSED',
    });
    expect(errorLabel(refused)).toBe('Error ECONNREFUSED');
    expect(errorLabel(new Error('password authentication failed for user "shipmap"'))).toBe(
      'Error',
    );
    expect(errorLabel('text')).toBe('unknown');
    expect(errorLabel(null)).toBe('unknown');
  });

  it('takes the code from the driver error a query failure wraps', () => {
    const driver = Object.assign(new Error('relation "secret_table" does not exist'), {
      code: '42P01',
    });
    const failed = new QueryFailedError('SELECT 1', [], driver);
    expect(errorLabel(failed)).toBe('QueryFailedError 42P01');
    expect(errorLabel(failed)).not.toContain('secret_table');
  });

  it('shows a lost database connection, which has no code (Linux)', () => {
    const failed = new QueryFailedError(
      'SELECT 1',
      [],
      new Error('Connection terminated unexpectedly'),
    );
    expect(errorLabel(failed)).toBe('QueryFailedError (Connection terminated unexpectedly)');
    expect(errorLabel(new Error('Connection terminated'))).toBe('Error (Connection terminated)');
    // Any other message without a code stays out of the log.
    const other = new QueryFailedError('SELECT 1', [], new Error('host db.internal is down'));
    expect(errorLabel(other)).toBe('QueryFailedError');
  });
});
