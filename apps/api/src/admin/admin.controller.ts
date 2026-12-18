import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  AdminUserQuerySchema,
  AuditQuerySchema,
  type AdminPasswordResetResponse,
  type AdminUser,
  type AdminUserDetail,
  type AdminUserSummary,
  type AdminAuditEntry,
  type DisableUserResponse,
  type Page,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { AdminUsersService } from './admin-users.service';

/**
 * Instance administration (ADR 0018). Every route requires a user session of
 * an active instance administrator, checked by the service; API keys and
 * installation credentials are refused.
 */
@Controller('admin')
export class AdminController {
  constructor(private readonly users: AdminUsersService) {}

  @Get('users')
  list(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<Page<AdminUserSummary>> {
    return this.users.list(actor, parseInput(AdminUserQuerySchema, query));
  }

  @Get('users/:userId')
  get(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<AdminUserDetail> {
    return this.users.get(actor, userId);
  }

  @Post('users/:userId/disable')
  @HttpCode(HttpStatus.OK)
  disable(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<DisableUserResponse> {
    return this.users.disable(actor, userId);
  }

  @Post('users/:userId/enable')
  @HttpCode(HttpStatus.OK)
  enable(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<AdminUser> {
    return this.users.enable(actor, userId);
  }

  @Put('users/:userId/instance-admin')
  grantInstanceAdmin(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<AdminUser> {
    return this.users.setInstanceAdmin(actor, userId, true);
  }

  @Delete('users/:userId/instance-admin')
  revokeInstanceAdmin(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<AdminUser> {
    return this.users.setInstanceAdmin(actor, userId, false);
  }

  /** Confirms the address belongs to the account holder (ADR 0022). */
  @Post('users/:userId/verify-email')
  @HttpCode(HttpStatus.OK)
  verifyEmail(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<AdminUser> {
    return this.users.verifyEmail(actor, userId);
  }

  /** Issues a one-time password-reset token, returned once. */
  @Post('users/:userId/password-reset')
  @HttpCode(HttpStatus.CREATED)
  issuePasswordReset(
    @CurrentActor() actor: Actor,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<AdminPasswordResetResponse> {
    return this.users.issuePasswordReset(actor, userId);
  }

  /** Instance-level entries and those of deleted organizations, newest first. */
  @Get('audit')
  audit(@CurrentActor() actor: Actor, @Query() query: unknown): Promise<Page<AdminAuditEntry>> {
    return this.users.auditLog(actor, parseInput(AuditQuerySchema, query));
  }
}
