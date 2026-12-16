import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Query,
} from '@nestjs/common';
import {
  AssignInstallationChannelRequestSchema,
  InstallationQuerySchema,
  type Installation,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { InstallationsService } from './installations.service';

/** Administrative installation routes (user sessions only). */
@Controller()
export class InstallationsController {
  constructor(private readonly installations: InstallationsService) {}

  @Get('applications/:appId/installations')
  list(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<Page<Installation>> {
    return this.installations.list(actor, appId, parseInput(InstallationQuerySchema, query));
  }

  @Patch('installations/:installationId')
  assignChannel(
    @CurrentActor() actor: Actor,
    @Param('installationId', uuidParam('installationId')) installationId: string,
    @Body() body: unknown,
  ): Promise<Installation> {
    return this.installations.assignChannel(
      actor,
      installationId,
      parseInput(AssignInstallationChannelRequestSchema, body),
    );
  }

  @Delete('installations/:installationId')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentActor() actor: Actor,
    @Param('installationId', uuidParam('installationId')) installationId: string,
  ): Promise<void> {
    return this.installations.remove(actor, installationId);
  }
}
