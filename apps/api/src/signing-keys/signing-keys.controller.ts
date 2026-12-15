import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  CreateSigningKeyRequestSchema,
  PageQuerySchema,
  type Page,
  type SigningKey,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { SigningKeysService } from './signing-keys.service';

@Controller()
export class SigningKeysController {
  constructor(private readonly signingKeys: SigningKeysService) {}

  @Get('applications/:appId/signing-keys')
  list(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<Page<SigningKey>> {
    return this.signingKeys.list(actor, appId, parseInput(PageQuerySchema, query));
  }

  @Post('applications/:appId/signing-keys')
  create(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<SigningKey> {
    return this.signingKeys.create(actor, appId, parseInput(CreateSigningKeyRequestSchema, body));
  }

  @Post('signing-keys/:signingKeyId/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @CurrentActor() actor: Actor,
    @Param('signingKeyId', uuidParam('signingKeyId')) signingKeyId: string,
  ): Promise<SigningKey> {
    return this.signingKeys.revoke(actor, signingKeyId);
  }
}
