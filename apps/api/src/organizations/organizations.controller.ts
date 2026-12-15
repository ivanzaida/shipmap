import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  CreateOrganizationRequestSchema,
  PageQuerySchema,
  UpdateOrganizationRequestSchema,
  type MeResponse,
  type Organization,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { OrganizationsService } from './organizations.service';

@Controller()
export class OrganizationsController {
  constructor(private readonly organizations: OrganizationsService) {}

  @Get('me')
  me(@CurrentActor() actor: Actor): Promise<MeResponse> {
    return this.organizations.me(actor);
  }

  @Get('organizations')
  list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<Page<Organization>> {
    return this.organizations.list(actor, parseInput(PageQuerySchema, query));
  }

  @Post('organizations')
  create(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<Organization> {
    return this.organizations.create(actor, parseInput(CreateOrganizationRequestSchema, body));
  }

  @Get('organizations/:orgId')
  get(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
  ): Promise<Organization> {
    return this.organizations.get(actor, orgId);
  }

  @Patch('organizations/:orgId')
  update(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Body() body: unknown,
  ): Promise<Organization> {
    return this.organizations.update(
      actor,
      orgId,
      parseInput(UpdateOrganizationRequestSchema, body),
    );
  }
}
