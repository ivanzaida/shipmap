import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createWebhookSender } from './webhook-sender';

describe('createWebhookSender', () => {
  let server: Server;
  let port: number;
  const received: { headers: IncomingMessage['headers']; body: string }[] = [];
  let respond: (req: IncomingMessage, res: import('node:http').ServerResponse) => void;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        respond(req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    received.length = 0;
    respond = (_req, res) => res.writeHead(204).end();
  });

  const request = (url: string) => ({
    url,
    body: '{"type":"webhook.ping"}',
    headers: { 'content-type': 'application/json', 'shipmap-event': 'webhook.ping' },
  });
  const open = { allowPrivateTargets: true, allowInsecureHttp: true };

  it('posts the body and headers and returns the status', async () => {
    const send = createWebhookSender(open);
    expect(await send(request(`http://127.0.0.1:${port}/hook`))).toEqual({ status: 204 });
    expect(received[0]?.body).toBe('{"type":"webhook.ping"}');
    expect(received[0]?.headers['shipmap-event']).toBe('webhook.ping');
  });

  it('refuses loopback targets by literal address and by DNS answer', async () => {
    const send = createWebhookSender({ allowPrivateTargets: false, allowInsecureHttp: true });
    expect(await send(request(`http://127.0.0.1:${port}/hook`))).toEqual({ error: 'EBLOCKED' });
    expect(await send(request(`http://localhost:${port}/hook`))).toEqual({ error: 'EBLOCKED' });
    expect(received).toHaveLength(0);
  });

  it('refuses plain http unless allowed', async () => {
    const send = createWebhookSender({ allowPrivateTargets: true, allowInsecureHttp: false });
    expect(await send(request(`http://127.0.0.1:${port}/hook`))).toEqual({
      error: 'scheme_not_allowed',
    });
    expect(received).toHaveLength(0);
  });

  it('does not follow redirects', async () => {
    respond = (_req, res) => res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
    const send = createWebhookSender(open);
    expect(await send(request(`http://127.0.0.1:${port}/hook`))).toEqual({ status: 302 });
    expect(received).toHaveLength(1);
  });

  it('gives up on a target that does not answer in time', async () => {
    respond = () => undefined;
    const send = createWebhookSender({ ...open, timeoutMs: 200 });
    expect(await send(request(`http://127.0.0.1:${port}/slow`))).toEqual({ error: 'ETIMEDOUT' });
  });
});
