import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import {
  ActivateAccountRequestSchema,
  LoginRequestSchema,
  LogoutRequestSchema,
  PasswordResetCompleteSchema,
  PasswordResetRequestSchema,
  RefreshRequestSchema,
  type TokenPair,
} from '@shipmap/contracts';
import type { Request } from 'express';
import { Public } from '../common/public.decorator';
import { parseInput } from '../common/validation';
import { AuthService } from './auth.service';

@Public()
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() body: unknown, @Req() request: Request): Promise<TokenPair> {
    const input = parseInput(LoginRequestSchema, body);
    return this.auth.login(
      input.email,
      input.password,
      request.ip ?? 'unknown',
      request.header('user-agent'),
    );
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() body: unknown): Promise<TokenPair> {
    const input = parseInput(RefreshRequestSchema, body);
    return this.auth.refresh(input.refreshToken);
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Body() body: unknown): Promise<void> {
    const input = parseInput(LogoutRequestSchema, body);
    await this.auth.logout(input.refreshToken);
  }

  @Post('password-reset')
  @HttpCode(HttpStatus.ACCEPTED)
  async requestPasswordReset(@Body() body: unknown, @Req() request: Request): Promise<void> {
    const input = parseInput(PasswordResetRequestSchema, body);
    await this.auth.requestPasswordReset(input.email, request.ip ?? 'unknown');
  }

  @Post('password-reset/complete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async completePasswordReset(@Body() body: unknown, @Req() request: Request): Promise<void> {
    const input = parseInput(PasswordResetCompleteSchema, body);
    await this.auth.completePasswordReset(
      input.resetToken,
      input.password,
      request.ip ?? 'unknown',
    );
  }

  @Post('activate')
  @HttpCode(HttpStatus.NO_CONTENT)
  async activate(@Body() body: unknown, @Req() request: Request): Promise<void> {
    const input = parseInput(ActivateAccountRequestSchema, body);
    await this.auth.activate(input.activationToken, input.password, request.ip ?? 'unknown');
  }
}
