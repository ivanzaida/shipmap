import { ErrorResponseSchema, TokenPairSchema, type TokenPair } from '@shipmap/contracts';
import { z } from 'zod';

const REFRESH_KEY = 'shipmap.refreshToken';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The error's `details`, e.g. the organizations behind 409 sole_owner. */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export function isForbidden(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 403;
}

/**
 * Typed client for the Shipmap API. The access token lives only in memory;
 * the single-use refresh token is kept in sessionStorage (cleared when the
 * tab closes). A 401 triggers one refresh attempt, shared by concurrent
 * requests; if that fails the session ends.
 */
export class ApiClient {
  private accessToken: string | null = null;
  private refreshing: Promise<boolean> | null = null;
  private readonly listeners = new Set<(signedIn: boolean) => void>();

  get hasRefreshToken(): boolean {
    return sessionStorage.getItem(REFRESH_KEY) !== null;
  }

  onSessionChange(listener: (signedIn: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async login(email: string, password: string): Promise<void> {
    const response = await fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    this.store(await this.parse(response, TokenPairSchema));
  }

  async logout(): Promise<void> {
    const refreshToken = sessionStorage.getItem(REFRESH_KEY);
    this.clear();
    if (refreshToken) {
      await fetch('/v1/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      }).catch(() => undefined);
    }
  }

  /** Restores a session after a reload using the stored refresh token. */
  restore(): Promise<boolean> {
    return this.refresh();
  }

  async get<T extends z.ZodType>(
    path: string,
    schema: T,
    signal?: AbortSignal,
  ): Promise<z.infer<T>> {
    return this.request(path, schema, signal, true);
  }

  async post<T extends z.ZodType>(path: string, body: object, schema: T): Promise<z.infer<T>> {
    return this.parse(await this.raw('POST', path, undefined, body), schema);
  }

  async patch<T extends z.ZodType>(path: string, body: object, schema: T): Promise<z.infer<T>> {
    return this.parse(await this.raw('PATCH', path, undefined, body), schema);
  }

  /** DELETE for endpoints that answer with a body, e.g. what a deletion removed. */
  async delete<T extends z.ZodType>(path: string, schema: T): Promise<z.infer<T>> {
    return this.parse(await this.raw('DELETE', path, undefined, undefined), schema);
  }

  /** For endpoints that answer 204 No Content. */
  async send(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: object): Promise<void> {
    const response = await this.raw(method, path, undefined, body);
    if (!response.ok) {
      await this.parse(response, z.unknown());
    }
  }

  private async request<T extends z.ZodType>(
    path: string,
    schema: T,
    signal: AbortSignal | undefined,
    retry: boolean,
  ): Promise<z.infer<T>> {
    return this.parse(await this.raw('GET', path, signal, undefined, retry), schema);
  }

  /** Performs the request, refreshing the session once on 401. */
  private async raw(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    signal: AbortSignal | undefined,
    body?: object,
    retry = true,
  ): Promise<Response> {
    const response = await fetch(path, {
      signal,
      cache: 'no-store',
      method,
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 && retry && (await this.refresh())) {
      return this.raw(method, path, signal, body, false);
    }
    return response;
  }

  private refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      const refreshToken = sessionStorage.getItem(REFRESH_KEY);
      if (!refreshToken) {
        this.clear();
        return false;
      }
      try {
        const response = await fetch('/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
        this.store(await this.parse(response, TokenPairSchema));
        return true;
      } catch (error) {
        // Only an answer ends the session. When the server cannot be reached
        // or fails, signing in again would not help, and it would cost
        // whatever is being written on the page.
        const answered = error instanceof ApiRequestError && error.status < 500;
        if (answered && error.status !== 429) this.clear();
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private store(tokens: TokenPair): void {
    this.accessToken = tokens.accessToken;
    sessionStorage.setItem(REFRESH_KEY, tokens.refreshToken);
    this.listeners.forEach((listener) => listener(true));
  }

  private clear(): void {
    const wasSignedIn = this.accessToken !== null;
    this.accessToken = null;
    sessionStorage.removeItem(REFRESH_KEY);
    if (wasSignedIn) {
      this.listeners.forEach((listener) => listener(false));
    }
  }

  private async parse<T extends z.ZodType>(response: Response, schema: T): Promise<z.infer<T>> {
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = ErrorResponseSchema.partial().safeParse(payload);
      const body = error.success ? error.data : {};
      throw new ApiRequestError(
        response.status,
        body.code ?? 'http_error',
        body.message ?? `HTTP ${response.status}`,
        body.details,
      );
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new ApiRequestError(
        response.status,
        'unexpected_response',
        'Unexpected response from the API',
      );
    }
    return parsed.data;
  }
}

export const api = new ApiClient();
