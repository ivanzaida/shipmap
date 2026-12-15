import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  CreateApplicationRequestSchema,
  CreateChannelRequestSchema,
  PageQuerySchema,
  UpdateApplicationRequestSchema,
  UpdateChannelRequestSchema,
  type Application,
  type Channel,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { ApplicationsService } from './applications.service';

@Controller()
export class ApplicationsController {
  constructor(private readonly applications: ApplicationsService) {}

  @Get('organizations/:orgId/applications')
  list(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Query() query: unknown,
  ): Promise<Page<Application>> {
    return this.applications.list(actor, orgId, parseInput(PageQuerySchema, query));
  }

  @Post('organizations/:orgId/applications')
  create(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Body() body: unknown,
  ): Promise<Application> {
    return this.applications.create(actor, orgId, parseInput(CreateApplicationRequestSchema, body));
  }

  @Get('applications/:appId')
  get(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
  ): Promise<Application> {
    return this.applications.get(actor, appId);
  }

  @Patch('applications/:appId')
  update(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<Application> {
    return this.applications.update(actor, appId, parseInput(UpdateApplicationRequestSchema, body));
  }

  @Get('applications/:appId/channels')
  listChannels(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<Page<Channel>> {
    return this.applications.listChannels(actor, appId, parseInput(PageQuerySchema, query));
  }

  @Post('applications/:appId/channels')
  createChannel(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<Channel> {
    return this.applications.createChannel(
      actor,
      appId,
      parseInput(CreateChannelRequestSchema, body),
    );
  }

  @Patch('channels/:channelId')
  updateChannel(
    @CurrentActor() actor: Actor,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Body() body: unknown,
  ): Promise<Channel> {
    return this.applications.updateChannel(
      actor,
      channelId,
      parseInput(UpdateChannelRequestSchema, body),
    );
  }

  @Get('channels/:channelId')
  getChannel(
    @CurrentActor() actor: Actor,
    @Param('channelId', uuidParam('channelId')) channelId: string,
  ): Promise<Channel> {
    return this.applications.getChannel(actor, channelId);
  }
}
