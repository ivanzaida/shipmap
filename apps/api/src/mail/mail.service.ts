import { Inject, Injectable } from '@nestjs/common';
import { enqueueEmail } from '@shipmap/database';
import type { EntityManager } from 'typeorm';
import { emailEnabled, type ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, type Clock } from '../providers';
import type { RenderedEmail } from '@shipmap/domain';

/**
 * Queues account email (ADR 0012) in the caller's transaction. The worker
 * sends it; with email off nothing is queued and callers fall back to the
 * manual flows.
 */
@Injectable()
export class MailService {
  constructor(
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  get enabled(): boolean {
    return emailEnabled(this.config);
  }

  /** The dashboard origin for links; only meaningful while email is on. */
  get publicUrl(): string {
    return this.config.PUBLIC_URL ?? '';
  }

  /**
   * Queues a message for one account; returns whether it was queued. `render`
   * runs only when email is on, so callers never build links to nowhere.
   */
  async queue(
    manager: EntityManager,
    recipient: { userId: string; email: string },
    render: (publicUrl: string) => RenderedEmail,
  ): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }
    const email = render(this.publicUrl);
    await enqueueEmail(
      manager,
      {
        kind: email.kind,
        userId: recipient.userId,
        recipient: recipient.email,
        subject: email.subject,
        text: email.text,
        html: email.html,
      },
      this.clock.now(),
    );
    return true;
  }
}
