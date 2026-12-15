export const API_CONFIG = Symbol('API_CONFIG');
export const DATA_SOURCE = Symbol('DATA_SOURCE');
export const REDIS = Symbol('REDIS');
export const S3_CLIENT = Symbol('S3_CLIENT');
export const CLOCK = Symbol('CLOCK');

/** Injectable time source so token lifetimes can be tested deterministically. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
