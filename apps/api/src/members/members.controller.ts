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
} from '@nestjs/common';
import {
  AddMemberRequestSchema,
  PageQuerySchema,
  UpdateMemberRequestSchema,
  type ActivationTokenResponse,
  type AddMemberResponse,
  type Member,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { MembersService } from './members.service';

@Controller('organizations/:orgId/members')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  list(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Query() query: unknown,
  ): Promise<Page<Member>> {
    return this.members.list(actor, orgId, parseInput(PageQuerySchema, query));
  }

  @Post()
  add(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Body() body: unknown,
  ): Promise<AddMemberResponse> {
    return this.members.add(actor, orgId, parseInput(AddMemberRequestSchema, body));
  }

  @Patch(':userId')
  update(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Param('userId', uuidParam('userId')) userId: string,
    @Body() body: unknown,
  ): Promise<Member> {
    return this.members.updateRole(
      actor,
      orgId,
      userId,
      parseInput(UpdateMemberRequestSchema, body),
    );
  }

  /** Replaces a pending member's activation token; the old one stops working. */
  @Post(':userId/activation-token')
  reissueActivation(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<ActivationTokenResponse> {
    return this.members.reissueActivation(actor, orgId, userId);
  }

  @Delete(':userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<void> {
    return this.members.remove(actor, orgId, userId);
  }
}
