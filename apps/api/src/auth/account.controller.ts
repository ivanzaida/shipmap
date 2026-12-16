import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ChangePasswordRequestSchema, type RevokedSessionsResponse } from '@shipmap/contracts';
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

  @Post('sessions/revoke-others')
  @HttpCode(HttpStatus.OK)
  revokeOtherSessions(@CurrentActor() actor: Actor): Promise<RevokedSessionsResponse> {
    return this.account.revokeOtherSessions(actor.principal);
  }
}
