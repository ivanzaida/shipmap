import { webhookUrlProblem } from './webhook-url';

const strict = { allowPrivateTargets: false, allowInsecureHttp: false };

describe('webhookUrlProblem', () => {
  it('accepts public https URLs', () => {
    expect(webhookUrlProblem('https://hooks.example.com/shipmap?x=1', strict)).toBeNull();
    expect(webhookUrlProblem('https://8.8.8.8/hook', strict)).toBeNull();
  });

  it('refuses http, credentials, fragments and non-URLs', () => {
    expect(webhookUrlProblem('http://hooks.example.com', strict)).toBe('must use https');
    expect(webhookUrlProblem('ftp://hooks.example.com', strict)).toBe('must use https');
    expect(webhookUrlProblem('https://user:pass@hooks.example.com', strict)).toBe(
      'must not contain credentials',
    );
    expect(webhookUrlProblem('https://hooks.example.com/#x', strict)).toBe(
      'must not contain a fragment',
    );
    expect(webhookUrlProblem('hooks.example.com', strict)).toBe('must be an absolute URL');
  });

  it('refuses local and private targets unless allowed', () => {
    for (const url of [
      'https://localhost/hook',
      'https://api.localhost/hook',
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/hook',
      'https://[fd00::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
    ]) {
      expect(webhookUrlProblem(url, strict)).toBe(
        'must not point to a loopback, private or link-local address',
      );
      expect(webhookUrlProblem(url, { ...strict, allowPrivateTargets: true })).toBeNull();
    }
  });

  it('allows plain http only when configured', () => {
    expect(
      webhookUrlProblem('http://hooks.example.com', { ...strict, allowInsecureHttp: true }),
    ).toBeNull();
  });
});
