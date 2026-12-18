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
  Res,
} from '@nestjs/common';
import {
  CreateReleaseRequestSchema,
  PageQuerySchema,
  PrepareArtifactUploadRequestSchema,
  PromoteReleaseRequestSchema,
  PublishReleaseRequestSchema,
  RevokeReleaseRequestSchema,
  UpdateReleaseRequestSchema,
  type Artifact,
  type ChannelRelease,
  type Page,
  type PrepareArtifactUploadResponse,
  type Release,
} from '@shipmap/contracts';
import type { Response } from 'express';
import { CurrentCaller, type Caller } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { ArtifactsService } from './artifacts.service';
import { ChannelReleasesService } from './channel-releases.service';
import { ReleasesService } from './releases.service';

/**
 * Release intake and distribution routes. These accept both user sessions and
 * CI API keys scoped to the application (`releases.read|write|publish`).
 */
@Controller()
export class ReleasesController {
  constructor(
    private readonly releases: ReleasesService,
    private readonly artifacts: ArtifactsService,
    private readonly channelReleases: ChannelReleasesService,
  ) {}

  @Get('applications/:appId/releases')
  list(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<Page<Release>> {
    return this.releases.list(caller, appId, parseInput(PageQuerySchema, query));
  }

  @Post('applications/:appId/releases')
  create(
    @CurrentCaller() caller: Caller,
    @Param('appId', uuidParam('appId')) appId: string,
    @Body() body: unknown,
  ): Promise<Release> {
    return this.releases.create(caller, appId, parseInput(CreateReleaseRequestSchema, body));
  }

  @Get('releases/:releaseId')
  get(
    @CurrentCaller() caller: Caller,
    @Param('releaseId', uuidParam('releaseId')) releaseId: string,
  ): Promise<Release> {
    return this.releases.get(caller, releaseId);
  }

  @Patch('releases/:releaseId')
  update(
    @CurrentCaller() caller: Caller,
    @Param('releaseId', uuidParam('releaseId')) releaseId: string,
    @Body() body: unknown,
  ): Promise<Release> {
    return this.releases.updateNotes(
      caller,
      releaseId,
      parseInput(UpdateReleaseRequestSchema, body),
    );
  }

  @Post('releases/:releaseId/artifacts/uploads')
  prepareUpload(
    @CurrentCaller() caller: Caller,
    @Param('releaseId', uuidParam('releaseId')) releaseId: string,
    @Body() body: unknown,
  ): Promise<PrepareArtifactUploadResponse> {
    return this.artifacts.prepareUpload(
      caller,
      releaseId,
      parseInput(PrepareArtifactUploadRequestSchema, body),
    );
  }

  /** 200 when the artifact is finalized, 202 while the worker verifies it (ADR 0015). */
  @Post('artifacts/:artifactId/finalize')
  async finalize(
    @CurrentCaller() caller: Caller,
    @Param('artifactId', uuidParam('artifactId')) artifactId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Artifact> {
    const artifact = await this.artifacts.finalize(caller, artifactId);
    response.status(artifact.status === 'finalized' ? HttpStatus.OK : HttpStatus.ACCEPTED);
    return artifact;
  }

  @Delete('artifacts/:artifactId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeArtifact(
    @CurrentCaller() caller: Caller,
    @Param('artifactId', uuidParam('artifactId')) artifactId: string,
  ): Promise<void> {
    return this.artifacts.remove(caller, artifactId);
  }

  @Post('releases/:releaseId/publish')
  @HttpCode(HttpStatus.OK)
  publish(
    @CurrentCaller() caller: Caller,
    @Param('releaseId', uuidParam('releaseId')) releaseId: string,
    @Body() body: unknown,
  ): Promise<Release> {
    return this.releases.publish(caller, releaseId, parseInput(PublishReleaseRequestSchema, body));
  }

  @Post('releases/:releaseId/revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @CurrentCaller() caller: Caller,
    @Param('releaseId', uuidParam('releaseId')) releaseId: string,
    @Body() body: unknown,
  ): Promise<Release> {
    return this.releases.revoke(caller, releaseId, parseInput(RevokeReleaseRequestSchema, body));
  }

  @Get('channels/:channelId/releases')
  listChannelReleases(
    @CurrentCaller() caller: Caller,
    @Param('channelId', uuidParam('channelId')) channelId: string,
  ): Promise<ChannelRelease[]> {
    return this.channelReleases.list(caller, channelId);
  }

  @Post('channels/:channelId/releases')
  @HttpCode(HttpStatus.OK)
  promote(
    @CurrentCaller() caller: Caller,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Body() body: unknown,
  ): Promise<ChannelRelease> {
    return this.channelReleases.promote(
      caller,
      channelId,
      parseInput(PromoteReleaseRequestSchema, body),
    );
  }
}
