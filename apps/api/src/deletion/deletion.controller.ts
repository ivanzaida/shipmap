import { Controller, Delete, Param, Query } from '@nestjs/common';
import {
  DeleteConfirmationQuerySchema,
  type ApplicationDeletion,
  type ChannelDeletion,
  type OrganizationDeletion,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { DeletionService } from './deletion.service';

/** Final, immediate deletion; `?confirm=` must echo the slug (ADR 0019). */
@Controller()
export class DeletionController {
  constructor(private readonly deletion: DeletionService) {}

  @Delete('channels/:channelId')
  deleteChannel(
    @CurrentActor() actor: Actor,
    @Param('channelId', uuidParam('channelId')) channelId: string,
    @Query() query: unknown,
  ): Promise<ChannelDeletion> {
    const { confirm } = parseInput(DeleteConfirmationQuerySchema, query);
    return this.deletion.deleteChannel(actor, channelId, confirm);
  }

  @Delete('applications/:appId')
  deleteApplication(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Query() query: unknown,
  ): Promise<ApplicationDeletion> {
    const { confirm } = parseInput(DeleteConfirmationQuerySchema, query);
    return this.deletion.deleteApplication(actor, appId, confirm);
  }

  @Delete('organizations/:orgId')
  deleteOrganization(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Query() query: unknown,
  ): Promise<OrganizationDeletion> {
    const { confirm } = parseInput(DeleteConfirmationQuerySchema, query);
    return this.deletion.deleteOrganization(actor, orgId, confirm);
  }
}
