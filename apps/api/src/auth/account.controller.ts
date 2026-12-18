import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import {
  ChangePasswordRequestSchema,
  type AuthSessionList,
  type RevokedSessionsResponse,
} from '@shipmap/contracts';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { AccountService } from './account.service';
import { CurrentActor, type Actor } from './current.decorator';

@Controller('me')
export class AccountController {
  constructor(private readonly account: AccountService) {}

  @Post('password')
  @HttpCode(HttpStatus.OK)
  changePassword(
    @CurrentActor() actor: Actor,
    @Body() body: unknown,
  ): Promise<RevokedSessionsResponse> {
    const input = parseInput(ChangePasswordRequestSchema, body);
    return this.account.changePassword(actor.principal, input.currentPassword, input.newPassword);
  }

  /** The caller's own live sessions, newest first. */
  @Get('sessions')
  listSessions(@CurrentActor() actor: Actor): Promise<AuthSessionList> {
    return this.account.listSessions(actor.principal);
  }

  @Post('sessions/revoke-others')
  @HttpCode(HttpStatus.OK)
  revokeOtherSessions(@CurrentActor() actor: Actor): Promise<RevokedSessionsResponse> {
    return this.account.revokeOtherSessions(actor.principal);
  }

  /** Signs one of the caller's own sessions out. */
  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeSession(
    @CurrentActor() actor: Actor,
    @Param('sessionId', uuidParam('sessionId')) sessionId: string,
  ): Promise<void> {
    return this.account.revokeSession(actor.principal, sessionId);
  }
}
