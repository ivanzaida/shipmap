import { z } from 'zod';

/** Outbound webhook event types (ADR 0011); mirrors WEBHOOK_EVENT_TYPES in @shipmap/domain. */
export const WebhookEventTypeSchema = z.enum([
  'release.published',
  'release.revoked',
  'release.withdrawn',
  'rollout.started',
  'rollout.scheduled',
  'rollout.advanced',
  'rollout.paused',
  'rollout.resumed',
  'rollout.completed',
  'rollout.cancelled',
  'rollout.revoked',
  'channel_head.refresh_needed',
  'channel_head.expiring',
]);
export type WebhookEventTypeName = z.infer<typeof WebhookEventTypeSchema>;

const EventTypesSchema = z
  .array(WebhookEventTypeSchema)
  .min(1)
  .refine((types) => new Set(types).size === types.length, 'event types must be unique');

const DescriptionSchema = z.string().trim().max(200);

export const WebhookEndpointSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  url: z.string(),
  description: z.string().nullable(),
  eventTypes: z.array(WebhookEventTypeSchema),
  enabled: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpointSchema>;

export const CreateWebhookRequestSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  description: DescriptionSchema.optional(),
  eventTypes: EventTypesSchema,
});
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequestSchema>;

/** The signing secret is returned only here and on rotation. */
export const WebhookSecretResponseSchema = z.object({
  endpoint: WebhookEndpointSchema,
  secret: z.string(),
});
export type WebhookSecretResponse = z.infer<typeof WebhookSecretResponseSchema>;

export const UpdateWebhookRequestSchema = z
  .object({
    url: z.string().trim().min(1).max(2048).optional(),
    description: DescriptionSchema.nullable().optional(),
    eventTypes: EventTypesSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequestSchema>;

export const WebhookDeliveryStatusSchema = z.enum(['pending', 'delivered', 'failed']);

export const WebhookDeliverySchema = z.object({
  id: z.uuid(),
  eventId: z.uuid(),
  eventType: z.string(),
  status: WebhookDeliveryStatusSchema,
  attempts: z.number().int(),
  lastStatusCode: z.number().int().nullable(),
  lastError: z.string().nullable(),
  nextAttemptAt: z.iso.datetime().nullable(),
  lastAttemptAt: z.iso.datetime().nullable(),
  deliveredAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

/**
 * Incoming webhooks (ADR 0011): typed events an outside tool reports to a
 * Shipmap URL. Each type has one fixed action; `crash_spike` pauses the
 * running rollout of the configured channel. The tool decides when to call
 * (e.g. its own crash-rate alert); Shipmap stores nothing from the body.
 */
export const IncomingEventTypeSchema = z.enum(['crash_spike']);
export type IncomingEventTypeName = z.infer<typeof IncomingEventTypeSchema>;

export const IncomingWebhookResultSchema = z.enum([
  'paused',
  'already_paused',
  'no_running_rollout',
  'rejected_signature',
]);

export const IncomingWebhookSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  channelId: z.uuid(),
  name: z.string(),
  eventType: IncomingEventTypeSchema,
  enabled: z.boolean(),
  /** Header that must carry the hex HMAC-SHA256 of the body, or null. The secret is never returned. */
  signatureHeader: z.string().nullable(),
  lastCalledAt: z.iso.datetime().nullable(),
  lastResult: IncomingWebhookResultSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type IncomingWebhook = z.infer<typeof IncomingWebhookSchema>;

/** Optional signature: hex HMAC-SHA256 of the raw body, sent in `header`. */
export const IncomingSignatureSchema = z.object({
  header: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,100}$/, 'must be an HTTP header name')
    .refine(
      (name) => !['authorization', 'cookie', 'host', 'content-length'].includes(name.toLowerCase()),
      {
        message: 'must not be a reserved header',
      },
    ),
  secret: z.string().min(8).max(256),
});

export const CreateIncomingWebhookRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
  eventType: IncomingEventTypeSchema,
  channelId: z.uuid(),
  signature: IncomingSignatureSchema.optional(),
});
export type CreateIncomingWebhookRequest = z.infer<typeof CreateIncomingWebhookRequestSchema>;

export const UpdateIncomingWebhookRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    channelId: z.uuid().optional(),
    enabled: z.boolean().optional(),
    /** A new signature setting, or null to stop verifying signatures. */
    signature: IncomingSignatureSchema.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateIncomingWebhookRequest = z.infer<typeof UpdateIncomingWebhookRequestSchema>;

/** The URL token is returned only on creation and rotation. */
export const IncomingWebhookTokenResponseSchema = z.object({
  webhook: IncomingWebhookSchema,
  token: z.string(),
  /** Path to append to the public API origin. */
  path: z.string(),
});
export type IncomingWebhookTokenResponse = z.infer<typeof IncomingWebhookTokenResponseSchema>;

export const IncomingWebhookCallResponseSchema = z.object({
  eventType: IncomingEventTypeSchema,
  result: z.enum(['paused', 'already_paused', 'no_running_rollout']),
});
export type IncomingWebhookCallResponse = z.infer<typeof IncomingWebhookCallResponseSchema>;
