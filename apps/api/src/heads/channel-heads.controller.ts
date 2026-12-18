import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  DeleteConfirmationQuerySchema,
  PageQuerySchema,
  PutChannelHeadRequestSchema,
  SlugSchema,
  type ChannelHead,
  type ChannelHeadStatus,
  type HeadDraft,
  type Page,
} from '@shipmap/contracts';
import { CurrentCaller, type Caller } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { ChannelHeadsService } from './channel-heads.service';

/**
 * Signed channel heads (ADR 0021). Users and CI API keys of the application:
 * reading needs `releases.read`, the draft and uploads `releases.publish`.
 */
@Controller('applications/:appId/channels/:slug')
export class ChannelHeadsController {
  constructor(private readonly heads: ChannelHeadsService) {}

  @Get('head')
  status(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Param('slug') slug: string,
  ): Promise<ChannelHeadStatus> {
    return this.heads.status(caller, appId, parseInput(SlugSchema, slug));
  }

  @Get('heads')
  history(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Param('slug') slug: string,
    @Query() query: unknown,
  ): Promise<Page<ChannelHead>> {
    return this.heads.history(
      caller,
      appId,
      parseInput(SlugSchema, slug),
      parseInput(PageQuerySchema, query),
    );
  }

  @Get('head-draft')
  draft(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Param('slug') slug: string,
  ): Promise<HeadDraft> {
    return this.heads.draft(caller, appId, parseInput(SlugSchema, slug));
  }

  /** Owner/admin recovery for a jammed sequence (ADR 0021); `?confirm=<slug>`. */
  @Post('head/reset-sequence')
  @HttpCode(HttpStatus.OK)
  resetSequence(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Param('slug') slug: string,
    @Query() query: unknown,
  ): Promise<ChannelHeadStatus> {
    const { confirm } = parseInput(DeleteConfirmationQuerySchema, query);
    return this.heads.resetSequence(caller, appId, parseInput(SlugSchema, slug), confirm);
  }

  @Put('head')
  put(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Param('slug') slug: string,
    @Body() body: unknown,
  ): Promise<ChannelHead> {
    return this.heads.put(
      caller,
      appId,
      parseInput(SlugSchema, slug),
      parseInput(PutChannelHeadRequestSchema, body),
    );
  }
}
