/**
 * Framework-independent domain logic for Shipmap.
 *
 * M0 establishes the package boundary only. Domain rules — tenant-scoped
 * authorization, the release lifecycle, rollout state machine and cohort
 * selection — move here with the milestones that introduce them, keeping them
 * free of NestJS, TypeORM and transport concerns.
 */
export {};
