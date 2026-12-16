import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import {
  CreateIncomingWebhookRequestSchema,
  UpdateIncomingWebhookRequestSchema,
  type IncomingWebhook,
  type IncomingWebhookCallResponse,
  type IncomingWebhookTokenResponse,
} from '@shipmap/contracts';
import type { Request } from 'express';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { Public } from '../common/public.decorator';
import { getRequestContext } from '../common/request-context';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { IncomingWebhooksService } from './incoming-webhooks.service';

@Controller()
export class IncomingWebhooksController {
  constructor(private readonly incoming: IncomingWebhooksService) {}

  @Get('applications/:appId/incoming-webhooks')
  list(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
  ): Promise<IncomingWebhook[]> {
    return this.incoming.list(actor, appId);
  }

  @Post('applications/:appId/incoming-webhooks')
  create(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<IncomingWebhookTokenResponse> {
    return this.incoming.create(actor, appId, parseInput(CreateIncomingWebhookRequestSchema, body));
  }

  @Patch('incoming-webhooks/:webhookId')
  update(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
    @Body() body: unknown,
  ): Promise<IncomingWebhook> {
    return this.incoming.update(
      actor,
      webhookId,
      parseInput(UpdateIncomingWebhookRequestSchema, body),
    );
  }

  @Delete('incoming-webhooks/:webhookId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
  ): Promise<void> {
    await this.incoming.remove(actor, webhookId);
  }

  @Post('incoming-webhooks/:webhookId/rotate-token')
  @HttpCode(HttpStatus.OK)
  rotateToken(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
  ): Promise<IncomingWebhookTokenResponse> {
    return this.incoming.rotateToken(actor, webhookId);
  }

  /** Called by the outside tool. The body arrives raw and is never stored. */
  @Public()
  @Post('hooks/in/:token')
  @HttpCode(HttpStatus.OK)
  call(
    @Param('token') token: string,
    @Req() request: Request,
  ): Promise<IncomingWebhookCallResponse> {
    const body: unknown = request.body;
    const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    return this.incoming.call(
      token,
      raw,
      (name) => request.header(name),
      getRequestContext(request).requestId,
    );
  }
}
