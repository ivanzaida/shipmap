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
  Query,
} from '@nestjs/common';
import {
  CreateWebhookRequestSchema,
  PageQuerySchema,
  UpdateWebhookRequestSchema,
  type Page,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookSecretResponse,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { WebhooksService } from './webhooks.service';

@Controller()
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get('applications/:appId/webhooks')
  list(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
  ): Promise<WebhookEndpoint[]> {
    return this.webhooks.list(actor, appId);
  }

  @Post('applications/:appId/webhooks')
  create(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<WebhookSecretResponse> {
    return this.webhooks.create(actor, appId, parseInput(CreateWebhookRequestSchema, body));
  }

  @Patch('webhooks/:webhookId')
  update(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
    @Body() body: unknown,
  ): Promise<WebhookEndpoint> {
    return this.webhooks.update(actor, webhookId, parseInput(UpdateWebhookRequestSchema, body));
  }

  @Delete('webhooks/:webhookId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
  ): Promise<void> {
    await this.webhooks.remove(actor, webhookId);
  }

  @Post('webhooks/:webhookId/rotate-secret')
  @HttpCode(HttpStatus.OK)
  rotateSecret(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
  ): Promise<WebhookSecretResponse> {
    return this.webhooks.rotateSecret(actor, webhookId);
  }

  @Get('webhooks/:webhookId/deliveries')
  deliveries(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
    @Query() query: unknown,
  ): Promise<Page<WebhookDelivery>> {
    return this.webhooks.deliveries(actor, webhookId, parseInput(PageQuerySchema, query));
  }

  @Post('webhooks/:webhookId/ping')
  @HttpCode(HttpStatus.ACCEPTED)
  ping(
    @CurrentActor() actor: Actor,
    @Param('webhookId', uuidParam('webhookId')) webhookId: string,
  ): Promise<WebhookDelivery> {
    return this.webhooks.ping(actor, webhookId);
  }
}
