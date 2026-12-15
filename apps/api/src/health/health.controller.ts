import { Controller, Get, Header, HttpStatus, Res } from '@nestjs/common';
import type { LiveHealth, ReadyHealth } from '@shipmap/contracts';
import type { Response } from 'express';
import { Public } from '../common/public.decorator';
import { HealthService } from './health.service';

@Public()
@Controller()
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('healthz')
  @Header('Cache-Control', 'no-store')
  live(): LiveHealth {
    return this.healthService.live();
  }

  @Get('readyz')
  @Header('Cache-Control', 'no-store')
  async ready(@Res({ passthrough: true }) response: Response): Promise<ReadyHealth> {
    const result = await this.healthService.ready();
    if (result.status !== 'ok') {
      response.status(HttpStatus.SERVICE_UNAVAILABLE);
    }
    return result;
  }
}
