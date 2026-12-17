import { Controller, Get } from '@nestjs/common';
import type { InstanceInfo } from '@shipmap/contracts';
import { Public } from '../common/public.decorator';
import { MailService } from './mail.service';

/** What a signed-out dashboard may know about this server, and nothing more. */
@Public()
@Controller('instance')
export class InstanceController {
  constructor(private readonly mail: MailService) {}

  @Get()
  info(): InstanceInfo {
    return { emailEnabled: this.mail.enabled };
  }
}
