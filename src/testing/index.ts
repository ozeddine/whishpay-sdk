/**
 * An in-memory stand-in for the Whish Pay API, for tests and local development.
 * Its responses mirror what the Whish sandbox returns.
 *
 * @example
 * import { Whish } from 'whishpay-sdk';
 * import { createMockWhish } from 'whishpay-sdk/testing';
 *
 * const mock = createMockWhish();
 * const whish = new Whish({ ...config, fetch: mock.fetch });
 * const { externalId } = await whish.payments.create({ ... });
 * mock.simulateSuccess(externalId);
 */

type MockStatus = 'pending' | 'success' | 'failed' | 'refunded' | 'unknown';

export interface MockPayment {
  externalId: string;
  currency: string;
  amount: string;
  status: MockStatus;
  collectUrl: string;
  /** The create request exactly as received. */
  request: Record<string, unknown>;
  payerPhoneNumber: string;
}

export interface MockRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

export type MockFault =
  /** Reject the fetch call, as a dropped connection would. */
  | 'network'
  /** Reject the fetch call with a TimeoutError, as an exceeded timeout would. */
  | 'timeout'
  /** Answer `status: false` with this code, for example `'500'`. */
  | { code: string; message?: string }
  /** Answer with a non-JSON page and this HTTP status. */
  | { http: number };

export interface MockWhishOptions {
  /** When set, requests with other credentials get `auth.session_not_exist`. */
  credentials?: { channel: string; secret: string };
  /** Starting balances. Default `{ USD: 1000, LBP: 0 }`. */
  balances?: Partial<Record<'USD' | 'LBP', number>>;
  /** Whether the caller's IP counts as registered for refunds. Default `true`. */
  refundsAllowed?: boolean;
}

export interface MockWhish {
  /** Pass as the `fetch` option of `new Whish(...)`. */
  fetch: typeof fetch;
  /** Every payment created so far, by `externalId`. */
  payments: Map<string, MockPayment>;
  /** Every request received, oldest first. */
  requests: MockRequest[];
  /** Marks a payment paid, as the sandbox "Simulate Success" button does. */
  simulateSuccess(externalId: string, payerPhoneNumber?: string): void;
  /** A failed attempt. The payment stays `pending` until it expires. */
  simulateFailure(externalId: string): void;
  /** The link ran out unpaid: status becomes `failed`. */
  expire(externalId: string): void;
  /** Makes the next `times` requests fail in the given way. */
  failNext(fault: MockFault, times?: number): void;
  reset(): void;
}

const LOCAL = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]|.+\.localhost)$/;
const URL_FIELDS = ['successCallbackUrl', 'failureCallbackUrl', 'successRedirectUrl', 'failureRedirectUrl'];

const apiPath = (url: URL) => url.pathname.replace(/^.*\/itel-service\/api/, '');

/** Key order does not make two request bodies different. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const ok = (data: unknown, retrieved = false) =>
  json({
    status: true,
    code: null,
    dialog: null,
    actions: null,
    extra: null,
    ...(retrieved ? { retrieved } : {}),
    data,
  });

const fail = (code: string, message?: string) =>
  json({
    status: false,
    code,
    dialog: { title: 'Error', message: message ?? 'An error has occurred.', yesButton: null, noButton: null },
    actions: null,
    extra: null,
    data: null,
  });

export function createMockWhish(options: MockWhishOptions = {}): MockWhish {
  const payments = new Map<string, MockPayment>();
  const refunded = new Set<string>();
  const requests: MockRequest[] = [];
  const faults: MockFault[] = [];
  const balances = { USD: 1000, LBP: 0, ...options.balances };
  let counter = 0;

  const get = (externalId: string) => {
    const payment = payments.get(externalId);
    if (!payment) throw new Error(`mock Whish: no payment with externalId "${externalId}"`);
    return payment;
  };

  const handle = (method: string, url: URL, headers: Headers, body: Record<string, unknown> | null): Response => {
    if (
      options.credentials &&
      (headers.get('channel') !== options.credentials.channel || headers.get('secret') !== options.credentials.secret)
    ) {
      return fail('auth.session_not_exist', 'Please sign in again. You have been signed out.');
    }
    const path = apiPath(url);

    if (method === 'GET' && path === '/payment/account/balance') {
      const currency = url.searchParams.get('currency') ?? 'LBP';
      if (currency !== 'USD' && currency !== 'LBP') return fail('currency.not_supported');
      return ok({ balance: balances[currency] });
    }

    if (method !== 'POST' || !body) return new Response('Not Found', { status: 404 });
    const externalId = String(body.externalId ?? '');
    const currency = String(body.currency ?? '');

    if (path === '/payment/whish') {
      for (const field of URL_FIELDS) {
        let host = '';
        try {
          host = new URL(String(body[field])).hostname;
        } catch {
          return fail('400');
        }
        if (LOCAL.test(host)) {
          return new Response('<html><body><h1>403 Forbidden</h1></body></html>', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          });
        }
      }
      if (currency !== 'USD' && currency !== 'LBP') {
        return fail('currency.not_supported', `${currency} currency is not supported`);
      }
      if (!externalId || body.amount == null) return fail('400');

      const existing = payments.get(externalId);
      if (existing) {
        const same = canonicalJson(existing.request) === canonicalJson(body);
        return ok(same ? { collectUrl: existing.collectUrl } : null, true);
      }
      const payment: MockPayment = {
        externalId,
        currency,
        amount: String(body.amount),
        status: 'pending',
        collectUrl: `https://mock.whish.invalid/pay/${(++counter).toString(36).padStart(7, '0')}`,
        request: body,
        payerPhoneNumber: '',
      };
      payments.set(externalId, payment);
      return ok({ collectUrl: payment.collectUrl });
    }

    if (path === '/payment/collect/status') {
      const payment = payments.get(externalId);
      if (!payment || payment.currency !== currency) return fail('external_id.not_exists');
      return ok({ collectStatus: payment.status, payerPhoneNumber: payment.payerPhoneNumber });
    }

    if (path === '/payment/whish/refund') {
      if (options.refundsAllowed === false) return fail('auth.error');
      if (!externalId || !currency || !String(body.refundReason ?? '').trim()) return fail('bad.request');
      const payment = payments.get(externalId);
      if (!payment || payment.currency !== currency) return fail('external_id.not_exists');
      if (refunded.has(externalId)) return ok(null, true);
      if (payment.status !== 'success') return fail('whishpay.tx.invalid_state');
      payment.status = 'refunded';
      refunded.add(externalId);
      return ok(null);
    }

    return new Response('Not Found', { status: 404 });
  };

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.signal?.aborted) throw init.signal.reason;
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === 'GET' ? '' : await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    requests.push({
      method: request.method,
      path: apiPath(url) + url.search,
      headers: Object.fromEntries(request.headers),
      body,
    });

    const fault = faults.shift();
    if (fault === 'network') throw new TypeError('fetch failed');
    if (fault === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    if (fault && 'http' in fault) return new Response('<html>error</html>', { status: fault.http });
    if (fault) return fail(fault.code, fault.message);

    return handle(request.method, url, request.headers, body);
  };

  return {
    fetch: mockFetch as typeof fetch,
    payments,
    requests,
    simulateSuccess(externalId, payerPhoneNumber = '96170000000') {
      Object.assign(get(externalId), { status: 'success', payerPhoneNumber });
    },
    simulateFailure(externalId) {
      get(externalId);
    },
    expire(externalId) {
      const payment = get(externalId);
      if (payment.status === 'pending') payment.status = 'failed';
    },
    failNext(fault, times = 1) {
      for (let i = 0; i < times; i++) faults.push(fault);
    },
    reset() {
      payments.clear();
      refunded.clear();
      requests.length = 0;
      faults.length = 0;
      counter = 0;
    },
  };
}
