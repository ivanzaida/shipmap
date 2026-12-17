import { smtpOptions } from './mail-sender';

describe('smtpOptions', () => {
  it('requires STARTTLS on smtp:// and decodes credentials', () => {
    expect(smtpOptions('smtp://ci%40acme:p%40ss@mail.example.test', false)).toMatchObject({
      host: 'mail.example.test',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'ci@acme', pass: 'p@ss' },
    });
  });

  it('uses implicit TLS on smtps:// with its default port', () => {
    expect(smtpOptions('smtps://mail.example.test', false)).toMatchObject({
      port: 465,
      secure: true,
      requireTLS: false,
    });
    expect(smtpOptions('smtps://mail.example.test', false).auth).toBeUndefined();
  });

  it('allows plain smtp only when insecure delivery is enabled', () => {
    expect(smtpOptions('smtp://localhost:1025', true)).toMatchObject({
      port: 1025,
      requireTLS: false,
    });
  });

  it('rejects other schemes', () => {
    expect(() => smtpOptions('https://mail.example.test', false)).toThrow('SMTP_URL');
  });
});
