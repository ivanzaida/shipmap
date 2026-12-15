import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  CreateApiKeyRequestSchema,
  PageQuerySchema,
  type ApiKey,
  type CreateApiKeyResponse,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { ApiKeysService } from './api-keys.service';

@Controller()
export class ApiKeysController {
  constructor(private readonly apiKeys: ApiKeysService) {}

  @Get('applications/:appId/api-keys')
  list(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<Page<ApiKey>> {
    return this.apiKeys.list(actor, appId, parseInput(PageQuerySchema, query));
  }

  @Post('applications/:appId/api-keys')
  create(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<CreateApiKeyResponse> {
    return this.apiKeys.create(actor, appId, parseInput(CreateApiKeyRequestSchema, body));
  }

  @Post('api-keys/:apiKeyId/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @CurrentActor() actor: Actor,
    @Param('apiKeyId', uuidParam('apiKeyId')) apiKeyId: string,
  ): Promise<ApiKey> {
    return this.apiKeys.revoke(actor, apiKeyId);
  }
}
