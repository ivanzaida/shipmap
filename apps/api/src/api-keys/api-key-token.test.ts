import { formatApiKeyToken, parseApiKeyToken } from './api-key-token';

describe('API key token format', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const secret = 'A'.repeat(43);

  it('round-trips the key id and secret', () => {
    const token = formatApiKeyToken(id, secret);
    expect(token).toBe(`shm_0f8fad5bd9cb469fa16570867728950e_${secret}`);
    expect(parseApiKeyToken(token)).toEqual({ id, secret });
  });

  it.each([
    '',
    'shm_',
    `shm_0F8FAD5BD9CB469FA16570867728950E_${secret}`,
    `shm_0f8fad5bd9cb469fa16570867728950e_${secret}x`,
    `xxx_0f8fad5bd9cb469fa16570867728950e_${secret}`,
    `Bearer shm_0f8fad5bd9cb469fa16570867728950e_${secret}`,
  ])('rejects malformed token %j', (token) => {
    expect(parseApiKeyToken(token)).toBeNull();
  });
});
