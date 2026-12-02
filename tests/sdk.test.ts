import { inspect } from 'node:util';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  Whish,
  WhishApiError,
  WhishConfigError,
  WhishError,
  WhishIdempotencyError,
  WhishNetworkError,
  WhishPendingError,
  WhishResponseError,
  WhishTimeoutError,
  WhishValidationError,
  describeErrorCode,
  generateExternalId,
  toAmount,
  type CodeInfo,
  type WhishConfig,
} from '../src/index';
import { createMockWhish } from '../src/testing/index';

const SECRET = 'test-secret-value';
const mock = createMockWhish({ credentials: { channel: '123', secret: SECRET } });

const config = (overrides: Partial<WhishConfig> = {}): WhishConfig => ({
  channel: '123',
  secret: SECRET,
  websiteUrl: 'shop.example',
  environment: 'sandbox',
  userAgent: { name: 'Test Shop', version: '1.0', website: 'https://shop.example', email: 'dev@shop.example' },
  fetch: mock.fetch,
  retryDelayMs: 0,
  ...overrides,
});

const payment = (overrides: Record<string, unknown> = {}) => ({
  amount: '25.00',
  currency: 'USD' as const,
  externalId: generateExternalId(),
  invoice: 'Order 1',
  successCallbackUrl: 'https://shop.example/api/whish/success',
  failureCallbackUrl: 'https://shop.example/api/whish/failure',
  successRedirectUrl: 'https://shop.example/thanks',
  failureRedirectUrl: 'https://shop.example/retry',
  ...overrides,
});

beforeEach(() => mock.reset());

describe('toAmount', () => {
  it('normalises valid amounts', () => {
    expect(toAmount('25', 'USD')).toBe('25.00');
    expect(toAmount('25.5', 'USD')).toBe('25.50');
    expect(toAmount(25.5, 'USD')).toBe('25.50');
    expect(toAmount('007.10', 'USD')).toBe('7.10');
    expect(toAmount('0.50', 'USD')).toBe('0.50');
    expect(toAmount('150000', 'LBP')).toBe('150000');
    expect(toAmount(150000, 'LBP')).toBe('150000');
  });

  it.each([
    ['5.123', 'USD'],
    [0.1 + 0.2, 'USD'],
    ['1500.5', 'LBP'],
    [1500.5, 'LBP'],
    ['0', 'USD'],
    ['0.00', 'USD'],
    [0, 'USD'],
    [-0, 'USD'],
    ['-5', 'USD'],
    [-5, 'USD'],
    [-150000, 'LBP'],
    [-1e21, 'USD'],
    [Number.NEGATIVE_INFINITY, 'USD'],
    [Number.POSITIVE_INFINITY, 'USD'],
    ['1e3', 'USD'],
    ['', 'USD'],
    [Number.NaN, 'USD'],
    ['5', 'AED'],
  ] as const)('rejects %s %s', (value, currency) => {
    expect(() => toAmount(value, currency as 'USD')).toThrow(WhishValidationError);
  });
});

describe('configuration', () => {
  it('requires credentials, environment and user agent', () => {
    expect(() => new Whish(config({ secret: '' }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ environment: undefined as never }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ userAgent: { name: 'x' } as never }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ userAgent: '' }))).toThrow(WhishConfigError);
    expect(
      () => new Whish(config({ userAgent: { name: '   ', version: '1.0', website: 'https://a.com', email: 'a@b.com' } })),
    ).toThrow(WhishConfigError);
  });

  it('rejects invalid header characters without leaking the secret', () => {
    const leakySecret = 'super-secret\nnext-line';
    let caught: unknown;
    try {
      new Whish(config({ secret: leakySecret }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WhishConfigError);
    expect((caught as Error).message).not.toContain('super-secret');
    expect(() => new Whish(config({ channel: '123\r\nX-Injected: 1' }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ userAgent: 'Shop/1.0\nbad' }))).toThrow(WhishConfigError);
  });

  it('validates numeric options and baseUrl upfront', () => {
    expect(() => new Whish(config({ timeoutMs: 0 }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ timeoutMs: -1 }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ timeoutMs: Number.NaN }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ maxRetries: -1 }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ maxRetries: 1.5 }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ maxRetries: Number.NaN }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ retryDelayMs: -1 }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ retryDelayMs: Number.NaN }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ baseUrl: 'not-a-url' }))).toThrow(WhishConfigError);
    expect(() => new Whish(config({ baseUrl: 'ftp://api.whish.money' }))).toThrow(WhishConfigError);
  });

  it('picks the base URL from the environment and trims trailing slashes', () => {
    expect(new Whish(config()).baseUrl).toBe('https://partner.api.sbx.whish.money/itel-service/api');
    expect(new Whish(config({ environment: 'production' })).baseUrl).toBe('https://api.whish.money/itel-service/api');
    expect(new Whish(config({ baseUrl: 'https://custom.whish.test/api///' })).baseUrl).toBe(
      'https://custom.whish.test/api',
    );
  });

  it('accepts a ready-made string User-Agent', async () => {
    await new Whish(config({ userAgent: '  CustomApp/2.0  ' })).balance.get('USD');
    expect(mock.requests[0]!.headers['user-agent']).toBe('CustomApp/2.0');
  });

  it('sends credentials and a formatted User-Agent', async () => {
    await new Whish(config()).balance.get('USD');
    const { headers } = mock.requests[0]!;
    expect(headers.channel).toBe('123');
    expect(headers.websiteurl).toBe('shop.example');
    expect(headers['user-agent']).toBe('TestShop/1.0 (https://shop.example; dev@shop.example)');
  });

  it('never exposes the secret', () => {
    const whish = new Whish(config());
    expect(JSON.stringify(whish)).not.toContain(SECRET);
    expect(inspect(whish)).not.toContain(SECRET);
    expect(Object.values(whish).join()).not.toContain(SECRET);
  });
});

describe('payments.create', () => {
  it('returns a payment link and sends the amount as a string', async () => {
    const whish = new Whish(config());
    const input = payment({ amount: 25 });
    const result = await whish.payments.create(input);
    expect(result).toEqual({ collectUrl: expect.stringContaining('/pay/'), externalId: input.externalId, retrieved: false });
    expect(mock.requests[0]!.body).toMatchObject({ amount: '25.00', externalId: input.externalId });
  });

  it('replays an identical request', async () => {
    const whish = new Whish(config());
    const input = payment();
    const first = await whish.payments.create(input);
    const second = await whish.payments.create(input);
    expect(second).toEqual({ ...first, retrieved: true });
  });

  it('throws WhishIdempotencyError with needsNewExternalId when externalId is reused with a different amount', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    const error = await whish.payments.create({ ...input, amount: '99.00' }).catch((e) => e);
    expect(error).toBeInstanceOf(WhishIdempotencyError);
    expect(error).toBeInstanceOf(WhishApiError);
    expect(error).toBeInstanceOf(WhishError);
    expect(error).toMatchObject({ code: 'idempotency.conflict', retryable: false, needsNewExternalId: true });
  });

  it('validates before sending', async () => {
    const whish = new Whish(config());
    await expect(whish.payments.create(payment({ amount: '5.123' }))).rejects.toMatchObject({ field: 'amount' });
    await expect(whish.payments.create(payment({ amount: -10 }))).rejects.toMatchObject({ field: 'amount' });
    await expect(whish.payments.create(payment({ currency: 'AED' }))).rejects.toMatchObject({ field: 'currency' });
    await expect(whish.payments.create(payment({ externalId: '' }))).rejects.toMatchObject({ field: 'externalId' });
    for (const badUrl of [
      'http://localhost:3000/cb',
      'http://localhost./cb',
      'http://sub.localhost/cb',
      'http://127.0.0.2/cb',
      'http://[::]:3000/cb',
      'http://192.168.1.10/cb',
      'http://10.0.0.1/cb',
      'http://172.16.0.1/cb',
      'http://169.254.169.254/cb',
      'http://app.local/cb',
      'javascript:alert(1)',
    ]) {
      await expect(whish.payments.create(payment({ successCallbackUrl: badUrl }))).rejects.toMatchObject({
        field: 'successCallbackUrl',
      });
    }
    expect(mock.requests).toHaveLength(0);
  });

  it('retries timeouts and HTTP 5xx non-JSON responses', async () => {
    const whish = new Whish(config({ maxRetries: 1 }));
    mock.failNext('timeout', 2);
    const timeoutErr = await whish.payments.create(payment()).catch((e) => e);
    expect(timeoutErr).toBeInstanceOf(WhishTimeoutError);
    expect(timeoutErr).toBeInstanceOf(WhishNetworkError);
    expect(mock.requests).toHaveLength(2);

    mock.reset();
    mock.failNext({ http: 502 }, 1);
    const recovered = await whish.payments.create(payment());
    expect(recovered.collectUrl).toBeTruthy();
    expect(mock.requests).toHaveLength(2);
  });

  it('throws no_collect_url with envelope when Whish reports success without a link', async () => {
    const envelope = { status: true, code: null, dialog: null, data: {} };
    const whish = new Whish(
      config({
        fetch: async () => new Response(JSON.stringify(envelope), { status: 200 }),
      }),
    );
    const error = await whish.payments.create(payment()).catch((e) => e);
    expect(error).toBeInstanceOf(WhishApiError);
    expect(error).toMatchObject({ code: 'no_collect_url', envelope });
  });

  it('explains a 403 page from Whish', async () => {
    const whish = new Whish(config());
    mock.failNext({ http: 403 });
    const error = await whish.payments.create(payment()).catch((e) => e);
    expect(error).toBeInstanceOf(WhishResponseError);
    expect(error.message).toContain('public');
    expect(mock.requests).toHaveLength(1);
  });

  it('retries a 500 with the identical body, then succeeds', async () => {
    const whish = new Whish(config());
    mock.failNext({ code: '500' }, 2);
    const result = await whish.payments.create(payment());
    expect(result.collectUrl).toBeTruthy();
    expect(mock.requests).toHaveLength(3);
    expect(mock.requests[2]!.body).toEqual(mock.requests[0]!.body);
  });

  it('throws WhishPendingError when 500 persists', async () => {
    const whish = new Whish(config());
    mock.failNext({ code: '500' }, 3);
    await expect(whish.payments.create(payment())).rejects.toThrow(WhishPendingError);
    expect(mock.requests).toHaveLength(3);
  });

  it('retries network failures and reports them when they persist', async () => {
    const whish = new Whish(config({ maxRetries: 1 }));
    mock.failNext('network', 2);
    await expect(whish.payments.create(payment())).rejects.toThrow(WhishNetworkError);
    expect(mock.requests).toHaveLength(2);
  });

  it('does not retry final errors', async () => {
    const whish = new Whish(config());
    mock.failNext({ code: 'sales.exceeded_daily_limit' });
    const error = await whish.payments.create(payment()).catch((e) => e);
    expect(error).toBeInstanceOf(WhishApiError);
    expect(error).toMatchObject({ code: 'sales.exceeded_daily_limit', retryable: false, needsNewExternalId: true });
    expect(mock.requests).toHaveLength(1);
  });

  it('reports wrong credentials', async () => {
    const whish = new Whish(config({ secret: 'wrong' }));
    await expect(whish.payments.create(payment())).rejects.toMatchObject({ code: 'auth.session_not_exist' });
  });
});

describe('payments.status', () => {
  it('returns each state as a value', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    const ref = { externalId: input.externalId, currency: input.currency };

    expect(await whish.payments.status(ref)).toEqual({ ...ref, status: 'pending', rawStatus: 'pending' });
    mock.simulateFailure(input.externalId);
    expect((await whish.payments.status(ref)).status).toBe('pending');
    mock.simulateSuccess(input.externalId, '96171111111');
    expect(await whish.payments.status(ref)).toMatchObject({ status: 'success', payerPhoneNumber: '96171111111' });
  });

  it('reports failed after expiry without throwing', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    mock.expire(input.externalId);
    expect((await whish.payments.status(input)).status).toBe('failed');
  });

  it('throws for an unknown payment or the wrong currency', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    await expect(whish.payments.status({ externalId: 'nope', currency: 'USD' })).rejects.toMatchObject({
      code: 'external_id.not_exists',
    });
    await expect(whish.payments.status({ externalId: input.externalId, currency: 'LBP' })).rejects.toMatchObject({
      code: 'external_id.not_exists',
    });
  });

  it('treats a persistent 500 on a read as an ordinary API error', async () => {
    const whish = new Whish(config());
    mock.failNext({ code: '500' }, 3);
    const error = await whish.payments.status({ externalId: 'x', currency: 'USD' }).catch((e) => e);
    expect(error).toBeInstanceOf(WhishApiError);
    expect(error).not.toBeInstanceOf(WhishPendingError);
    expect(mock.requests).toHaveLength(3);
  });

  it('waitForResult returns once the payment settles', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    setTimeout(() => mock.simulateSuccess(input.externalId), 20);
    const result = await whish.payments.waitForResult({ ...input, intervalMs: 10, timeoutMs: 2000 });
    expect(result.status).toBe('success');
  });

  it('maps unrecognised collectStatus values to unknown while preserving rawStatus', async () => {
    const whish = new Whish(
      config({
        fetch: async () =>
          new Response(JSON.stringify({ status: true, code: null, dialog: null, data: { collectStatus: 'expired_v2' } }), {
            status: 200,
          }),
      }),
    );
    expect(await whish.payments.status({ externalId: 'ext-1', currency: 'USD' })).toEqual({
      externalId: 'ext-1',
      currency: 'USD',
      status: 'unknown',
      rawStatus: 'expired_v2',
    });
  });

  it('waitForResult returns pending at the timeout', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    const result = await whish.payments.waitForResult({ ...input, intervalMs: 10, timeoutMs: 40 });
    expect(result.status).toBe('pending');
  });

  it('waitForResult validates options, respects pre-aborted signals, and cleans up listeners', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);

    await expect(whish.payments.waitForResult({ ...input, intervalMs: 0 })).rejects.toMatchObject({
      field: 'intervalMs',
    });
    await expect(whish.payments.waitForResult({ ...input, timeoutMs: -1 })).rejects.toMatchObject({
      field: 'timeoutMs',
    });

    const preAborted = new AbortController();
    const reason = new Error('cancelled-early');
    preAborted.abort(reason);
    const before = mock.requests.length;
    await expect(whish.payments.waitForResult({ ...input, signal: preAborted.signal })).rejects.toBe(reason);
    expect(mock.requests).toHaveLength(before);

    const ac = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
      added++;
      return origAdd(...args);
    };
    ac.signal.removeEventListener = (...args: Parameters<AbortSignal['removeEventListener']>) => {
      removed++;
      return origRemove(...args);
    };
    await whish.payments.waitForResult({ ...input, intervalMs: 5, timeoutMs: 30, signal: ac.signal });
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });
});

describe('payments.refund', () => {
  it('validates reason before sending', async () => {
    const whish = new Whish(config());
    await expect(whish.payments.refund({ externalId: 'a', currency: 'USD', reason: '   ' })).rejects.toMatchObject({
      field: 'reason',
    });
    expect(mock.requests).toHaveLength(0);
  });
  it('refunds a successful payment and replays a repeat', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    mock.simulateSuccess(input.externalId);
    const ref = { externalId: input.externalId, currency: input.currency, reason: 'Customer request' };

    expect(await whish.payments.refund(ref)).toEqual({ externalId: input.externalId, retrieved: false });
    expect((await whish.payments.status(ref)).status).toBe('refunded');
    expect((await whish.payments.refund(ref)).retrieved).toBe(true);
  });

  it('rejects refunding an unpaid payment', async () => {
    const whish = new Whish(config());
    const input = payment();
    await whish.payments.create(input);
    await expect(whish.payments.refund({ ...input, reason: 'x' })).rejects.toMatchObject({
      code: 'whishpay.tx.invalid_state',
    });
  });

  it('never retries automatically', async () => {
    const whish = new Whish(config());
    mock.failNext({ code: '500' }, 3);
    await expect(whish.payments.refund({ externalId: 'a', currency: 'USD', reason: 'x' })).rejects.toThrow(
      WhishPendingError,
    );
    expect(mock.requests).toHaveLength(1);
  });
});

describe('balance.get', () => {
  it('returns the balance for a currency', async () => {
    const whish = new Whish(config());
    expect(await whish.balance.get('USD')).toEqual({ currency: 'USD', balance: 1000 });
    expect(mock.requests[0]!.path).toBe('/payment/account/balance?currency=USD');
    await expect(whish.balance.get('AED' as never)).rejects.toThrow(WhishValidationError);
  });

  it('throws no_balance with envelope when balance is missing', async () => {
    const envelope = { status: true, code: null, dialog: null, data: {} };
    const whish = new Whish(
      config({
        fetch: async () => new Response(JSON.stringify(envelope), { status: 200 }),
      }),
    );
    const error = await whish.balance.get('USD').catch((e) => e);
    expect(error).toBeInstanceOf(WhishApiError);
    expect(error).toMatchObject({ code: 'no_balance', envelope });
  });
});

describe('error codes', () => {
  it('describes known and unknown codes safely', () => {
    const known: CodeInfo = describeErrorCode('idempotency.conflict');
    expect(known.needsNewExternalId).toBe(true);
    expect(ERROR_CODES['500'].retryable).toBe(true);
    expect(describeErrorCode('toString')).toEqual({
      hint: 'Unrecognised Whish error code.',
      retryable: false,
      needsNewExternalId: false,
    });
  });
});

describe('callbacks', () => {
  const orders = new Map<string, { currency: 'USD' | 'LBP'; total: string }>();
  const lookup = (id: string) => orders.get(id);

  it('builds a URL that keeps existing parameters and validates inputs', () => {
    const whish = new Whish(config());
    expect(whish.callbacks.buildUrl('https://shop.example/cb?x=1', 'abc', { kind: 'success' })).toBe(
      'https://shop.example/cb?x=1&kind=success&ref=abc',
    );
    expect(() => whish.callbacks.buildUrl('not-a-url', 'abc')).toThrow(WhishValidationError);
    expect(() => whish.callbacks.buildUrl('javascript:alert(1)', 'abc')).toThrow(WhishValidationError);
    expect(() => whish.callbacks.buildUrl('https://shop.example/cb', '   ')).toThrow(WhishValidationError);
  });

  it('verifies a callback against the real status', async () => {
    const whish = new Whish(config());
    const input = payment();
    orders.set(input.externalId, { currency: 'USD', total: '25.00' });
    await whish.payments.create(input);
    const url = whish.callbacks.buildUrl(input.successCallbackUrl, input.externalId);

    // A success callback before the payment has actually succeeded is not trusted.
    expect(await whish.callbacks.verify(url, { lookup })).toMatchObject({ found: true, status: 'pending' });

    mock.simulateSuccess(input.externalId);
    const result = await whish.callbacks.verify(new Request(url), { lookup });
    expect(result).toMatchObject({ found: true, status: 'success', order: { total: '25.00' } });
  });

  it('accepts a path-only URL, as Express provides', async () => {
    const whish = new Whish(config());
    const input = payment();
    orders.set(input.externalId, { currency: 'USD', total: '1.00' });
    await whish.payments.create(input);
    const result = await whish.callbacks.verify(`/api/whish/success?ref=${input.externalId}`, { lookup });
    expect(result.found).toBe(true);
  });

  it('ignores unknown references without calling Whish', async () => {
    const whish = new Whish(config());
    expect(await whish.callbacks.verify('https://shop.example/cb?ref=stranger', { lookup })).toEqual({
      found: false,
      externalId: 'stranger',
    });
    expect(await whish.callbacks.verify('https://shop.example/cb', { lookup })).toEqual({
      found: false,
      externalId: null,
    });
    expect(await whish.callbacks.verify('https://shop.example/cb?ref=%20%20', { lookup })).toEqual({
      found: false,
      externalId: null,
    });
    expect(mock.requests).toHaveLength(0);
  });
});

describe('testing mock', () => {
  it('treats identical create bodies with different key orders as replays', async () => {
    const a = {
      amount: '5.00',
      currency: 'USD',
      externalId: 'key-order-test',
      successCallbackUrl: 'https://shop.example/s',
      failureCallbackUrl: 'https://shop.example/f',
      successRedirectUrl: 'https://shop.example/rs',
      failureRedirectUrl: 'https://shop.example/rf',
    };
    const b = {
      currency: 'USD',
      amount: '5.00',
      externalId: 'key-order-test',
      failureCallbackUrl: 'https://shop.example/f',
      successCallbackUrl: 'https://shop.example/s',
      failureRedirectUrl: 'https://shop.example/rf',
      successRedirectUrl: 'https://shop.example/rs',
    };
    const url = 'https://partner.api.sbx.whish.money/itel-service/api/payment/whish';
    const headers = { channel: '123', secret: SECRET, 'content-type': 'application/json' };
    const first = (await (await mock.fetch(url, { method: 'POST', headers, body: JSON.stringify(a) })).json()) as {
      data: { collectUrl: string };
    };
    const second = (await (await mock.fetch(url, { method: 'POST', headers, body: JSON.stringify(b) })).json()) as {
      retrieved: boolean;
      data: { collectUrl: string };
    };
    expect(second.retrieved).toBe(true);
    expect(second.data.collectUrl).toBe(first.data.collectUrl);
  });
});
