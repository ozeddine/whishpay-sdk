import { isCurrency, toAmount } from './amount';
import { createCallbacks, type Callbacks } from './callbacks';
import {
  WhishApiError,
  WhishConfigError,
  WhishIdempotencyError,
  WhishNetworkError,
  WhishPendingError,
  WhishResponseError,
  WhishTimeoutError,
  WhishValidationError,
} from './errors';
import {
  CURRENCIES,
  PAYMENT_STATUSES,
  type BalanceResult,
  type CreatePaymentInput,
  type CreatePaymentResult,
  type Currency,
  type Environment,
  type PaymentRef,
  type PaymentStatus,
  type PaymentStatusResult,
  type RefundInput,
  type RefundResult,
  type UserAgentInfo,
  type WaitForResultOptions,
  type WhishConfig,
  type WhishEnvelope,
} from './types';

export const BASE_URLS: Record<Environment, string> = {
  sandbox: 'https://partner.api.sbx.whish.money/itel-service/api',
  production: 'https://api.whish.money/itel-service/api',
};

const URL_FIELDS = [
  'successCallbackUrl',
  'failureCallbackUrl',
  'successRedirectUrl',
  'failureRedirectUrl',
] as const;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]']);
const MAX_TIMEOUT_MS = 2_147_483_647;
// HTTP header values must be ISO-8859-1 without CR, LF, NUL or control characters.
// Validated upfront so malformed secrets never reach Headers.append and leak in errors.
const INVALID_HEADER_RE = /[\x00-\x08\x0a-\x1f\x7f]|[^\x00-\xff]/;

/** `read`: always safe to resend. `write`: resent with the same externalId. `none`: one attempt. */
type RetryMode = 'read' | 'write' | 'none';

interface RequestOptions {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  retry: RetryMode;
  signal?: AbortSignal;
  /** Added to the error when Whish answers with a non-JSON page. */
  nonJsonHint?: string;
}

interface Ok<T> {
  data: T | null;
  retrieved: boolean;
  envelope: WhishEnvelope<T>;
}

export interface Payments {
  /** Creates a payment link. Throws unless Whish returns one. */
  create(input: CreatePaymentInput): Promise<CreatePaymentResult>;
  /** Current state of a payment. A `failed` or `pending` payment is a result, not an error. */
  status(ref: PaymentRef): Promise<PaymentStatusResult>;
  /**
   * Refunds a successful payment. Requires your server IP to be registered
   * with Whish. Experimental: never retried automatically.
   */
  refund(input: RefundInput): Promise<RefundResult>;
  /**
   * Polls `status` until the payment leaves `pending` or the timeout passes,
   * then returns the latest result. Intended for scripts and workers, not for
   * serverless request handlers with short time limits.
   */
  waitForResult(options: WaitForResultOptions): Promise<PaymentStatusResult>;
}

export interface Balance {
  get(currency: Currency): Promise<BalanceResult>;
}

function requireHeaderValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new WhishConfigError(`${field} is required`);
  }
  const trimmed = value.trim();
  if (INVALID_HEADER_RE.test(trimmed)) {
    throw new WhishConfigError(`${field} contains invalid header characters`);
  }
  return trimmed;
}

function formatUserAgent(ua: string | UserAgentInfo): string {
  if (typeof ua === 'string') {
    const trimmed = ua.trim();
    if (!trimmed) throw new WhishConfigError('userAgent must not be empty');
    if (INVALID_HEADER_RE.test(trimmed)) {
      throw new WhishConfigError('userAgent contains invalid header characters');
    }
    return trimmed;
  }
  const parts = {} as Record<keyof UserAgentInfo, string>;
  for (const key of ['name', 'version', 'website', 'email'] as const) {
    const raw = ua?.[key];
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new WhishConfigError(`userAgent.${key} is required`);
    }
    parts[key] = raw.trim();
  }
  const formatted = `${parts.name.replace(/\s+/g, '')}/${parts.version} (${parts.website}; ${parts.email})`;
  if (INVALID_HEADER_RE.test(formatted)) {
    throw new WhishConfigError('userAgent contains invalid header characters');
  }
  return formatted;
}

function requireRef(ref: PaymentRef): void {
  if (typeof ref?.externalId !== 'string' || !ref.externalId.trim()) {
    throw new WhishValidationError('externalId must be a non-empty string', 'externalId');
  }
  if (!isCurrency(ref.currency)) {
    throw new WhishValidationError(`currency must be one of ${CURRENCIES.join(', ')}`, 'currency');
  }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  if (LOCAL_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (/^(127|10)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  const m172 = /^172\.(\d+)\./.exec(host);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^\[(fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):/i.test(host)) return true;
  return false;
}

function requirePublicUrl(value: unknown, field: string): void {
  if (typeof value !== 'string') {
    throw new WhishValidationError(`${field} must be an absolute URL`, field);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WhishValidationError(`${field} must be an absolute URL`, field);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WhishValidationError(`${field} must be an http(s) URL`, field);
  }
  if (isPrivateOrLocalHost(url.hostname)) {
    throw new WhishValidationError(
      `${field} points at ${url.hostname}, which Whish cannot reach and rejects. ` +
        'Use a public URL; in development, a tunnel such as cloudflared or ngrok.',
      field,
    );
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function combineSignals(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return { signal: timeout, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([timeout, signal]), cleanup: () => {} };
  }
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onTimeout = () => controller.abort(timeout.reason);
  const onCaller = () => controller.abort(signal.reason);
  timeout.addEventListener('abort', onTimeout, { once: true });
  signal.addEventListener('abort', onCaller, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      timeout.removeEventListener('abort', onTimeout);
      signal.removeEventListener('abort', onCaller);
    },
  };
}

/**
 * Client for the Whish Pay API.
 *
 * @example
 * const whish = new Whish({
 *   channel: process.env.WHISH_CHANNEL!,
 *   secret: process.env.WHISH_SECRET!,
 *   websiteUrl: process.env.WHISH_WEBSITE_URL!,
 *   environment: 'sandbox',
 *   userAgent: { name: 'AcmeStore', version: '1.0', website: 'https://acme.example', email: 'dev@acme.example' },
 * });
 */
export class Whish {
  readonly environment: Environment;
  readonly baseUrl: string;
  readonly payments: Payments;
  readonly balance: Balance;
  readonly callbacks: Callbacks;

  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #retryDelayMs: number;

  constructor(config: WhishConfig) {
    const channel = requireHeaderValue(config?.channel, 'channel');
    const secret = requireHeaderValue(config?.secret, 'secret');
    const websiteUrl = requireHeaderValue(config?.websiteUrl, 'websiteUrl');

    if (config.environment !== 'sandbox' && config.environment !== 'production') {
      throw new WhishConfigError('environment must be "sandbox" or "production"');
    }
    const fetchImpl = config.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new WhishConfigError('No fetch available. Pass one in the `fetch` option.');
    }

    const rawBaseUrl = config.baseUrl ?? BASE_URLS[config.environment];
    if (typeof rawBaseUrl !== 'string') {
      throw new WhishConfigError('baseUrl must be an http(s) URL');
    }
    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(rawBaseUrl);
    } catch {
      throw new WhishConfigError('baseUrl must be an http(s) URL');
    }
    if (parsedBaseUrl.protocol !== 'https:' && parsedBaseUrl.protocol !== 'http:') {
      throw new WhishConfigError('baseUrl must be an http(s) URL');
    }

    const timeoutMs = config.timeoutMs ?? 30_000;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new WhishConfigError('timeoutMs must be a positive finite number');
    }
    const maxRetries = config.maxRetries ?? 2;
    if (typeof maxRetries !== 'number' || !Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new WhishConfigError('maxRetries must be a non-negative integer');
    }
    const retryDelayMs = config.retryDelayMs ?? 500;
    if (
      typeof retryDelayMs !== 'number' ||
      !Number.isFinite(retryDelayMs) ||
      retryDelayMs < 0 ||
      retryDelayMs > MAX_TIMEOUT_MS
    ) {
      throw new WhishConfigError('retryDelayMs must be a non-negative finite number');
    }

    this.environment = config.environment;
    this.baseUrl = rawBaseUrl.replace(/\/+$/, '');
    this.#headers = {
      channel,
      secret,
      websiteUrl,
      'User-Agent': formatUserAgent(config.userAgent),
      Accept: 'application/json',
    };
    this.#fetch = fetchImpl.bind(globalThis);
    this.#timeoutMs = timeoutMs;
    this.#maxRetries = maxRetries;
    this.#retryDelayMs = retryDelayMs;

    this.payments = {
      create: (input) => this.#createPayment(input),
      status: (ref) => this.#paymentStatus(ref),
      refund: (input) => this.#refund(input),
      waitForResult: (options) => this.#waitForResult(options),
    };
    this.balance = { get: (currency) => this.#balance(currency) };
    this.callbacks = createCallbacks((ref) => this.#paymentStatus(ref));
  }

  /** Keeps the secret out of logs and serialised output. */
  toJSON(): Record<string, unknown> {
    return { environment: this.environment, baseUrl: this.baseUrl, channel: this.#headers.channel, secret: '[redacted]' };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `Whish ${JSON.stringify(this.toJSON())}`;
  }

  async #createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    requireRef(input);
    const amount = toAmount(input.amount, input.currency);
    for (const field of URL_FIELDS) requirePublicUrl(input[field], field);
    if (input.invoice !== undefined && typeof input.invoice !== 'string') {
      throw new WhishValidationError('invoice must be a string', 'invoice');
    }

    const body: Record<string, unknown> = {
      amount,
      currency: input.currency,
      externalId: input.externalId,
      successCallbackUrl: input.successCallbackUrl,
      failureCallbackUrl: input.failureCallbackUrl,
      successRedirectUrl: input.successRedirectUrl,
      failureRedirectUrl: input.failureRedirectUrl,
    };
    if (input.invoice) body.invoice = input.invoice;

    const { data, retrieved, envelope } = await this.#request<{ collectUrl?: string }>({
      method: 'POST',
      path: '/payment/whish',
      body,
      retry: 'write',
      nonJsonHint:
        'Whish rejects callback and redirect URLs it cannot reach from the internet. Check that all four are public.',
    });

    if (!data?.collectUrl) {
      // Observed in the sandbox: reusing an externalId with a different body
      // returns status:true, retrieved:true and no data.
      if (retrieved) throw new WhishIdempotencyError(input.externalId, envelope);
      throw new WhishApiError('no_collect_url', {
        envelope,
        message: 'Whish reported success but returned no payment link.',
      });
    }
    return { collectUrl: data.collectUrl, externalId: input.externalId, retrieved };
  }

  async #paymentStatus(ref: PaymentRef, signal?: AbortSignal): Promise<PaymentStatusResult> {
    requireRef(ref);
    const { data } = await this.#request<{ collectStatus?: string; payerPhoneNumber?: string }>({
      method: 'POST',
      path: '/payment/collect/status',
      body: { currency: ref.currency, externalId: ref.externalId },
      retry: 'read',
      signal,
    });
    const rawStatus = String(data?.collectStatus ?? 'unknown');
    const status = (PAYMENT_STATUSES as readonly string[]).includes(rawStatus)
      ? (rawStatus as PaymentStatus)
      : 'unknown';
    return {
      externalId: ref.externalId,
      currency: ref.currency,
      status,
      rawStatus,
      ...(data?.payerPhoneNumber ? { payerPhoneNumber: data.payerPhoneNumber } : {}),
    };
  }

  async #refund(input: RefundInput): Promise<RefundResult> {
    requireRef(input);
    if (typeof input.reason !== 'string' || !input.reason.trim()) {
      throw new WhishValidationError('reason must be a non-empty string', 'reason');
    }
    const { retrieved } = await this.#request<null>({
      method: 'POST',
      path: '/payment/whish/refund',
      body: { currency: input.currency, externalId: input.externalId, refundReason: input.reason },
      retry: 'none',
    });
    return { externalId: input.externalId, retrieved };
  }

  async #balance(currency: Currency): Promise<BalanceResult> {
    if (!isCurrency(currency)) {
      throw new WhishValidationError(`currency must be one of ${CURRENCIES.join(', ')}`, 'currency');
    }
    const { data, envelope } = await this.#request<{ balance?: number }>({
      method: 'GET',
      path: `/payment/account/balance?currency=${currency}`,
      retry: 'read',
    });
    if (typeof data?.balance !== 'number') {
      throw new WhishApiError('no_balance', {
        envelope,
        message: 'Whish reported success but returned no balance.',
      });
    }
    return { currency, balance: data.balance };
  }

  async #waitForResult(options: WaitForResultOptions): Promise<PaymentStatusResult> {
    requireRef(options);
    const timeoutMs = options.timeoutMs ?? 6 * 60_000;
    const intervalMs = options.intervalMs ?? 3_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new WhishValidationError('timeoutMs must be a positive finite number', 'timeoutMs');
    }
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new WhishValidationError('intervalMs must be a positive finite number', 'intervalMs');
    }
    options.signal?.throwIfAborted();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      options.signal?.throwIfAborted();
      const result = await this.#paymentStatus(options, options.signal);
      if (result.status !== 'pending' || Date.now() + intervalMs > deadline) return result;
      await sleep(intervalMs, options.signal);
    }
  }

  async #request<T>(options: RequestOptions): Promise<Ok<T>> {
    const attempts = options.retry === 'none' ? 1 : this.#maxRetries + 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt++) {
      options.signal?.throwIfAborted();
      if (attempt > 0) {
        const delay = Math.min(MAX_TIMEOUT_MS, this.#retryDelayMs * 2 ** (attempt - 1));
        await sleep(delay, options.signal);
      }
      try {
        return await this.#attempt<T>(options);
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        lastError = error;
        const retryable =
          error instanceof WhishNetworkError ||
          (error instanceof WhishApiError && error.retryable) ||
          (error instanceof WhishResponseError && error.httpStatus >= 500);
        if (!retryable) break;
      }
    }

    // A write that keeps answering 500 may still have gone through.
    if (lastError instanceof WhishApiError && lastError.code === '500' && options.retry !== 'read') {
      throw new WhishPendingError('500', {
        dialog: lastError.dialog,
        httpStatus: lastError.httpStatus,
        envelope: lastError.envelope,
      });
    }
    throw lastError;
  }

  async #attempt<T>(options: RequestOptions): Promise<Ok<T>> {
    let response: Response;
    let text: string;
    const { signal, cleanup } = combineSignals(this.#timeoutMs, options.signal);
    try {
      response = await this.#fetch(this.baseUrl + options.path, {
        method: options.method,
        headers: options.body ? { ...this.#headers, 'Content-Type': 'application/json' } : this.#headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal,
      });
      text = await response.text();
    } catch (error) {
      if (options.signal?.aborted) {
        throw options.signal.reason;
      }
      const name = (error as { name?: string } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new WhishTimeoutError(`Whish did not respond within ${this.#timeoutMs} ms`, { cause: error });
      }
      throw new WhishNetworkError(`Could not reach Whish: ${(error as Error)?.message ?? error}`, { cause: error });
    } finally {
      cleanup();
    }

    let envelope: WhishEnvelope<T> | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && typeof (parsed as WhishEnvelope).status === 'boolean') {
        envelope = parsed as WhishEnvelope<T>;
      }
    } catch {
      // handled below
    }
    if (!envelope) {
      const hint = response.status === 403 && options.nonJsonHint ? ` ${options.nonJsonHint}` : '';
      throw new WhishResponseError(
        `Whish returned HTTP ${response.status} without a JSON result.${hint}`,
        response.status,
        text.slice(0, 200),
      );
    }

    if (envelope.status === true) {
      return { data: envelope.data ?? null, retrieved: envelope.retrieved === true, envelope };
    }
    const code = envelope.code == null ? 'unknown' : String(envelope.code);
    throw new WhishApiError(code, { dialog: envelope.dialog, httpStatus: response.status, envelope });
  }
}
