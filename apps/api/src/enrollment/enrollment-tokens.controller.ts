import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import {
  CreateEnrollmentTokenRequestSchema,
  EnrollmentTokenQuerySchema,
  type CreateEnrollmentTokenResponse,
  type EnrollmentToken,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { EnrollmentTokensService } from './enrollment-tokens.service';

/** Enrollment tokens for private channels (ADR 0016); user sessions with credentials.manage. */
@Controller()
export class EnrollmentTokensController {
  constructor(private readonly tokens: EnrollmentTokensService) {}

  @Get('applications/:appId/enrollment-tokens')
  list(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<Page<EnrollmentToken>> {
    return this.tokens.list(actor, appId, parseInput(EnrollmentTokenQuerySchema, query));
  }

  @Post('channels/:channelId/enrollment-tokens')
  create(
    @CurrentActor() actor: Actor,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Body() body: unknown,
  ): Promise<CreateEnrollmentTokenResponse> {
    return this.tokens.create(
      actor,
      channelId,
      parseInput(CreateEnrollmentTokenRequestSchema, body),
    );
  }

  @Post('enrollment-tokens/:tokenId/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @CurrentActor() actor: Actor,
    @Param('tokenId', uuidParam('tokenId')) tokenId: string,
  ): Promise<EnrollmentToken> {
    return this.tokens.revoke(actor, tokenId);
  }
}
