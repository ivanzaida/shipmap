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
  AdvanceRolloutRequestSchema,
  EditRolloutPolicyRequestSchema,
  EndRolloutRequestSchema,
  PageQuerySchema,
  StartRolloutRequestSchema,
  type ChannelDistribution,
  type Page,
  type Rollout,
  type RolloutDecision,
} from '@shipmap/contracts';
import { CurrentCaller, type Caller } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { RolloutsService } from './rollouts.service';

/** Manual rollout routes; users or CI API keys with `releases.*` scopes. */
@Controller()
export class RolloutsController {
  constructor(private readonly rollouts: RolloutsService) {}

  @Post('channels/:channelId/rollouts')
  start(
    @CurrentCaller() caller: Caller,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Body() body: unknown,
  ): Promise<Rollout> {
    return this.rollouts.start(caller, channelId, parseInput(StartRolloutRequestSchema, body));
  }

  @Get('channels/:channelId/rollouts')
  list(
    @CurrentCaller() caller: Caller,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Query() query: unknown,
  ): Promise<Page<Rollout>> {
    return this.rollouts.list(caller, channelId, parseInput(PageQuerySchema, query));
  }

  @Get('channels/:channelId/distribution')
  distribution(
    @CurrentCaller() caller: Caller,
    @Param('channelId', uuidParam('channelId')) channelId: string,
  ): Promise<ChannelDistribution> {
    return this.rollouts.distributionOf(caller, channelId);
  }

  @Post('channels/:channelId/releases/:releaseId/withdraw')
  @HttpCode(HttpStatus.NO_CONTENT)
  withdraw(
    @CurrentCaller() caller: Caller,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Param('releaseId', uuidParam('releaseId')) releaseId: string,
  ): Promise<void> {
    return this.rollouts.withdraw(caller, channelId, releaseId);
  }

  @Get('rollouts/:rolloutId')
  get(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
  ): Promise<Rollout> {
    return this.rollouts.get(caller, rolloutId);
  }

  @Get('rollouts/:rolloutId/decisions')
  decisions(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
    @Query() query: unknown,
  ): Promise<Page<RolloutDecision>> {
    return this.rollouts.decisions(caller, rolloutId, parseInput(PageQuerySchema, query));
  }

  @Post('rollouts/:rolloutId/pause')
  @HttpCode(HttpStatus.OK)
  pause(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
  ): Promise<Rollout> {
    return this.rollouts.pause(caller, rolloutId);
  }

  @Post('rollouts/:rolloutId/resume')
  @HttpCode(HttpStatus.OK)
  resume(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
  ): Promise<Rollout> {
    return this.rollouts.resume(caller, rolloutId);
  }

  @Post('rollouts/:rolloutId/advance')
  @HttpCode(HttpStatus.OK)
  advance(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
    @Body() body: unknown,
  ): Promise<Rollout> {
    return this.rollouts.advance(caller, rolloutId, parseInput(AdvanceRolloutRequestSchema, body));
  }

  /** Owners and admins: replace the remaining policy of a started automatic rollout (ADR 0020). */
  @Put('rollouts/:rolloutId/policy')
  editPolicy(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
    @Body() body: unknown,
  ): Promise<Rollout> {
    return this.rollouts.editPolicy(
      caller,
      rolloutId,
      parseInput(EditRolloutPolicyRequestSchema, body),
    );
  }

  @Post('rollouts/:rolloutId/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentCaller() caller: Caller,
    @Param('rolloutId', uuidParam('rolloutId')) rolloutId: string,
    @Body() body: unknown,
  ): Promise<Rollout> {
    return this.rollouts.cancel(caller, rolloutId, parseInput(EndRolloutRequestSchema, body));
  }
}
