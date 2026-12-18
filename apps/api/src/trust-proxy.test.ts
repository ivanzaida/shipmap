import { Controller, Get, Req, type INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import request from 'supertest';
import { configureApp } from './app.setup';
import type { TrustProxy } from './config/env';

@Controller('ip')
class IpController {
  @Get()
  ip(@Req() req: Request): { ip: string | undefined } {
    return { ip: req.ip };
  }
}

/** The address per-IP limits see, for a request through `forwardedFor`. */
async function seenIp(trustProxy: TrustProxy, forwardedFor: string): Promise<string | undefined> {
  const moduleRef = await Test.createTestingModule({ controllers: [IpController] }).compile();
  const app: INestApplication = moduleRef.createNestApplication<NestExpressApplication>({
    bodyParser: false,
  });
  configureApp(app, { CORS_ORIGINS: [], TRUST_PROXY: trustProxy });
  await app.init();
  try {
    const response = await request(app.getHttpServer())
      .get('/v1/ip')
      .set('X-Forwarded-For', forwardedFor)
      .expect(200);
    return (response.body as { ip?: string }).ip;
  } finally {
    await app.close();
  }
}

describe('client address behind a reverse proxy (TRUST_PROXY)', () => {
  it('ignores X-Forwarded-For by default, so a client cannot pick its address', async () => {
    const ip = await seenIp(false, '203.0.113.9');
    expect(ip).not.toBe('203.0.113.9');
    expect(ip).toMatch(/127\.0\.0\.1|::1/);
  });

  it('takes the client address from a trusted proxy', async () => {
    // The test request comes from loopback, standing in for the proxy.
    expect(await seenIp(['loopback'], '203.0.113.9')).toBe('203.0.113.9');
    expect(await seenIp(1, '198.51.100.4, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('does not let a client prepend addresses past the trusted hops', async () => {
    // A spoofed leftmost entry is ignored: with one trusted hop the client is
    // the address the proxy appended last.
    expect(await seenIp(1, '10.9.9.9, 203.0.113.9')).toBe('203.0.113.9');
    expect(await seenIp(['loopback'], '10.9.9.9, 203.0.113.9')).toBe('203.0.113.9');
  });
});
