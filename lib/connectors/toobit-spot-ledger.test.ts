import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { parseToobitSpotFill } from './toobit-spot-ledger';
import { DirectSpotLedgerError } from './spot-ledger-values';
import { reviewCcxtSpotHistory } from './ccxt-spot-ledger';
import { readSpotHistoryRaw, type SpotHistoryAdapter } from './spot-history.server';
import { spotHistoryResultSchema } from './spot-history';
import { syntheticToobitSpotHistory } from '@/lib/testing/toobit-spot-ledger-fixtures';

const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const when = Date.parse('2026-09-08T03:00:00Z');
function raw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '9007199254740993',
    orderId: '9007199254740995',
    matchOrderId: '9007199254740996',
    ticketId: '9007199254740997',
    symbol: 'BTCUSDT',
    symbolName: 'BTCUSDT',
    time: String(when),
    isBuyer: true,
    isMaker: false,
    price: '0.300',
    qty: '0.600',
    commission: '0.010',
    commissionAsset: 'USDT',
    feeAmount: '0.01',
    feeCoinId: 'USDT',
    fee: { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '1e-2' },
    makerRebate: '0',
    ...overrides,
  };
}

describe('strict Toobit private spot execution source contract', () => {
  it('preserves original fields, checks three aliases and asks for one derived gross', () => {
    const source = raw(),
      before = structuredClone(source);
    expect(parseToobitSpotFill(source, 'BTC/USDT')).toEqual({
      tradeId: '9007199254740993',
      orderId: '9007199254740995',
      time: when,
      side: 'buy',
      price: '0.300',
      amount: '0.600',
      cost: null,
      fee: '0.010',
      feeCurrency: 'USDT',
    });
    expect(source).toEqual(before);
  });
  it('requires no optional sample metadata to retain a sell execution', () => {
    const source = raw({ isBuyer: false });
    for (const key of ['isMaker', 'symbolName', 'matchOrderId', 'ticketId']) delete source[key];
    expect(parseToobitSpotFill(source, 'BTC/USDT')).toMatchObject({ side: 'sell', cost: null });
  });
  it('accepts explicit zero fee and fee in a different asset without netting', () => {
    expect(
      parseToobitSpotFill(
        raw({
          commission: '+0',
          commissionAsset: 'BTC',
          feeAmount: '0.000',
          feeCoinId: 'BTC',
          fee: { feeCoinId: 'BTC', feeCoinName: 'BTC', fee: '0e8' },
          makerRebate: '0.0',
        }),
        'BTC/USDT',
      ),
    ).toMatchObject({ fee: '+0', feeCurrency: 'BTC' });
  });
  it('preserves exact source scientific decimals', () => {
    expect(parseToobitSpotFill(raw({ price: '1e-8', qty: '.5' }), 'BTC/USDT')).toMatchObject({
      price: '1e-8',
      amount: '.5',
    });
  });
  it.each([
    'id',
    'orderId',
    'symbol',
    'time',
    'isBuyer',
    'price',
    'qty',
    'commission',
    'commissionAsset',
    'feeAmount',
    'feeCoinId',
    'fee',
    'makerRebate',
  ])('rejects missing %s without defaulting or substituting', (field) => {
    const source = raw();
    delete source[field];
    expect(() => parseToobitSpotFill(source, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['feeCoinId', 'feeCoinName', 'fee'])('rejects a missing nested fee.%s', (field) => {
    const source = raw();
    delete (source.fee as Record<string, unknown>)[field];
    expect(() => parseToobitSpotFill(source, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each([
    ['id', '0'],
    ['id', '1e3'],
    ['id', '+1'],
    ['id', '1.0'],
    ['id', '01'],
    ['id', '1'.repeat(41)],
    ['orderId', '-1'],
    ['orderId', ''],
    ['matchOrderId', null],
    ['ticketId', 'garbage'],
    ['time', '1788793200000.1'],
    ['time', '1e12'],
    ['time', '-1'],
    ['time', '9007199254740992'],
    ['time', '8640000000000001'],
    ['time', 1788836400000],
    ['symbol', 'BTC_USDT'],
    ['symbol', 'ETHUSDT'],
    ['symbol', 'btcusdt'],
    ['symbolName', 'ETHUSDT'],
    ['isBuyer', 'true'],
    ['isBuyer', 1],
    ['isBuyer', null],
    ['isMaker', 'false'],
    ['commissionAsset', 'usdt'],
    ['commissionAsset', 'USDT/BTC'],
    ['commissionAsset', ''],
    ['feeCoinId', 'BTC'],
    ['commission', '0.011'],
    ['feeAmount', '0.02'],
    ['makerRebate', '0.01'],
    ['makerRebate', '-0.01'],
    ['makerRebate', '-0'],
    ['makerRebate', true],
  ])('rejects unsupported %s=%j', (field, value) => {
    expect(() => parseToobitSpotFill(raw({ [field]: value }), 'BTC/USDT')).toThrow(
      DirectSpotLedgerError,
    );
  });
  it.each([
    null,
    [],
    '0.01',
    0.01,
    { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '0.02' },
    { feeCoinId: 'BTC', feeCoinName: 'USDT', fee: '0.01' },
    { feeCoinId: 'USDT', feeCoinName: 'Tether', fee: '0.01' },
    { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: 0.01 },
    { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '0.01', rebate: '0' },
    { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '0.01', other: {} },
  ])('rejects unsupported nested fee %j', (fee) => {
    expect(() => parseToobitSpotFill(raw({ fee }), 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it.each(['price', 'qty', 'commission', 'feeAmount', 'makerRebate'])(
    'rejects malformed, negative, or lossy %s',
    (field) => {
      for (const value of [
        '1junk',
        '1.2.3',
        '1,000',
        '-0.1',
        '-0',
        'Infinity',
        'NaN',
        ' ',
        '',
        '0x10',
        '1000000000000001',
        '1e-9999',
        '0.100000000000000000001',
        true,
        null,
        1,
      ]) {
        expect(
          () => parseToobitSpotFill(raw({ [field]: value }), 'BTC/USDT'),
          `${field}=${String(value)}`,
        ).toThrow(DirectSpotLedgerError);
      }
    },
  );
  it.each(['price', 'qty'])('rejects zero %s', (field) => {
    expect(() => parseToobitSpotFill(raw({ [field]: '0' }), 'BTC/USDT')).toThrow(
      DirectSpotLedgerError,
    );
  });
  it.each([
    'type',
    'side',
    'realizedPnl',
    'quoteQty',
    'isSelfTrade',
    'discountFee',
    'fees',
    'ibm',
    'm',
    'extra',
  ])('rejects unreviewed field %s', (field) => {
    expect(() => parseToobitSpotFill(raw({ [field]: '0' }), 'BTC/USDT')).toThrow(
      DirectSpotLedgerError,
    );
  });
  it.each(['BTCUSDT', 'btc/USDT', 'BTC/USDT/JUNK', 'BTC/BTC', '/USDT'])(
    'rejects invalid requested symbol %s',
    (symbol) => {
      expect(() => parseToobitSpotFill(raw(), symbol)).toThrow(DirectSpotLedgerError);
    },
  );
  it.each([null, [], 'invalid', new Date(when)])('rejects non-source input %j', (value) => {
    expect(() => parseToobitSpotFill(value, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it('rejects inherited fields and prototype keys', () => {
    expect(() => parseToobitSpotFill(Object.create(raw()), 'BTC/USDT')).toThrow(
      DirectSpotLedgerError,
    );
    const source = raw();
    Object.defineProperty(source, '__proto__', { value: 'unknown', enumerable: true });
    expect(() => parseToobitSpotFill(source, 'BTC/USDT')).toThrow(DirectSpotLedgerError);
  });
  it('keeps raw data out of the error text', () => {
    try {
      parseToobitSpotFill(raw({ commission: 'synthetic-secret-example' }), 'BTC/USDT');
    } catch (error) {
      expect(error).toBeInstanceOf(DirectSpotLedgerError);
      expect(String(error)).not.toContain('synthetic-secret-example');
      return;
    }
    throw new Error('Expected rejection');
  });
});

const library = createRequire(import.meta.url)('ccxt') as typeof import('ccxt').default;
async function capturedPage(changes: Record<string, unknown>[] = [{}]) {
  const adapter = new library.toobit({
    enableRateLimit: false,
    apiKey: 'synthetic-only-key',
    secret: 'synthetic-only-secret',
  });
  adapter.setMarkets([
    {
      id: 'BTCUSDT',
      symbol: 'BTC/USDT',
      base: 'BTC',
      quote: 'USDT',
      baseId: 'BTC',
      quoteId: 'USDT',
      type: 'spot',
      spot: true,
      margin: false,
      contract: false,
      swap: false,
      future: false,
      option: false,
      active: true,
      precision: { amount: 8, price: 2 },
      limits: { amount: {}, price: {}, cost: {} },
      info: {},
    },
  ]);
  adapter.loadMarkets = async () => adapter.markets!;
  const rows = changes.map((change, index) =>
    raw({
      id: String(index + 1),
      orderId: '2',
      time: when,
      fee: { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: 0.01 },
      ...change,
    }),
  );
  const body = JSON.stringify(rows)
    // Literal numeric IDs exercise the actual transport capture before CCXT.
    .replaceAll('"id":"1"', '"id":9007199254740993')
    .replaceAll('"orderId":"2"', '"orderId":9007199254740995');
  const fetcher = vi.fn(
    async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
  );
  const page = await readSpotHistoryRaw(
    {
      ownerId: owner,
      exchangeSlug: 'toobit',
      symbol: 'BTC/USDT',
      startDate: '2026-09-08',
      endDate: '2026-09-08',
      readOnlyConfirmation: true,
      credentials: { apiKey: 'synthetic-only-key', secret: 'synthetic-only-secret' },
    },
    {
      now: () => Date.parse('2026-09-09T12:00:00Z'),
      createAdapter: async () => adapter as unknown as SpotHistoryAdapter,
      fetch: fetcher,
      requestBudget: async () => ({ ok: true }),
    },
  );
  return { page, fetcher };
}

describe('actual pinned Toobit adapter → raw reader → strict spot ledger converter', () => {
  it('uses only the private spot route and preserves numeric IDs and nested fee tokens', async () => {
    expect(library.version).toBe('4.5.78');
    const { page, fetcher } = await capturedPage();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe('https://api.toobit.com/api/v1/account/trades');
    expect(options.method).toBe('GET');
    expect(request.searchParams.get('startTime')).toBe(String(page.requestedRange.startTime));
    expect(request.searchParams.get('limit')).toBe('100');
    expect(request.searchParams.get('symbol')).toBe('BTCUSDT');
    expect(request.searchParams.has('type')).toBe(false);
    expect(request.searchParams.has('paginate')).toBe(false);
    expect(request.searchParams.get('signature')).toMatch(/^[a-f0-9]{64}$/);
    expect(page.records[0].rawStatus).toBe('source-row');
    expect(page.records[0].jsonNumberPaths).toEqual(
      expect.arrayContaining(['/id', '/orderId', '/time', '/fee/fee']),
    );
    const native = JSON.parse(page.records[0].rawJson!);
    expect(native).toMatchObject({
      id: '9007199254740993',
      orderId: '9007199254740995',
      fee: { fee: '0.01' },
    });
    expect(parseToobitSpotFill(native, 'BTC/USDT')).toMatchObject({
      tradeId: '9007199254740993',
      fee: '0.010',
      cost: null,
    });
    const before = JSON.stringify(page),
      reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed).toMatchObject({ exchange: 'Toobit', derivedGross: true });
    expect(reviewed.transactions).toHaveLength(1);
    expect(reviewed.transactions[0]).toMatchObject({
      id: 'toobit:BTC/USDT:9007199254740993',
      type: 'BUY',
      pricePerUnit: 0.3,
      amount: 0.6,
      total: 0.18,
      fee: 0.01,
      feeCurrency: 'USDT',
      source: {
        kind: 'api',
        market: 'BTC/USDT',
        tradeId: '9007199254740993',
        orderId: '9007199254740995',
        accountId: `credential:${page.credentialFingerprint}`,
      },
    });
    expect(page.coverage).toBe('unverified');
    expect(page.taxImport).toBe(false);
    expect(JSON.stringify(page)).toBe(before);
  });
  it('accepts explicit sell and zero fee, and does not merge different fills with equal economics', async () => {
    const zero = {
      isBuyer: false,
      commission: '0',
      feeAmount: '0',
      fee: { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '0.0' },
    };
    const { page } = await capturedPage([zero, zero]);
    const reviewed = reviewCcxtSpotHistory(page);
    expect(reviewed.transactions).toHaveLength(2);
    expect(new Set(reviewed.transactions.map((tx) => tx.source!.tradeId)).size).toBe(2);
    expect(reviewed.transactions.every((tx) => tx.type === 'SELL' && tx.fee === 0)).toBe(true);
  });
  it('does not accept CCXT inferred sell when native isBuyer is absent', async () => {
    const { page } = await capturedPage([{ isBuyer: undefined }]);
    expect(page.records[0].side).toBe('sell');
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
  });
  it.each([
    { commission: undefined },
    { commission: '0.02' },
    { commissionAsset: 'BTC' },
    { fee: undefined },
    { fee: { feeCoinId: 'USDT', feeCoinName: 'USDT', fee: '0.02' } },
    { feeAmount: '-0.01' },
    { makerRebate: undefined },
    { makerRebate: '0.01' },
    { id: undefined },
    { orderId: undefined },
    { isBuyer: 'true' },
    { type: 'LIMIT' },
    { qty: '0.100000000000000000001' },
    { price: '0' },
  ])(
    'rejects the complete page with a valid first row and unsupported raw fields %j',
    async (change) => {
      const { page } = await capturedPage([{}, change]);
      expect(page.records).toHaveLength(2);
      const before = JSON.stringify(page);
      expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
      expect(JSON.stringify(page)).toBe(before);
    },
  );
  it('rejects reused fill IDs instead of partially importing a page', async () => {
    const { page } = await capturedPage([{}, { id: '1' }]);
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
  });
  it.each(['id', 'orderId', 'side', 'cost', 'price', 'amount'])(
    'rejects mismatched CCXT projection %s',
    async (field) => {
      const { page } = await capturedPage();
      Object.assign(page.records[0], { [field]: field === 'side' ? 'sell' : '2' });
      expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    },
  );
  it('rejects an extra projected fee and altered fee currency', async () => {
    const { page } = await capturedPage();
    page.records[0].fees.push({ currency: 'USDT', cost: '0.01' });
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    page.records[0].fees = [{ currency: 'BTC', cost: '0.01' }];
    expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
  });
  it.each(['/fee/missing', '/fee', '/fee/fee/extra', '/__proto__/fee', '/fee/__proto__'])(
    'rejects an invalid nested numeric pointer %s',
    async (pointer) => {
      const { page } = await capturedPage();
      page.records[0].jsonNumberPaths.push(pointer);
      expect(() => reviewCcxtSpotHistory(page)).toThrow(DirectSpotLedgerError);
    },
  );
  it('provides a fixture with the same validated source shape and derived economics', () => {
    const page = syntheticToobitSpotHistory(owner);
    expect(spotHistoryResultSchema.safeParse(page).success).toBe(true);
    expect(reviewCcxtSpotHistory(page)).toMatchObject({
      exchange: 'Toobit',
      derivedGross: true,
      transactions: [{ pricePerUnit: 30000, amount: 0.1, total: 3000, fee: 0.01 }],
    });
    const scoped = syntheticToobitSpotHistory(owner, {
      symbol: 'ETH/USDC',
      startDate: '2026-09-09',
      endDate: '2026-09-10',
    });
    expect(reviewCcxtSpotHistory(scoped).transactions[0]).toMatchObject({
      coin: 'ETH',
      quoteCurrency: 'USDC',
      feeCurrency: 'USDT',
    });
  });
});
