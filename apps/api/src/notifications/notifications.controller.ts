import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import {
  AlertKindSchema,
  UpdateNotificationRequestSchema,
  type NotificationSettings,
} from '@shipmap/contracts';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { NotificationsService } from './notifications.service';

/** The signed-in member's own email alerts for one application. */
@Controller('applications/:appId/notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  get(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
  ): Promise<NotificationSettings> {
    return this.notifications.get(actor, appId);
  }

  @Post('test')
  @HttpCode(HttpStatus.ACCEPTED)
  async test(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
  ): Promise<void> {
    await this.notifications.sendTest(actor, appId);
  }

  @Put(':alert')
  @HttpCode(HttpStatus.NO_CONTENT)
  async update(
    @CurrentActor() actor: Actor,
    @Param('appId', uuidParam('appId')) appId: string,
    @Param('alert') alert: string,
    @Body() body: unknown,
  ): Promise<void> {
    const kind = AlertKindSchema.safeParse(alert);
    if (!kind.success) {
      throw ApiError.notFound('Alert');
    }
    await this.notifications.update(
      actor,
      appId,
      kind.data,
      parseInput(UpdateNotificationRequestSchema, body),
    );
  }
}
