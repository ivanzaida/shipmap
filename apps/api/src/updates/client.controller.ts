import { Body, Controller, Header, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import {
  AuthorizeUpdateRequestSchema,
  RegisterInstallationRequestSchema,
  ReportUpdateAttemptsRequestSchema,
  UpdateCheckRequestSchema,
  type AuthorizeUpdateResponse,
  type RegisterInstallationResponse,
  type ReportUpdateAttemptsResponse,
  type UpdateCheckResponse,
} from '@shipmap/contracts';
import type { Request } from 'express';
import { CurrentInstallation, type ClientCaller } from '../auth/current.decorator';
import { Public } from '../common/public.decorator';
import { parseInput } from '../common/validation';
import { InstallationsService } from '../installations/installations.service';
import { TelemetryService } from '../telemetry/telemetry.service';
import { UpdatesService } from './updates.service';

/** Desktop client protocol. Responses are personalized and never cached. */
@Controller('client')
export class ClientController {
  constructor(
    private readonly installations: InstallationsService,
    private readonly updates: UpdatesService,
    private readonly telemetry: TelemetryService,
  ) {}

  @Public()
  @Post('installations')
  @Header('Cache-Control', 'no-store')
  register(@Body() body: unknown, @Req() request: Request): Promise<RegisterInstallationResponse> {
    return this.installations.register(
      parseInput(RegisterInstallationRequestSchema, body),
      request.ip ?? 'unknown',
    );
  }

  @Post('updates/check')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  check(
    @CurrentInstallation() caller: ClientCaller,
    @Body() body: unknown,
  ): Promise<UpdateCheckResponse> {
    return this.updates.check(caller, parseInput(UpdateCheckRequestSchema, body));
  }

  /** Idempotent, bounded batch of built-in update lifecycle reports. */
  @Post('update-attempts')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  reportAttempts(
    @CurrentInstallation() caller: ClientCaller,
    @Body() body: unknown,
  ): Promise<ReportUpdateAttemptsResponse> {
    return this.telemetry.ingest(caller, parseInput(ReportUpdateAttemptsRequestSchema, body));
  }

  @Post('updates/authorize')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  authorize(
    @CurrentInstallation() caller: ClientCaller,
    @Body() body: unknown,
  ): Promise<AuthorizeUpdateResponse> {
    return this.updates.authorize(caller, parseInput(AuthorizeUpdateRequestSchema, body));
  }
}
