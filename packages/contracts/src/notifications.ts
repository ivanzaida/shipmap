import { z } from 'zod';

/** Email alerts a member can choose per application (ADR 0012 §4); mirrors ALERT_KINDS in @shipmap/domain. */
export const AlertKindSchema = z.enum([
  'rollout.paused',
  'rollout.completed',
  'rollout.stopped',
  'rollout.started',
  'release.revoked',
  'release.published',
  'api_key.expiring',
  'webhook.failing',
  'channel_head.expiring',
]);
export type AlertKindName = z.infer<typeof AlertKindSchema>;

export const NotificationAlertSchema = z.object({
  alert: AlertKindSchema,
  /** The caller's choice, or the role default while they have not chosen. */
  enabled: z.boolean(),
  /** The role default. */
  default: z.boolean(),
});
export type NotificationAlert = z.infer<typeof NotificationAlertSchema>;

/** The caller's own email alerts for one application: only alerts their role may get. */
export const NotificationSettingsSchema = z.object({
  applicationId: z.uuid(),
  /** Where alerts go: the caller's account address. */
  email: z.string(),
  emailEnabled: z.boolean(),
  alerts: z.array(NotificationAlertSchema),
});
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

export const UpdateNotificationRequestSchema = z.object({ enabled: z.boolean() });
export type UpdateNotificationRequest = z.infer<typeof UpdateNotificationRequestSchema>;
