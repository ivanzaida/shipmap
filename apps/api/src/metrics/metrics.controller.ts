import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import {
  MetricsWindowQuerySchema,
  UpdateMetricsQuerySchema,
  type MetricsOverview,
  type UpdateFunnel,
  type UpdateMetrics,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { MetricsService } from './metrics.service';

/** Release metrics; user sessions with metrics.read (not viewers, not API keys). */
@Controller('applications/:appId/metrics')
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get('overview')
  @Header('Cache-Control', 'no-store')
  overview(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<MetricsOverview> {
    return this.metrics.overview(
      actor,
      appId,
      parseInput(MetricsWindowQuerySchema, query).windowDays,
    );
  }

  @Get('updates')
  @Header('Cache-Control', 'no-store')
  updates(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<UpdateMetrics> {
    const input = parseInput(UpdateMetricsQuerySchema, query);
    return this.metrics.updates(actor, appId, input.windowDays, {
      releaseId: input.releaseId,
      rolloutId: input.rolloutId,
    });
  }

  /** Offer → install funnel (ADR 0016). */
  @Get('funnel')
  @Header('Cache-Control', 'no-store')
  funnel(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<UpdateFunnel> {
    const input = parseInput(UpdateMetricsQuerySchema, query);
    return this.metrics.funnel(actor, appId, input.windowDays, {
      releaseId: input.releaseId,
      rolloutId: input.rolloutId,
    });
  }
}
