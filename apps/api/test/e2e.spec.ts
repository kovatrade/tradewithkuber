import { AppReleasesService } from '../src/app-releases/app-releases.service';
import { Readable } from 'node:stream';
/**
 * End-to-end security & financial-integrity tests against a real PostgreSQL database.
 * Covers: authentication, MFA, step-up, cross-account access (IDOR), role checks,
 * maker-checker, idempotent payments & orders under concurrency, ledger invariants,
 * append-only enforcement, refresh-token reuse detection, GraphQL depth limits.
 */
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { jsonBodyLimits } from '../src/common/body-limits';
import { authenticator } from 'otplib';
import { randomUUID } from 'crypto';
import { execSync } from 'child_process';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { requestContextMiddleware } from '../src/common/request-context';
import { DemoRefreshService } from '../src/auth/demo-refresh.service';
import { MarketDataService } from '../src/market/market-data.service';
import { RiskService } from '../src/risk/risk.service';
import { EodCutService } from '../src/risk/eod-cut.service';
import { ActivityLogService } from '../src/logging/activity-log.service';
import { archiveDay, verifyArchive } from '../src/logging/archive';
import { DbService } from '../src/db/db';
import { LedgerService } from '../src/ledger/ledger.service';
import { PasswordService } from '../src/auth/password.service';
import { journalEntries, ledgerPostings, orders as orderRows, positions as positionRows, users as userRows } from '../src/db/schema';
import * as tradingWeek from '../src/common/trading-week';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sessionStatus } from '../src/trading/market-hours';
import { ConfigService } from '../src/config-mgmt/config.service';
import { AlgoRunnerService } from '../src/algo/algo-runner.service';
import { pubsub, TOPIC } from '../src/notifications/notifications.service';
import { decryptField, encryptField, needsRotation, resetKeyRing } from '../src/common/crypto';

jest.setTimeout(120_000);

let app: INestApplication;
let url: string;
let pg: Pool;
const PW = process.env.SEED_PASSWORD!;
const CONTRACT_EXPIRY = new Date(Date.now() + 30 * 24 * 3600_000);
const CONTRACT_LABEL = `${String(CONTRACT_EXPIRY.getUTCDate()).padStart(2, '0')}${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][CONTRACT_EXPIRY.getUTCMonth()]}${CONTRACT_EXPIRY.getUTCFullYear()}`;
let fundPayeeId: string;
const fundProof = `data:image/png;base64,${Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(120)]).toString('base64')}`;
const fundEvidence = (utr = 'TEST1' + randomUUID().replace(/-/g, '').slice(0, 11)) => ({ payeeAccountId: fundPayeeId, utr: utr.toUpperCase(), payerName: 'Test Payer', paidAt: new Date(Date.now() - 60_000).toISOString(), proof: fundProof });

type Res = { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> };

async function gql(query: string, variables: Record<string, unknown> = {}, opts: { token?: string; stepUp?: string; mobile?: boolean; ua?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': opts.ua ?? 'jest-e2e',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.stepUp ? { 'x-step-up': opts.stepUp } : {}),
      ...(opts.mobile !== false ? { 'x-client': 'mobile' } : {}),
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  return r.json() as Promise<Res>;
}
const code = (r: Res) => r.errors?.[0]?.extensions?.code;

const tokenCache = new Map<string, Awaited<ReturnType<typeof freshLogin>>>();
/** Cached login (the API rate-limits logins, which the tests also exercise). */
async function login(username: string) {
  if (!tokenCache.has(username)) {
    const t = await freshLogin(username);
    if (t.user.role === 'TRADER') await acceptConsent(t.accessToken); // traders accept the rules once per session before trading
    tokenCache.set(username, t);
  }
  return tokenCache.get(username)!;
}
async function acceptConsent(token: string) {
  const st = await gql(`{ tradingConsentStatus { termsVersion } }`, {}, { token });
  return gql(`mutation($v:String!){ acceptTradingConsent(termsVersion:$v){ id ip acceptedAt } }`, { v: st.data.tradingConsentStatus.termsVersion }, { token });
}
async function freshLogin(username: string, password = PW) {
  const r = await gql(`mutation($u:String!,$p:String!){ login(username:$u,password:$p){ accessToken refreshToken mfaRequired mfaToken user{ id role } } }`, { u: username, p: password });
  if (r.errors) throw new Error(`${username}: ${r.errors[0].message}`);
  return r.data.login as { accessToken: string; refreshToken: string; mfaRequired: boolean; mfaToken: string; user: { id: string; role: string } };
}

const secrets: Record<string, string> = {};
const adminCache = new Map<string, { token: string; id: string }>();
async function adminLogin(username: string, fresh = false) {
  if (!fresh && adminCache.has(username)) return adminCache.get(username)!;
  const r = await adminLoginRaw(username);
  adminCache.set(username, r);
  return r;
}
/** Admin login: enrol MFA on first use, afterwards complete the TOTP challenge. */
async function adminLoginRaw(username: string) {
  const first = await freshLogin(username);
  if (!first.mfaRequired) {
    const en = await gql(`mutation{ beginMfaEnrollment{ secret } }`, {}, { token: first.accessToken });
    secrets[username] = en.data.beginMfaEnrollment.secret;
    const ok = await gql(`mutation($c:String!){ confirmMfaEnrollment(code:$c) }`, { c: authenticator.generate(secrets[username]) }, { token: first.accessToken });
    expect(ok.data.confirmMfaEnrollment).toBe(true);
    return { token: first.accessToken, id: first.user.id };
  }
  const r = await gql(`mutation($t:String!,$c:String!){ completeMfaLogin(mfaToken:$t, code:$c){ accessToken user{ id } } }`, { t: first.mfaToken, c: authenticator.generate(secrets[username]) });
  return { token: r.data.completeMfaLogin.accessToken, id: r.data.completeMfaLogin.user.id };
}
const stepUpCache = new Map<string, string>();
async function stepUp(token: string, username: string) {
  if (stepUpCache.has(token)) return stepUpCache.get(token)!;
  const r = await gql(`mutation($p:String!){ stepUp(password:$p){ token } }`, { p: PW }, { token });
  stepUpCache.set(token, r.data.stepUp.token);
  return r.data.stepUp.token as string;
}

const OPEN_POLICY = { SUPER_ADMIN: { maxConcurrent: 0, onLimit: 'ask', idleMinutes: 30, maxHours: 12 }, BROKER: { maxConcurrent: 0, onLimit: 'ask', idleMinutes: 120, maxHours: 24 }, TRADER: { maxConcurrent: 0, onLimit: 'ask', idleMinutes: 480, maxHours: 24 } };
/** Test helper: approve a config value directly (the maker-checker flow itself is tested separately). */
async function setConfig(key: string, value: unknown) {
  const p = pg ?? new Pool({ connectionString: process.env.DATABASE_URL });
  await p.query(`UPDATE config_versions SET status = 'SUPERSEDED' WHERE key = $1 AND status IN ('APPROVED','PENDING')`, [key]);
  const { rows } = await p.query(`SELECT coalesce(max(version),0)+1 AS v FROM config_versions WHERE key = $1`, [key]);
  await p.query(`INSERT INTO config_versions (key, version, value, status, reason, decided_at) VALUES ($1, $2, $3, 'APPROVED', 'test setup', now())`, [key, rows[0].v, JSON.stringify(value)]);
  if (!pg) await p.end();
  if (app) app.get(ConfigService).invalidate();
}

const SUMMARY = `query($u:ID){ accountSummary(userId:$u){ balance available marginUsed realizedPnl fees } }`;

beforeAll(async () => {
  const base = process.env.DATABASE_URL!;
  const admin = new Pool({ connectionString: base.replace(/\/[^/]+$/, '/postgres') });
  const db = base.split('/').pop()!.split('?')[0];
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();
  execSync('npx ts-node --transpile-only scripts/migrate.ts', { stdio: 'inherit', env: process.env });
  execSync('npx ts-node --transpile-only scripts/seed.ts', { stdio: 'inherit', env: process.env });
  pg = new Pool({ connectionString: base });
  // Seed symbols have a fixed historical expiry. Keep ordinary test contracts tradable
  // as calendar time advances; individual expiry tests create their own expired contracts.
  await pg.query(`UPDATE instruments SET expiry = $1 WHERE expiry IS NOT NULL`, [CONTRACT_EXPIRY]);
  fundPayeeId = (await pg.query(`INSERT INTO payee_accounts(kind,label,account_name,bank_name,account_number,ifsc,branch,upi_id,status,created_by_id,approved_at) SELECT 'BANK','Test receiving account','K Training','HDFC Bank',$1,'HDFC0001234','Main Branch',$2,'ACTIVE',id,now() FROM users WHERE username='admin' RETURNING id`, [encryptField('50100123456789', 'payee_accounts.account_number'), encryptField('thek@hdfc', 'payee_accounts.upi_id')])).rows[0].id;

  // Most suites sign the same users in many times: start with no concurrent-session limit.
  await setConfig('security.sessionPolicy', OPEN_POLICY);
  app = await NestFactory.create(AppModule, { logger: ['error'], bodyParser: false });
  app.use(requestContextMiddleware);
  app.use(jsonBodyLimits());
  app.use(cookieParser());
  await app.listen(0);
  url = `${await app.getUrl()}/graphql`.replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await pg?.end();
  await app?.close();
});

describe('authentication', () => {
  it('rejects bad passwords with a generic message', async () => {
    const r = await gql(`mutation{ login(username:"trader.one", password:"wrong-password-1A"){ accessToken } }`);
    expect(code(r)).toBe('UNAUTHENTICATED');
    const r2 = await gql(`mutation{ login(username:"no.such.user", password:"wrong-password-1A"){ accessToken } }`);
    expect(r2.errors?.[0].message).toBe(r.errors?.[0].message);
  });

  it('requires authentication for private queries', async () => {
    expect(code(await gql(`{ me { id } }`))).toBe('UNAUTHENTICATED');
    expect(code(await gql(`{ me { id } }`, {}, { token: 'garbage.token.value' }))).toBe('UNAUTHENTICATED');
  });

  it('rotates refresh tokens and revokes the session when an old token is replayed', async () => {
    const t = await freshLogin('trader.two');
    const r1 = await gql(`mutation($r:String){ refresh(refreshToken:$r){ accessToken refreshToken } }`, { r: t.refreshToken });
    expect(r1.data.refresh.refreshToken).not.toBe(t.refreshToken);
    // replay the old token → reuse detected → session revoked
    const replay = await gql(`mutation($r:String){ refresh(refreshToken:$r){ accessToken } }`, { r: t.refreshToken });
    expect(code(replay)).toBe('UNAUTHENTICATED');
    const after = await gql(`mutation($r:String){ refresh(refreshToken:$r){ accessToken } }`, { r: r1.data.refresh.refreshToken });
    expect(code(after)).toBe('UNAUTHENTICATED');
    expect(code(await gql(`{ me { id } }`, {}, { token: r1.data.refresh.accessToken }))).toBe('UNAUTHENTICATED');
  });

  it('creates a demo account via OTP with the configured virtual balance', async () => {
    const req = await gql(`mutation{ requestDemoOtp(phone:"9876543210"){ sentTo devCode } }`);
    expect(req.data.requestDemoOtp.sentTo).toMatch(/\*/);
    const bad = await gql(`mutation{ verifyDemoOtp(phone:"9876543210", code:"000000"){ accessToken } }`);
    expect(code(bad)).toBe('UNAUTHENTICATED');
    const ok = await gql(`mutation($c:String!){ verifyDemoOtp(phone:"9876543210", code:$c){ accessToken user{ username isDemo mode } } }`, { c: req.data.requestDemoOtp.devCode });
    expect(ok.data.verifyDemoOtp.user.isDemo).toBe(true);
    expect(ok.data.verifyDemoOtp.user.mode).toBe('SIMULATED');
    const s = await gql(SUMMARY, {}, { token: ok.data.verifyDemoOtp.accessToken });
    expect(s.data.accountSummary.balance).toBe('500000.00');
    // OTP is single-use
    const again = await gql(`mutation($c:String!){ verifyDemoOtp(phone:"9876543210", code:$c){ accessToken } }`, { c: req.data.requestDemoOtp.devCode });
    expect(code(again)).toBe('UNAUTHENTICATED');
  });
});

describe('authorization (role + resource level)', () => {
  it('blocks traders from admin operations', async () => {
    const t = await login('trader.one');
    expect(code(await gql(`{ adminOverview { traders } }`, {}, { token: t.accessToken }))).toBe('FORBIDDEN');
    expect(code(await gql(`{ users { total } }`, {}, { token: t.accessToken }))).toBe('FORBIDDEN');
  });

  it('prevents IDOR: a trader cannot read another trader by ID', async () => {
    const t1 = await login('trader.one');
    const t3 = await login('trader.three');
    const r = await gql(SUMMARY, { u: t3.user.id }, { token: t1.accessToken });
    expect(code(r)).toBe('NOT_FOUND');
    const o = await gql(`query($u:ID){ orders(userId:$u){ id } }`, { u: t3.user.id }, { token: t1.accessToken });
    expect(code(o)).toBe('NOT_FOUND');
  });

  it('scopes brokers to their own traders only', async () => {
    const b1 = await login('broker.one');
    const t1 = await login('trader.one');
    const t3 = await login('trader.three');
    const list = await gql(`{ users { total items { username } } }`, {}, { token: b1.accessToken });
    const names = list.data.users.items.map((u: any) => u.username).sort();
    expect(names).toEqual(['trader.one', 'trader.two']);
    expect((await gql(SUMMARY, { u: t1.user.id }, { token: b1.accessToken })).data.accountSummary.balance).toBeDefined();
    expect(code(await gql(SUMMARY, { u: t3.user.id }, { token: b1.accessToken }))).toBe('NOT_FOUND');
  });

  it('forces Super Admins to enrol MFA before doing anything privileged', async () => {
    const a = await freshLogin('admin');
    expect(a.mfaRequired).toBe(false);
    expect(code(await gql(`{ adminOverview { traders } }`, {}, { token: a.accessToken }))).toBe('MFA_REQUIRED');
    const admin = await adminLogin('admin', true); // enrols on this session
    // fresh login now demands TOTP
    expect((await freshLogin('admin')).mfaRequired).toBe(true);
    const full = await adminLogin('admin', true);
    expect((await gql(`{ adminOverview { traders brokers } }`, {}, { token: full.token })).data.adminOverview.traders).toBeGreaterThanOrEqual(3);
    expect(admin.id).toBe(full.id);
    await adminLogin('admin');
  });
});

describe('payments: idempotency, maker-checker, step-up', () => {
  it('deduplicates retried requests and posts exactly once', async () => {
    const t = await login('trader.one');
    const key = randomUUID();
    const q = `mutation($k:String!,$p:PaymentEvidenceInput!){ requestPayment(input:{type:DEPOSIT, amount:"50000.50", idempotencyKey:$k,payment:$p}){ id status amount } }`;
    const evidence = fundEvidence();
    const results = await Promise.all(Array.from({ length: 8 }, () => gql(q, { k: key, p: evidence }, { token: t.accessToken })));
    const ids = new Set(results.filter((r) => !r.errors).map((r) => r.data.requestPayment.id));
    expect(ids.size).toBe(1);
    const id = [...ids][0];

    const admin = await adminLogin('admin');
    const approve = `mutation($id:ID!){ approvePayment(id:$id){ status journalId } }`;
    const su = await stepUp(admin.token, 'admin');
    const before = (await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary.balance;
    const approvals = await Promise.all(Array.from({ length: 5 }, () => gql(approve, { id }, { token: admin.token })));
    const journals = new Set(approvals.filter((r) => !r.errors).map((r) => r.data.approvePayment.journalId));
    expect(journals.size).toBe(1);
    const after = (await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary.balance;
    expect(Number(after) - Number(before)).toBeCloseTo(50000.5, 2);
  });

  it('allows the Super Admin to post a deposit they requested for a trader', async () => {
    const admin = await adminLogin('admin');
    const checker = await adminLogin('admin');
    const t2 = await login('trader.two');
    const r = await gql(`mutation($u:ID,$k:String!,$p:PaymentEvidenceInput!){ requestPayment(input:{type:DEPOSIT, amount:"50000.00", idempotencyKey:$k, userId:$u,payment:$p}){ id } }`, { u: t2.user.id, k: randomUUID(), p: fundEvidence() }, { token: admin.token });
    const id = r.data.requestPayment.id;
    const self = await gql(`mutation($id:ID!){ approvePayment(id:$id){ status } }`, { id }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(self.data.approvePayment.status).toBe('POSTED');
    const other = await gql(`mutation($id:ID!){ approvePayment(id:$id){ status } }`, { id }, { token: checker.token, stepUp: await stepUp(checker.token, 'admin') });
    expect(other.data.approvePayment.status).toBe('POSTED');
  });

  it('lets brokers submit only for their own traders', async () => {
    const b1 = await login('broker.one');
    const t1 = await login('trader.one');
    const t3 = await login('trader.three');
    const q = `mutation($u:ID,$k:String!,$p:PaymentEvidenceInput!){ requestPayment(input:{type:DEPOSIT, amount:"60000.00", idempotencyKey:$k, userId:$u,payment:$p}){ id status } }`;
    expect((await gql(q, { u: t1.user.id, k: randomUUID(), p: fundEvidence() }, { token: b1.accessToken })).data.requestPayment.status).toBe('REQUESTED');
    expect(code(await gql(q, { u: t3.user.id, k: randomUUID(), p: fundEvidence() }, { token: b1.accessToken }))).toBe('NOT_FOUND');
  });

  it('refuses add-funds requests below the ₹50,000 minimum', async () => {
    const t = await login('trader.one');
    const q = `mutation($a:String!,$k:String!){ requestPayment(input:{type:DEPOSIT, amount:$a, idempotencyKey:$k}){ id } }`;
    const low = await gql(q, { a: '49999.99', k: randomUUID() }, { token: t.accessToken });
    expect(code(low)).toBe('BAD_USER_INPUT');
    expect(low.errors?.[0].message).toContain('₹50,000');
    expect((await gql(`{ appSettings { minDeposit } }`)).data.appSettings.minDeposit).toBe('50000.00');
  });

  it('refuses withdrawals above the withdrawable balance', async () => {
    const t = await login('trader.three');
    const r = await gql(`mutation($k:String!){ requestPayment(input:{type:WITHDRAWAL, amount:"5000000.00", idempotencyKey:$k}){ id } }`, { k: randomUUID() }, { token: t.accessToken });
    expect(['INSUFFICIENT_FUNDS', 'BAD_USER_INPUT']).toContain(code(r));
  });
});

describe('paper trading', () => {
  const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status fillPrice venue rejectReason } }`;
  let instrumentId: string;
  let market: MarketDataService;

  beforeAll(async () => {
    const { rows } = await pg.query(`SELECT id FROM instruments WHERE symbol = 'ABB26NOVFUT'`);
    instrumentId = rows[0].id;
    market = app.get(MarketDataService);
    market.setPrice(instrumentId, 636450n);
  });

  it('creates exactly one order for concurrent retries with the same idempotency key', async () => {
    const t = await login('trader.two');
    const key = randomUUID();
    const res = await Promise.all(
      Array.from({ length: 10 }, () => gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 10, idempotencyKey: key } }, { token: t.accessToken })),
    );
    const ids = new Set(res.filter((r) => !r.errors).map((r) => r.data.placeOrder.id));
    expect(ids.size).toBe(1);
    const o = res.find((r) => !r.errors)!.data.placeOrder;
    expect(o.status).toBe('FILLED');
    expect(o.venue).toBe('SIMULATED');
  });

  it('charges brokerage per lot on entry and on exit: 1 lot ₹250 + ₹250, 2 lots ₹500 + ₹500', async () => {
    const t = await login('trader.two');
    const fees = async () => Number((await gql(`{ accountSummary { fees } }`, {}, { token: t.accessToken })).data.accountSummary.fees);
    const pv = await gql(`query($i:ID!){ orderPreview(instrumentId:$i, side:BUY, quantity:3){ brokerage } }`, { i: instrumentId }, { token: t.accessToken });
    expect(pv.data.orderPreview.brokerage).toBe('750.00');
    for (const lots of [1, 2]) {
      const before = await fees();
      const buy = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: lots, idempotencyKey: randomUUID() } }, { token: t.accessToken });
      expect(buy.data.placeOrder.status).toBe('FILLED');
      expect(await fees()).toBeCloseTo(before + 250 * lots, 2); // entry
      await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: lots, idempotencyKey: randomUUID() } }, { token: t.accessToken });
      expect(await fees()).toBeCloseTo(before + 500 * lots, 2); // entry + exit
    }
  });

  it('charges ₹2,500 per mega lot on entry and on exit, and the admin can switch an instrument between mini and mega', async () => {
    const t = await login('trader.two');
    const gold = (await pg.query(`SELECT id, lot_class FROM instruments WHERE symbol = 'GOLD26NOVFUT'`)).rows[0];
    expect(gold.lot_class).toBe('MEGA'); // full-size MCX contract
    const fees = async () => Number((await gql(`{ accountSummary { fees } }`, {}, { token: t.accessToken })).data.accountSummary.fees);
    const pv = await gql(`query($i:ID!){ orderPreview(instrumentId:$i, side:BUY, quantity:2){ brokerage } }`, { i: gold.id }, { token: t.accessToken });
    expect(pv.data.orderPreview.brokerage).toBe('5000.00');
    const before = await fees();
    expect((await gql(PLACE, { i: { instrumentId: gold.id, side: 'BUY', type: 'MARKET', quantity: 2, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder.status).toBe('FILLED');
    expect(await fees()).toBeCloseTo(before + 5000, 2);
    await gql(PLACE, { i: { instrumentId: gold.id, side: 'SELL', type: 'MARKET', quantity: 2, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(await fees()).toBeCloseTo(before + 10000, 2);
    // Admin switches it to mini: ₹250 per lot from then on.
    const admin = await adminLogin('admin');
    const sw = await gql(`mutation($ids:[ID!]!,$c:String!){ setInstrumentLotClass(instrumentIds:$ids, lotClass:$c){ lotClass } }`, { ids: [gold.id], c: 'MINI' }, { token: admin.token });
    expect(sw.data.setInstrumentLotClass[0].lotClass).toBe('MINI');
    expect((await gql(`query($i:ID!){ orderPreview(instrumentId:$i, side:BUY, quantity:2){ brokerage } }`, { i: gold.id }, { token: t.accessToken })).data.orderPreview.brokerage).toBe('500.00');
    expect(code(await gql(`mutation($ids:[ID!]!,$c:String!){ setInstrumentLotClass(instrumentIds:$ids, lotClass:$c){ lotClass } }`, { ids: [gold.id], c: 'MEGA' }, { token: t.accessToken }))).toBe('FORBIDDEN');
    await gql(`mutation($ids:[ID!]!,$c:String!){ setInstrumentLotClass(instrumentIds:$ids, lotClass:$c){ lotClass } }`, { ids: [gold.id], c: 'MEGA' }, { token: admin.token });
  });

  it('values MCX orders and P/L as price × contract multiplier × lots (GOLD 100, GOLDM 10, SILVER 50, SILVERM 5)', async () => {
    const t = await login('trader.one');
    const id = async (sym: string) => (await pg.query(`SELECT id FROM instruments WHERE symbol = $1`, [sym])).rows[0].id as string;
    const PV = `query($i:ID!,$q:Int!){ orderPreview(instrumentId:$i, side:BUY, quantity:$q){ price value } }`;
    for (const [sym, q, mult] of [['GOLD26NOVFUT', 2, 100], ['GOLDM26NOVFUT', 3, 10], ['SILVER26NOVFUT', 1, 50], ['SILVERM26NOVFUT', 2, 5], ['ABB26NOVFUT', 4, 1]] as const) {
      const pv = (await gql(PV, { i: await id(sym), q }, { token: t.accessToken })).data.orderPreview;
      expect(Number(pv.value)).toBeCloseTo(Number(pv.price) * q * mult, 2);
    }
    const gold = await id('GOLD26NOVFUT');
    const ORD = `query{ orders(limit:5){ id fillPrice realizedPnl } }`;
    const buy = (await gql(PLACE, { i: { instrumentId: gold, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(buy.status).toBe('FILLED');
    const pos = (await gql(`{ positions { instrumentId netQty avgPrice unrealizedPnl ltp instrument { multiplier } } }`, {}, { token: t.accessToken })).data.positions.find((p: { instrumentId: string }) => p.instrumentId === gold);
    expect(pos.instrument.multiplier).toBe(100);
    const sell = (await gql(PLACE, { i: { instrumentId: gold, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    const row = (await gql(ORD, {}, { token: t.accessToken })).data.orders.find((o: { id: string }) => o.id === sell.id);
    expect(Number(row.realizedPnl)).toBeCloseTo((Number(sell.fillPrice) - Number(buy.fillPrice)) * 100, 2);
  });

  it('prices a Mini from its Mega contract: same bid/ask/LTP and expiry, value and P/L at the Mini multiplier', async () => {
    const t = await login('trader.one');
    const row = async (sym: string) => (await pg.query(`SELECT id, expiry, lot_class, price_source_id FROM instruments WHERE symbol = $1`, [sym])).rows[0];
    const silver = await row('SILVER26NOVFUT');
    const mini = await row(`SILVERM-${CONTRACT_LABEL}-LNK`);
    expect(mini).toMatchObject({ lot_class: 'MINI', price_source_id: silver.id });
    expect(new Date(mini.expiry).getTime()).toBe(new Date(silver.expiry).getTime());
    const QQ = `query($i:[ID!]!){ quotes(instrumentIds:$i){ instrumentId ltp bid ask } }`;
    const qs = (await gql(QQ, { i: [silver.id, mini.id] }, { token: t.accessToken })).data.quotes;
    const [a, b] = [qs.find((q: { instrumentId: string }) => q.instrumentId === silver.id), qs.find((q: { instrumentId: string }) => q.instrumentId === mini.id)];
    expect({ ltp: b.ltp, bid: b.bid, ask: b.ask }).toEqual({ ltp: a.ltp, bid: a.bid, ask: a.ask });
    const pv = (await gql(`query($i:ID!){ orderPreview(instrumentId:$i, side:BUY, quantity:2){ price value } }`, { i: mini.id }, { token: t.accessToken })).data.orderPreview;
    expect(Number(pv.value)).toBeCloseTo(Number(pv.price) * 2 * 5, 2);
    const buy = (await gql(PLACE, { i: { instrumentId: mini.id, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(buy.status).toBe('FILLED');
    expect(buy.fillPrice).toBe(a.ask); // filled on the Mega contract's ask
    await gql(PLACE, { i: { instrumentId: mini.id, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
  });

  it('moves a watchlist row on a separate MCX mini contract to the linked Mini (same rate as the Mega)', async () => {
    const t = await login('trader.three');
    const id = async (sym: string) => (await pg.query(`SELECT id FROM instruments WHERE symbol = $1`, [sym])).rows[0].id as string;
    const user = (await pg.query(`SELECT id FROM users WHERE username = 'trader.three'`)).rows[0].id;
    await pg.query(`INSERT INTO watchlist_items (user_id, list_index, instrument_id) VALUES ($1, 1, $2) ON CONFLICT DO NOTHING`, [user, await id('SILVERM26NOVFUT')]);
    await app.get(MarketDataService).reload();
    const W = `query{ watchlist(listIndex:1){ instrument{ symbol } } }`;
    const syms = (await gql(W, {}, { token: t.accessToken })).data.watchlist.map((w: { instrument: { symbol: string } }) => w.instrument.symbol);
    expect(syms).toContain(`SILVERM-${CONTRACT_LABEL}-LNK`);
    expect(syms).not.toContain('SILVERM26NOVFUT');
  });

  it('saves a dragged watchlist order and refuses an order that does not match the list', async () => {
    const t = await login('trader.three');
    const id = async (sym: string) => (await pg.query(`SELECT id FROM instruments WHERE symbol = $1`, [sym])).rows[0].id as string;
    const ADD = `mutation($l:Int!,$i:ID!){ addToWatchlist(listIndex:$l, instrumentId:$i) }`;
    const [g, s, c] = [await id('GOLD26NOVFUT'), await id('SILVER26NOVFUT'), await id('CRUDEOIL26NOVFUT')];
    for (const i of [g, s, c]) await gql(ADD, { l: 2, i }, { token: t.accessToken });
    const W = `query{ watchlist(listIndex:2){ instrument{ id } } }`;
    const order = async () => (await gql(W, {}, { token: t.accessToken })).data.watchlist.map((w: { instrument: { id: string } }) => w.instrument.id);
    expect(await order()).toEqual([g, s, c]);
    const R = `mutation($l:Int!,$ids:[ID!]!){ reorderWatchlist(listIndex:$l, instrumentIds:$ids) }`;
    expect((await gql(R, { l: 2, ids: [c, g, s] }, { token: t.accessToken })).data.reorderWatchlist).toBe(true);
    expect(await order()).toEqual([c, g, s]);
    expect(code(await gql(R, { l: 2, ids: [c, g] }, { token: t.accessToken }))).toBe('BAD_USER_INPUT'); // one missing
    expect(code(await gql(R, { l: 2, ids: [c, g, await id('ABB26NOVFUT')] }, { token: t.accessToken }))).toBe('BAD_USER_INPUT'); // not in this list
    expect(await order()).toEqual([c, g, s]);
  });

  it('lists a Copper Mini (250 kg, Mega rate) next to Copper', async () => {
    const t = await login('trader.three');
    await pg.query(`INSERT INTO instruments (symbol, name, exchange, segment, expiry, lot_size, lot_class, ref_price_minor, tick_minor)
      VALUES ('COPPER-24Nov2026-FUT', 'COPPER NOV FUT', 'MCX', 'COMM', $1, 1, 'MINI', 120000, 5)`, [CONTRACT_EXPIRY]);
    await pg.query(`UPDATE instruments SET lot_label = '250 kg' WHERE symbol = 'COPPER-24Nov2026-FUT'`); // saved wrongly, as in production
    try {
      await app.get(MarketDataService).reload();
      const Q = `query($l:String){ searchInstruments(query:"", category:"MCX", lotClass:$l){ symbol lotLabel lotClass multiplier } }`;
      const mini = (await gql(Q, { l: 'MINI' }, { token: t.accessToken })).data.searchInstruments;
      expect(mini.find((i: { symbol: string }) => i.symbol === `COPPERM-${CONTRACT_LABEL}-LNK`)).toMatchObject({ lotLabel: '250 kg', multiplier: 250 });
      const mega = (await gql(Q, { l: 'MEGA' }, { token: t.accessToken })).data.searchInstruments;
      // Copper is Mega, 2,500 kg: the wrongly saved "Mini · 250 kg" is corrected on reload.
      expect(mega.find((i: { symbol: string }) => i.symbol === 'COPPER-24Nov2026-FUT')).toMatchObject({ multiplier: 2500, lotClass: 'MEGA', lotLabel: '2,500 kg' });
    } finally {
      await pg.query(`DELETE FROM instruments WHERE symbol = $1`, [`COPPERM-${CONTRACT_LABEL}-LNK`]);
      await pg.query(`DELETE FROM instruments WHERE symbol = 'COPPER-24Nov2026-FUT'`);
      await app.get(MarketDataService).reload();
    }
  });

  it('lists the nearest MCX contract under Mega and Mini, whatever lot class a row was saved with', async () => {
    const t = await login('trader.two');
    const Q = `query($l:String){ searchInstruments(query:"", category:"MCX", lotClass:$l){ symbol lotClass } }`;
    // A later GOLD contract saved as MEGA, and the nearest one wrongly saved as MINI.
    await pg.query(`INSERT INTO instruments (symbol, name, exchange, segment, expiry, lot_size, lot_class, ref_price_minor)
      VALUES ('GOLD-05Feb2027-FUT', 'GOLD FEB FUT', 'MCX', 'FUT', '2027-02-05T18:00:00Z', 1, 'MEGA', 12145000)`);
    await pg.query(`UPDATE instruments SET lot_class = 'MINI' WHERE symbol = 'GOLD26NOVFUT'`);
    // SILVER100 is a different, smaller contract that expires sooner: it must not stand in for SILVER (50 kg).
    await pg.query(`INSERT INTO instruments (symbol, name, exchange, segment, expiry, lot_size, lot_class, ref_price_minor)
      VALUES ('SILVER100-20Nov2026-FUT', 'SILVER100 NOV FUT', 'MCX', 'FUT', '2026-11-20T18:00:00Z', 1, 'MEGA', 14830000)`);
    const goldVariants = ['GOLDGUINEA', 'GOLDPETAL', 'GOLDTEN'].map(base => `${base}-SCOPE-FUT`);
    for (const symbol of goldVariants) await pg.query(`INSERT INTO instruments(symbol,name,exchange,segment,expiry,lot_size,lot_class,ref_price_minor) VALUES($1,$1,'MCX','FUT',$2,1,'MINI',100000)`, [symbol, CONTRACT_EXPIRY]);
    try {
      const mega = (await gql(Q, { l: 'MEGA' }, { token: t.accessToken })).data.searchInstruments.map((i: { symbol: string }) => i.symbol);
      expect(mega).toContain('GOLD26NOVFUT');
      expect(mega).not.toContain('GOLD-05Feb2027-FUT');
      expect(mega).not.toContain('GOLDM26NOVFUT');
      expect(mega).toContain('SILVER26NOVFUT');
      expect(mega).not.toContain('SILVER100-20Nov2026-FUT');
      const mini = (await gql(Q, { l: 'MINI' }, { token: t.accessToken })).data.searchInstruments.map((i: { symbol: string }) => i.symbol);
      expect(mini).toContain(`GOLDM-${CONTRACT_LABEL}-LNK`);
      expect(mini).not.toContain('GOLD26NOVFUT');
      const allGold = await gql(`{searchInstruments(query:"GOL",limit:2){symbol}}`, {}, { token: t.accessToken });
      expect(allGold.errors).toBeUndefined();
      expect(allGold.data.searchInstruments.map((i: { symbol: string }) => i.symbol).sort()).toEqual(['GOLD26NOVFUT', `GOLDM-${CONTRACT_LABEL}-LNK`].sort());
      const allGoldUncapped = await gql(`{searchInstruments(query:"GOL",limit:100){symbol}}`, {}, { token: t.accessToken });
      expect(allGoldUncapped.data.searchInstruments).toHaveLength(2);
      const allMcx = (await gql(`{searchInstruments(query:"",category:"MCX",limit:100){id}}`, {}, { token: t.accessToken })).data.searchInstruments;
      const counts = (await gql(`{instrumentCategoryCounts{category count}}`, {}, { token: t.accessToken })).data.instrumentCategoryCounts;
      expect(counts.find((c: { category: string }) => c.category === 'MCX').count).toBe(allMcx.length);
    } finally {
      await pg.query(`DELETE FROM instruments WHERE symbol = ANY($1::text[])`, [goldVariants]);
      await pg.query(`UPDATE instruments SET lot_class = 'MEGA' WHERE symbol = 'GOLD26NOVFUT'`);
      await pg.query(`DELETE FROM instruments WHERE symbol IN ('GOLD-05Feb2027-FUT', 'SILVER100-20Nov2026-FUT')`);
    }
  });

  it('refuses an idempotency key reused for a different order instead of replaying the first one', async () => {
    const t = await login('trader.two');
    const key = randomUUID();
    const a = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 2, idempotencyKey: key } }, { token: t.accessToken });
    expect(a.data.placeOrder.status).toBe('FILLED');
    const same = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 2, idempotencyKey: key } }, { token: t.accessToken });
    expect(same.data.placeOrder.id).toBe(a.data.placeOrder.id);
    const ONE = `query($id:ID!){orders(orderId:$id,limit:1){id}}`;
    const own = await gql(ONE, { id: a.data.placeOrder.id }, { token: t.accessToken });
    expect(own.errors).toBeUndefined();
    expect(own.data.orders).toEqual([{ id: a.data.placeOrder.id }]);
    const other = await login('trader.three');
    expect((await gql(ONE, { id: a.data.placeOrder.id }, { token: other.accessToken })).data.orders).toEqual([]);
    expect(code(await gql(ONE, { id: 'invalid' }, { token: t.accessToken }))).toBe('BAD_USER_INPUT');
    const changed = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 5, idempotencyKey: key } }, { token: t.accessToken });
    expect(code(changed)).toBe('CONFLICT');
    // flatten
    await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: 2, idempotencyKey: randomUUID() } }, { token: t.accessToken });
  });

  it('rejects orders over the per-order quantity limit and logs them', async () => {
    const t = await login('trader.two');
    const r = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 51, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(r.data.placeOrder.status).toBe('REJECTED');
    const rej = await gql(`{ orders(status:[REJECTED]){ id rejectReason } }`, {}, { token: t.accessToken });
    expect(rej.data.orders.length).toBeGreaterThanOrEqual(1);
  });

  it('carries an open position forward only for its owner, holds the CF margin, and drops CF when the quantity changes', async () => {
    await setConfig('trading.carryForwardMarginPerMiniLot', 10000);
    const t = await login('trader.two');
    const buy = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(buy.data.placeOrder.status).toBe('FILLED');
    const POS = `{ positions { id netQty carriedForward instrument { symbol } } }`;
    const open = (await gql(POS, {}, { token: t.accessToken })).data.positions.find((x: { netQty: number }) => x.netQty !== 0);
    expect(open.carriedForward).toBe(false);
    const before = (await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary;
    const CF = `mutation($p:ID!){ setCarryForward(positionId:$p, enabled:true) }`;
    const other = await login('trader.one');
    expect(code(await gql(CF, { p: open.id }, { token: other.accessToken }))).toBe('NOT_FOUND');
    expect((await gql(CF, { p: open.id }, { token: t.accessToken })).data.setCarryForward).toBe(true);
    expect((await gql(POS, {}, { token: t.accessToken })).data.positions.find((x: { id: string }) => x.id === open.id).carriedForward).toBe(true);
    const after = (await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary;
    expect(Number(after.marginUsed)).toBeGreaterThan(Number(before.marginUsed)); // CF margin replaces the intraday margin
    expect((await pg.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'position.carry_forward' AND entity_id = $1`, [open.id])).rows[0].n).toBe(1);
    // Off again: back to intraday, margin released.
    expect((await gql(`mutation($p:ID!){ setCarryForward(positionId:$p, enabled:false) }`, { p: open.id }, { token: t.accessToken })).data.setCarryForward).toBe(false);
    expect(Number((await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary.marginUsed)).toBe(Number(before.marginUsed));
    await gql(CF, { p: open.id }, { token: t.accessToken });
    await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect((await gql(POS, {}, { token: t.accessToken })).data.positions.find((x: { id: string }) => x.id === open.id).carriedForward).toBe(false);
    await setConfig('trading.carryForwardMarginPerMiniLot', null);
  });

  it('auto cuts open positions at the exchange close, except those carried forward for that day', async () => {
    const t = await login('trader.three');
    const ids = (await pg.query(`SELECT id, symbol FROM instruments WHERE exchange = 'MCX' AND active ORDER BY symbol LIMIT 2`)).rows;
    for (const r of ids) market.setPrice(r.id, 500000n);
    for (const r of ids) expect((await gql(PLACE, { i: { instrumentId: r.id, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder.status).toBe('FILLED');
    const day = '2026-11-13'; // a Friday (not a holiday)
    const close = new Date(`${day}T23:30:20+05:30`);
    await pg.query(`UPDATE positions SET cf_date = $1 WHERE user_id = (SELECT id FROM users WHERE username = 'trader.three') AND instrument_id = $2`, [day, ids[1].id]);
    const eod = app.get(EodCutService);
    expect(await eod.run(new Date(`${day}T23:29:00+05:30`))).toEqual([]); // not yet
    expect(await eod.run(new Date('2026-11-14T23:30:20+05:30'))).toEqual([]); // Saturday
    expect(await eod.run(close)).toContain('MCX');
    const net = async (id: string) => (await pg.query(`SELECT net_qty FROM positions WHERE user_id = (SELECT id FROM users WHERE username = 'trader.three') AND instrument_id = $1`, [id])).rows[0].net_qty;
    expect(await net(ids[0].id)).toBe(0); // cut
    expect(await net(ids[1].id)).toBe(1); // carried forward: kept
    expect((await pg.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'trading.eod_cut'`)).rows[0].n).toBeGreaterThanOrEqual(1);
    expect(await eod.run(close)).toEqual([]); // once per day
    await gql(PLACE, { i: { instrumentId: ids[1].id, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
  });

  it('squares off all open positions of the trader in one call', async () => {
    const t = await login('trader.three');
    const ids = (await pg.query(`SELECT id FROM instruments WHERE exchange = 'MCX' AND active ORDER BY symbol LIMIT 2`)).rows;
    for (const r of ids) market.setPrice(r.id, 500000n);
    for (const r of ids) await gql(PLACE, { i: { instrumentId: r.id, side: 'BUY', type: 'MARKET', quantity: 2, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    const r = await gql(`mutation{ squareOffAll{ closed failed } }`, {}, { token: t.accessToken });
    expect(r.data.squareOffAll.failed).toEqual([]);
    expect(r.data.squareOffAll.closed.length).toBeGreaterThanOrEqual(2);
    const left = await pg.query(`SELECT count(*)::int AS n FROM positions WHERE user_id = (SELECT id FROM users WHERE username = 'trader.three') AND net_qty <> 0`);
    expect(left.rows[0].n).toBe(0);
  });

  it('realises P&L through the ledger on close', async () => {
    const t = await login('trader.two');
    const before = (await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary;
    market.setPrice(instrumentId, 646450n); // +₹100
    const r = await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: 10, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(r.data.placeOrder.status).toBe('FILLED');
    const after = (await gql(SUMMARY, {}, { token: t.accessToken })).data.accountSummary;
    const pos = await gql(`{ positions { netQty realizedPnl instrument { symbol } } }`, {}, { token: t.accessToken });
    expect(pos.data.positions[0].netQty).toBe(0);    // The closing order shows its deal P&L, brokerage, holding time and the account.
    const ord = (await gql(`{ orders(status:[FILLED], limit:50){ id realizedPnl brokerage heldSeconds username } }`, {}, { token: t.accessToken })).data.orders.find((x: { id: string }) => x.id === r.data.placeOrder.id);
    expect(Number(ord.realizedPnl)).toBeGreaterThan(0);
    expect(ord.brokerage).toBe('2500.00');
    // Booked P&L is after brokerage: the deal P&L minus brokerage on both sides of the closed lots.
    const m = (v: string) => Math.round(Number(v) * 100);
    expect(m(after.realizedPnl) - m(before.realizedPnl)).toBe(m(ord.realizedPnl) - 2 * m(ord.brokerage));
    expect(ord.heldSeconds).toBeGreaterThanOrEqual(0);
    expect(ord.username).toBe('trader.two');
  });

  it('fills a resting limit order when the price crosses it', async () => {
    const t = await login('trader.one');
    market.setPrice(instrumentId, 636450n);
    const r = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'LIMIT', quantity: 5, limitPrice: '6300.00', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(r.data.placeOrder.status).toBe('OPEN');
    market.setPrice(instrumentId, 629000n);
    await new Promise((res) => setTimeout(res, 1500));
    const o = await gql(`{ orders(status:[FILLED, OPEN]){ id status } }`, {}, { token: t.accessToken });
    expect(o.data.orders.find((x: any) => x.id === r.data.placeOrder.id).status).toBe('FILLED');
  });

  it('does not let admins or brokers place orders', async () => {
    const b = await login('broker.one');
    const r = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: b.accessToken });
    expect(code(r)).toBe('FORBIDDEN');
  });
});

describe('configuration maker-checker', () => {
  it('applies validated configuration immediately', async () => {
    const admin = await adminLogin('admin');
    const checker = await adminLogin('admin');
    const p = await gql(`mutation{ proposeConfigChange(key:"trading.maxQtyPerOrder", valueJson:"60", reason:"Raise punch qty for test"){ id status } }`, {}, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(p.data.proposeConfigChange.status).toBe('APPROVED');
    const bad = await gql(`mutation{ proposeConfigChange(key:"trading.maxQtyPerOrder", valueJson:"\\"lots\\"", reason:"invalid type"){ id } }`, {}, { token: checker.token, stepUp: await stepUp(checker.token, 'admin') });
    expect(code(bad)).toBe('BAD_USER_INPUT');
    const items = await gql(`{ configItems { key valueJson version } }`, {}, { token: admin.token });
    expect(items.data.configItems.find((i: any) => i.key === 'trading.maxQtyPerOrder').valueJson).toBe('60');
  });

  it('rejects secrets-like keys (unknown keys are refused)', async () => {
    const admin = await adminLogin('admin');
    const r = await gql(`mutation{ proposeConfigChange(key:"payments.gatewaySecret", valueJson:"\\"x\\"", reason:"should fail"){ id } }`, {}, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(code(r)).toBe('BAD_USER_INPUT');
  });
});

describe('integrity', () => {
  it('blocks UPDATE/DELETE on ledger and audit tables at the database level', async () => {
    await expect(pg.query(`UPDATE ledger_postings SET amount_minor = amount_minor + 1`)).rejects.toThrow(/append-only/);
    await expect(pg.query(`DELETE FROM journal_entries`)).rejects.toThrow(/append-only/);
    await expect(pg.query(`UPDATE audit_events SET action = 'x'`)).rejects.toThrow(/append-only/);
  });

  it('rejects an unbalanced journal at commit', async () => {
    const c = await pg.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(`INSERT INTO journal_entries (idempotency_key, kind, mode, memo) VALUES ($1,'ADJUSTMENT','SIMULATED','bad') RETURNING id`, [randomUUID()]);
      const { rows: acc } = await c.query(`SELECT id FROM ledger_accounts WHERE mode='SIMULATED' LIMIT 2`);
      await c.query(`INSERT INTO ledger_postings (journal_id, account_id, amount_minor) VALUES ($1,$2,100),($1,$3,-99)`, [rows[0].id, acc[0].id, acc[1].id]);
      await expect(c.query('COMMIT')).rejects.toThrow(/unbalanced/);
    } finally {
      c.release();
    }
  });

  it('passes reconciliation and audit-chain verification', async () => {
    const admin = await adminLogin('admin');
    const r = await gql(`mutation{ runReconciliation{ ok summaryJson } }`, {}, { token: admin.token });
    const summary = JSON.parse(r.data.runReconciliation.summaryJson);
    const failed = summary.checks.filter((c: any) => !c.ok);
    expect(failed).toEqual([]);
    const v = await gql(`{ verifyAuditChain { ok checked } }`, {}, { token: admin.token });
    expect(v.data.verifyAuditChain.ok).toBe(true);
    expect(v.data.verifyAuditChain.checked).toBeGreaterThan(10);
  });

  it('never stores secrets in audit metadata', async () => {
    const { rows } = await pg.query(`SELECT metadata::text AS m FROM audit_events`);
    const blob = rows.map((r) => r.m).join('\n');
    expect(blob).not.toContain(PW);
    expect(blob).not.toMatch(/"(password|otp|token)":\s*"(?!\[redacted\])/i);
  });
});

describe('GraphQL hardening', () => {
  it('rejects over-complex queries (alias/batch amplification)', async () => {
    const t = await login('trader.one');
    const ok = await gql(`{ orders(limit: 20) { id instrument { symbol } } }`, {}, { token: t.accessToken });
    expect(ok.errors).toBeUndefined();
    const aliases = Array.from({ length: 30 }, (_, i) => `a${i}: orders(limit: 100) { id side status instrument { id symbol name exchange lotSize } }`).join(' ');
    const r = await gql(`{ ${aliases} }`, {}, { token: t.accessToken });
    expect(r.errors?.[0].message).toMatch(/too complex/i);
  });

  it('applies a depth limit to queries', async () => {
    const { buildSchema, parse, validate } = await import('graphql');
    const depthLimit = (await import('graphql-depth-limit')).default;
    const schema = buildSchema(`type N { n: N, v: Int } type Query { n: N }`);
    const q = parse(`{ n { n { n { n { n { n { n { n { n { v } } } } } } } } } }`);
    expect(validate(schema, q, [depthLimit(8)]).length).toBeGreaterThan(0);
  });

  it('does not leak internal error details', async () => {
    const t = await login('trader.one');
    const r = await gql(`{ instrument(id:"not-a-uuid") { id } }`, {}, { token: t.accessToken });
    expect(JSON.stringify(r)).not.toMatch(/stack|postgres|drizzle|at Object/i);
  });
});


describe('activity log & audit enrichment', () => {
  const flush = () => app.get(ActivityLogService).flush();

  it('logs every operation with time, IP, device, user, session and outcome — and redacts secrets', async () => {
    const t = await freshLogin('trader.three');
    await gql(`{ me { id } }`, {}, { token: t.accessToken, ua: 'TestPhone/1.0' });
    await gql(`{ adminOverview { traders } }`, {}, { token: t.accessToken, ua: 'TestPhone/1.0' });
    await flush();
    const { rows } = await pg.query(`SELECT * FROM activity_log WHERE user_id = $1 ORDER BY id`, [t.user.id]);
    const login = rows.find((r) => r.op_name === 'login');
    expect(login).toBeDefined();
    expect(login.ip).toBe('127.0.0.1');
    expect(login.variables.p).toBe('[redacted]'); // $p feeds the password argument
    expect(login.variables.u).toBe('trader.three');
    expect(JSON.stringify(rows)).not.toContain(PW);
    const me = rows.find((r) => r.fields === 'me');
    expect(me.user_agent).toBe('TestPhone/1.0');
    expect(me.session_id).toBeTruthy();
    expect(me.outcome).toBe('OK');
    expect(new Date(me.at).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const denied = rows.find((r) => r.fields === 'adminOverview');
    expect(denied.outcome).toBe('ERROR');
    expect(denied.error_code).toBe('FORBIDDEN');
    // a malformed request: variables are not stored at all (we can't tell which are secrets)
    await gql(`mutation($x:String!){ login(username:"a", password:$x) { nope } }`, { x: 'Secret-Value-123' }, { headers: { 'x-request-id': 'invalid-req-0001' } });
    await flush();
    const { rows: bad } = await pg.query(`SELECT variables, outcome FROM activity_log WHERE request_id = 'invalid-req-0001'`);
    expect(bad[0].outcome).toBe('ERROR');
    expect(JSON.stringify(bad[0].variables ?? null)).not.toContain('Secret-Value-123');
  });

  it('does not trust a spoofed X-Forwarded-For header (TRUST_PROXY=false)', async () => {
    const t = await login('trader.three');
    await gql(`{ me { id } }`, {}, { token: t.accessToken, headers: { 'x-forwarded-for': '6.6.6.6', 'x-request-id': 'spoof-test-req-0001' } });
    await flush();
    const { rows } = await pg.query(`SELECT ip FROM activity_log WHERE request_id = 'spoof-test-req-0001'`);
    expect(rows[0].ip).toBe('127.0.0.1');
  });

  it('stamps orders, payments and audit events with IP, device, session and the same request id', async () => {
    const t = await login('trader.one');
    const { rows: [inst] } = await pg.query(`SELECT id FROM instruments WHERE symbol = 'RELIANCE26NOVFUT'`);
    const reqId = `ord-${randomUUID()}`;
    const r = await gql(`mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status } }`, { i: { instrumentId: inst.id, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken, ua: 'TestPhone/2.0', headers: { 'x-request-id': reqId } });
    const orderId = r.data.placeOrder.id;
    await flush();
    const { rows: [o] } = await pg.query(`SELECT client_ip, user_agent, session_id, request_id FROM orders WHERE id = $1`, [orderId]);
    expect(o).toMatchObject({ client_ip: '127.0.0.1', user_agent: 'TestPhone/2.0', request_id: reqId });
    expect(o.session_id).toBeTruthy();
    const { rows: [ev] } = await pg.query(`SELECT ip, user_agent, session_id, request_id FROM audit_events WHERE entity_id = $1 AND action = 'order.placed'`, [orderId]);
    expect(ev).toMatchObject({ ip: '127.0.0.1', user_agent: 'TestPhone/2.0', request_id: reqId, session_id: o.session_id });
    const { rows: [act] } = await pg.query(`SELECT op_name, outcome FROM activity_log WHERE request_id = $1`, [reqId]);
    expect(act).toMatchObject({ op_name: 'placeOrder', outcome: 'OK' });

    const p = await gql(`mutation($k:String!,$p:PaymentEvidenceInput!){ requestPayment(input:{type:DEPOSIT, amount:"50000.00", idempotencyKey:$k,payment:$p}){ id } }`, { k: randomUUID(), p: fundEvidence() }, { token: t.accessToken, ua: 'TestPhone/2.0' });
    const { rows: [pr] } = await pg.query(`SELECT requested_ip, requested_user_agent, requested_session_id FROM payment_requests WHERE id = $1`, [p.data.requestPayment.id]);
    expect(pr).toMatchObject({ requested_ip: '127.0.0.1', requested_user_agent: 'TestPhone/2.0' });
  });

  it('lets only Super Admins search all logs; users see their own actions', async () => {
    const t = await login('trader.two');
    expect(code(await gql(`{ activityLog(limit: 5) { id } }`, {}, { token: t.accessToken }))).toBe('FORBIDDEN');
    const mine = await gql(`{ myActivity(limit: 50) { userId opType ip at } }`, {}, { token: t.accessToken });
    expect(mine.data.myActivity.length).toBeGreaterThan(0);
    for (const m of mine.data.myActivity) { expect(m.userId).toBe(t.user.id); expect(m.opType).toBe('mutation'); expect(m.ip).toBeTruthy(); }
    const admin = await adminLogin('admin');
    const all = await gql(`query($f:ActivityFilter){ activityLog(filter:$f, limit: 50) { username ip opName outcome at } }`, { f: { ip: '127.0.0.1', actionsOnly: true } }, { token: admin.token });
    expect(all.data.activityLog.length).toBeGreaterThan(0);
    const shared = await gql(`{ accountsOnIp(ip: "127.0.0.1") { username requests } }`, {}, { token: admin.token });
    expect(shared.data.accountsOnIp.map((x: any) => x.username)).toEqual(expect.arrayContaining(['trader.one', 'trader.two']));
  });

  it('keeps the activity log append-only, archives a day with a checksum, and only purges archived days', async () => {
    await expect(pg.query(`UPDATE activity_log SET ip = '1.1.1.1'`)).rejects.toThrow(/append-only/);
    await expect(pg.query(`DELETE FROM activity_log`)).rejects.toThrow(/append-only/);
    await expect(pg.query(`TRUNCATE activity_log`)).rejects.toThrow(/append-only/);
    // two old days of activity
    for (const day of ['2026-01-10', '2026-01-11']) {
      await pg.query(`INSERT INTO activity_log (at, request_id, ip, op_type, op_name, outcome) VALUES ($1, $2, '10.0.0.1', 'mutation', 'oldOp', 'OK')`, [`${day}T10:00:00Z`, `old-${day}`]);
    }
    const db = app.get(DbService).db;
    const dir = mkdtempSync(join(tmpdir(), 'tradedesk-archive-test-'));
    try {
      const a = await archiveDay(db, dir, '2026-01-10', 'activity');
      expect(a.rows).toBe(1);
      expect((await verifyArchive(db, '2026-01-10', 'activity')).ok).toBe(true);
      // purge everything older than now, but only archived days may go
      const { rows: [n] } = await pg.query(`SELECT td_purge_activity(now() - interval '1 day', true) AS n`);
      expect(Number(n.n)).toBe(1);
      const { rows: left } = await pg.query(`SELECT request_id FROM activity_log WHERE op_name = 'oldOp'`);
      expect(left.map((r) => r.request_id)).toEqual(['old-2026-01-11']);
      // tampering with the archive file is detected
      appendFileSync(a.location, 'x');
      const v = await verifyArchive(db, '2026-01-10', 'activity');
      expect(v).toMatchObject({ ok: false, reason: 'checksum mismatch' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still verifies the audit hash chain with the new device/session/request fields', async () => {
    const admin = await adminLogin('admin');
    const v = await gql(`{ verifyAuditChain { ok checked } }`, {}, { token: admin.token });
    expect(v.data.verifyAuditChain.ok).toBe(true);
  });
});


describe('stop-loss / take-profit orders', () => {
  const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status type triggerPrice fillPrice rejectReason } }`;
  let instrumentId: string;
  let market: MarketDataService;
  beforeAll(async () => {
    const { rows } = await pg.query(`SELECT id FROM instruments WHERE symbol = 'ADANIENT26NOVFUT'`);
    instrumentId = rows[0].id;
    market = app.get(MarketDataService);
    market.setPrice(instrumentId, 250000n); // ₹2500
  });

  it('validates trigger prices by order type', async () => {
    const t = await login('trader.one');
    const noTrig = await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'STOP_LOSS', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(code(noTrig)).toBe('BAD_USER_INPUT');
    const limitWithTrig = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: '2400.00', triggerPrice: '2400.00', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(code(limitWithTrig)).toBe('BAD_USER_INPUT');
    // a protective exit requires an existing opposite position
    const naked = await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'STOP_LOSS', quantity: 1, triggerPrice: '2400.00', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(naked.data.placeOrder.status).toBe('REJECTED');
    expect(naked.data.placeOrder.rejectReason).toMatch(/protects an open position: first buy this script/);
    // a BUY stop-loss below the current LTP would fire immediately → rejected with a reason
    const hit = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'STOP_LOSS', quantity: 1, triggerPrice: '2400.00', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(hit.data.placeOrder.status).toBe('REJECTED');
    expect(hit.data.placeOrder.rejectReason).toMatch(/already reached/);
  });

  it('fires a stop-market at the executable bid when LTP crosses the trigger, cancelling the leftover take-profit', async () => {
    const t = await login('trader.one');
    const buy = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 4, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(buy.data.placeOrder.status).toBe('FILLED');
    const sl = await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'STOP_LOSS', quantity: 4, triggerPrice: '2450.00', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    const tp = await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'TAKE_PROFIT', quantity: 4, triggerPrice: '2600.00', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(sl.data.placeOrder).toMatchObject({ status: 'OPEN', type: 'STOP_LOSS', triggerPrice: '2450.00' });
    expect(tp.data.placeOrder.status).toBe('OPEN');
    market.setPrice(instrumentId, 244000n); // ₹2440: below the stop
    const expectedBid = market.quote(instrumentId)!.bidMinor;
    await new Promise((res) => setTimeout(res, 1500));
    const o = await gql(`{ orders(status:[FILLED, OPEN, CANCELLED]){ id status fillPrice triggeredAt } }`, {}, { token: t.accessToken });
    const slNow = o.data.orders.find((x: any) => x.id === sl.data.placeOrder.id);
    expect(slNow.status).toBe('FILLED');
    expect(slNow.triggeredAt).toBeTruthy();
    expect(BigInt(Math.round(Number(slNow.fillPrice) * 100))).toBe(expectedBid);
    expect(o.data.orders.find((x: any) => x.id === tp.data.placeOrder.id).status).toBe('CANCELLED');
    const { rows } = await pg.query(`SELECT action FROM audit_events WHERE entity_id = $1 ORDER BY seq`, [sl.data.placeOrder.id]);
    expect(rows.map((r) => r.action)).toEqual(['order.placed', 'order.triggered']);
    await gql(`mutation($o:ID!){ cancelOrder(orderId:$o){ status } }`, { o: tp.data.placeOrder.id }, { token: t.accessToken });
  });

  it('modifies a pending limit and stop-loss order (price and lots) before it fills, with the same checks as a new order', async () => {
    const t = await login('trader.one');
    const MOD = `mutation($o:ID!,$l:String,$tr:String,$q:Int){ modifyOrder(orderId:$o, limitPrice:$l, triggerPrice:$tr, quantity:$q){ id status quantity limitPrice triggerPrice } }`;
    market.setPrice(instrumentId, 250000n); // ₹2500
    // A buy limit well below the market rests; move it, then make it 2 lots.
    const lim = (await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: '2300.00', idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(lim.status).toBe('OPEN');
    expect((await gql(MOD, { o: lim.id, l: '2350.00' }, { token: t.accessToken })).data.modifyOrder).toMatchObject({ status: 'OPEN', limitPrice: '2350.00', quantity: 1 });
    expect((await gql(MOD, { o: lim.id, q: 2 }, { token: t.accessToken })).data.modifyOrder).toMatchObject({ limitPrice: '2350.00', quantity: 2 });
    expect(code(await gql(MOD, { o: lim.id, tr: '2350.00' }, { token: t.accessToken }))).toBe('BAD_USER_INPUT'); // a limit order has no trigger
    expect(code(await gql(MOD, { o: lim.id, l: '2350.03' }, { token: t.accessToken }))).toBe('BAD_USER_INPUT'); // off the tick
    // Someone else cannot change it.
    const other = await login('trader.two');
    expect(code(await gql(MOD, { o: lim.id, l: '2340.00' }, { token: other.accessToken }))).toBe('NOT_FOUND');
    // A stop-loss on a 1-lot position: move the trigger; one that is already reached, or more lots than held, is refused.
    expect((await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder.status).toBe('FILLED');
    const sl = (await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'STOP_LOSS', quantity: 1, triggerPrice: '2400.00', idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(sl.status).toBe('OPEN');
    expect((await gql(MOD, { o: sl.id, tr: '2450.00' }, { token: t.accessToken })).data.modifyOrder).toMatchObject({ status: 'OPEN', triggerPrice: '2450.00' });
    const reached = await gql(MOD, { o: sl.id, tr: '2550.00' }, { token: t.accessToken });
    expect(code(reached)).toBe('BAD_USER_INPUT');
    expect(reached.errors?.[0].message).toMatch(/already reached/);
    expect(code(await gql(MOD, { o: sl.id, q: 3 }, { token: t.accessToken }))).toBe('BAD_USER_INPUT');
    const { rows } = await pg.query(`SELECT action FROM audit_events WHERE entity_id = $1 ORDER BY seq`, [lim.id]);
    expect(rows.map((r) => r.action)).toEqual(['order.placed', 'order.modified', 'order.modified']);
    // The moved stop fires at its new trigger.
    market.setPrice(instrumentId, 244000n);
    await new Promise((res) => setTimeout(res, 1500));
    const o = (await gql(`{ orders(status:[FILLED, OPEN, CANCELLED]){ id status } }`, {}, { token: t.accessToken })).data.orders;
    expect(o.find((x: { id: string }) => x.id === sl.id).status).toBe('FILLED');
    expect(code(await gql(MOD, { o: sl.id, tr: '2300.00' }, { token: t.accessToken }))).toBe('BAD_USER_INPUT'); // filled: no longer changeable
    await gql(`mutation($o:ID!){ cancelOrder(orderId:$o){ status } }`, { o: lim.id }, { token: t.accessToken });
    market.setPrice(instrumentId, 250000n);
  });

  it('lets a trader sell first and buy to cover, charging both sides and realising short P&L', async () => {
    const t = await login('trader.one');
    const minor = (v: string) => BigInt(v.replace('.', ''));
    const summary = async () => (await gql(`{ accountSummary { balance fees realizedPnl marginUsed } }`, {}, { token: t.accessToken })).data.accountSummary;
    const before = await summary();
    market.setPrice(instrumentId, 250000n);
    const entry = (await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(entry.status).toBe('FILLED');
    const short = (await gql(`{ positions { instrumentId netQty } }`, {}, { token: t.accessToken })).data.positions.find((p: any) => p.instrumentId === instrumentId);
    expect(short.netQty).toBe(-1);
    const opened = await summary();
    expect(minor(before.balance) - minor(opened.balance)).toBe(minor(opened.fees) - minor(before.fees));
    market.setPrice(instrumentId, 240000n);
    const cover = (await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(cover.status).toBe('FILLED');
    const after = await summary();
    const pnl = minor(entry.fillPrice) - minor(cover.fillPrice);
    expect(pnl).toBeGreaterThan(0n);
    expect(minor(after.realizedPnl) - minor(before.realizedPnl)).toBe(pnl - 50000n); // booked after brokerage on both sides
    expect(minor(after.fees) - minor(before.fees)).toBe(50000n);
    expect(minor(after.balance) - minor(before.balance)).toBe(pnl - 50000n);
    expect(after.marginUsed).toBe(before.marginUsed);
  });

  it('keeps a limit in pending orders without a position or fee, then exposes its fill as an open position', async () => {
    const t = await login('trader.one');
    market.setPrice(instrumentId, 250000n);
    const balance = async () => (await gql(`{ accountSummary { fees balance marginUsed } }`, {}, { token: t.accessToken })).data.accountSummary;
    const before = await balance();
    const pending = (await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: '2300.00', idempotencyKey: randomUUID() } }, { token: t.accessToken })).data.placeOrder;
    expect(pending.status).toBe('OPEN');
    const view = `query{ positions { instrumentId netQty } orders(status:[OPEN],limit:300){ id type quantity } }`;
    const waiting = (await gql(view, {}, { token: t.accessToken })).data;
    expect(waiting.orders.some((o: any) => o.id === pending.id)).toBe(true);
    expect(waiting.positions.find((p: any) => p.instrumentId === instrumentId)?.netQty ?? 0).toBe(0);
    expect((await balance()).fees).toBe(before.fees);
    expect((await balance()).balance).toBe(before.balance);
    market.setPrice(instrumentId, 220000n);
    await new Promise(resolve => setTimeout(resolve, 500));
    const after = (await gql(view, {}, { token: t.accessToken })).data;
    expect(after.orders.some((o: any) => o.id === pending.id)).toBe(false);
    expect(after.positions.find((p: any) => p.instrumentId === instrumentId).netQty).toBe(1);
    expect(Number((await balance()).fees) - Number(before.fees)).toBe(250);
    await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
  });

  it('exposes order limits and market sessions for the order screen', async () => {
    const t = await login('trader.one');
    const r = await gql(`{ tradingRules { minQty maxQtyPerOrder maxQtyPerInstrument sessions { exchange open close } } }`, {}, { token: t.accessToken });
    expect(r.data.tradingRules).toMatchObject({ minQty: 1, maxQtyPerInstrument: 150 });
    expect(r.data.tradingRules.maxQtyPerOrder).toBeGreaterThan(0); // changed earlier by the config maker-checker test
    expect(r.data.tradingRules.sessions).toEqual(expect.arrayContaining([{ exchange: 'NSE', open: '09:15', close: '15:30' }, { exchange: 'MCX', open: '09:00', close: '23:30' }]));
  });
});

describe('market hours (IST)', () => {
  const S = { NSE: { open: '09:17', close: '15:30' }, INTL: { open: '03:32', close: '02:30' } };
  const at = (iso: string) => new Date(iso); // ISO with +05:30
  it('opens NSE at 09:17 IST on weekdays only, and closes on holidays', () => {
    expect(sessionStatus('NSE', S, [], at('2026-10-26T09:16:00+05:30')).isOpen).toBe(false); // Monday
    expect(sessionStatus('NSE', S, [], at('2026-10-26T09:17:00+05:30')).isOpen).toBe(true);
    expect(sessionStatus('NSE', S, [], at('2026-10-26T15:31:00+05:30')).isOpen).toBe(false);
    const sat = sessionStatus('NSE', S, [], at('2026-10-31T11:00:00+05:30'));
    expect(sat).toMatchObject({ isOpen: false, message: 'Market is closed as per NSE timing rules.' });
    expect(sessionStatus('NSE', S, ['2026-11-09'], at('2026-11-09T11:00:00+05:30')).message).toBe('Market is closed as per NSE timing rules.');
  });
  it('handles a session that runs past midnight', () => {
    expect(sessionStatus('INTL', S, [], at('2026-10-27T01:00:00+05:30')).isOpen).toBe(true); // Tue 01:00 = Monday's session
    expect(sessionStatus('INTL', S, [], at('2026-10-26T01:00:00+05:30')).isOpen).toBe(false); // Mon 01:00 = Sunday's (none)
    expect(sessionStatus('INTL', S, [], at('2026-10-27T02:45:00+05:30')).isOpen).toBe(false); // between sessions
    expect(sessionStatus('INTL', S, [], at('2026-10-27T03:32:00+05:30')).isOpen).toBe(true);
    expect(sessionStatus('INTL', S, [], at('2026-10-31T01:00:00+05:30')).isOpen).toBe(true); // Sat 01:00 = Friday's session
  });
});

describe('self sign-up and forgot password', () => {
  const PHONE = '9123456780';
  let userId: string;

  it('creates a PENDING trader only after the mobile OTP is verified, and redacts the password from logs', async () => {
    const otp = await gql(`mutation{ requestSignupOtp(phone:"${PHONE}"){ sentTo devCode } }`);
    if (!otp.data) throw new Error(JSON.stringify(otp.errors));
    const input = { displayName: 'Asha Rao', username: 'asha.rao', phone: PHONE, password: 'Asha-Strong-Pass-9', code: '000000' };
    const bad = await gql(`mutation($i:RegisterInput!){ registerTrader(input:$i){ status } }`, { i: input });
    expect(code(bad)).toBe('BAD_USER_INPUT');
    const ok = await gql(`mutation($i:RegisterInput!){ registerTrader(input:$i){ username status } }`, { i: { ...input, code: otp.data.requestSignupOtp.devCode } });
    expect(ok.data.registerTrader).toEqual({ username: 'asha.rao', status: 'PENDING' });
    // can't sign in until approved — and is told why (the password was correct)
    const pending = await gql(`mutation{ login(username:"asha.rao", password:"Asha-Strong-Pass-9"){ accessToken } }`);
    expect(pending.errors?.[0].message).toMatch(/waiting for approval/);
    // the same phone can't register twice
    const otp2 = await gql(`mutation{ requestSignupOtp(phone:"${PHONE}"){ devCode } }`);
    const dup = await gql(`mutation($i:RegisterInput!){ registerTrader(input:$i){ status } }`, { i: { ...input, username: 'asha.two', code: otp2.data.requestSignupOtp.devCode } });
    expect(dup.errors?.[0].message).toMatch(/already has an account/);
    await app.get(ActivityLogService).flush();
    const { rows } = await pg.query(`SELECT variables::text AS v FROM activity_log WHERE op_name = 'registerTrader'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.v).not.toMatch(/Asha-Strong-Pass-9|"code":"\d{6}"/);
    const admin = await adminLogin('admin');
    userId = (await pg.query(`SELECT id, status, signup_source FROM users WHERE username='asha.rao'`)).rows[0].id;
    const ap = await gql(`mutation($u:ID!){ approveUser(userId:$u){ status } }`, { u: userId }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(ap.data.approveUser.status).toBe('ACTIVE');
    const t = await freshLogin('asha.rao', 'Asha-Strong-Pass-9');
    expect(t.accessToken).toBeTruthy();
  });

  it('recovers a password using an authenticator without revealing account existence', async () => {
    const session = await freshLogin('asha.rao', 'Asha-Strong-Pass-9');
    const en = await gql(`mutation{ beginMfaEnrollment{ secret } }`, {}, { token: session.accessToken });
    const secret = en.data.beginMfaEnrollment.secret;
    await gql(`mutation($c:String!){ confirmMfaEnrollment(code:$c) }`, { c: authenticator.generate(secret) }, { token: session.accessToken });
    const known = await gql(`mutation{ requestPasswordReset(username:"asha.rao"){ message devCode } }`);
    const unknown = await gql(`mutation{ requestPasswordReset(username:"nobody.at.all"){ message devCode } }`);
    const adminReq = await gql(`mutation{ requestPasswordReset(username:"admin"){ message devCode } }`);
    expect(unknown.data.requestPasswordReset.message).toBe(known.data.requestPasswordReset.message);
    expect(adminReq.data.requestPasswordReset.message).toBe(known.data.requestPasswordReset.message);
    expect(known.data.requestPasswordReset.devCode).toBeNull();
    const RESET = `mutation($c:String!){ resetPassword(username:"asha.rao", code:$c, newPassword:"Brand-New-Pass-77") }`;
    const validCode = authenticator.generate(secret);
    const wrong = await gql(RESET, { c: 'not-a-code' });
    expect(code(wrong)).toBe('UNAUTHENTICATED');
    expect((await gql(RESET, { c: validCode })).data.resetPassword).toBe(true);
    expect(code(await gql(`{ me { id } }`, {}, { token: session.accessToken }))).toBe('UNAUTHENTICATED');
    await expect(freshLogin('asha.rao', 'Asha-Strong-Pass-9')).rejects.toThrow();
    const next = await freshLogin('asha.rao', 'Brand-New-Pass-77');
    expect(next.mfaRequired).toBe(true);
    const login = await gql(`mutation($t:String!,$c:String!){ completeMfaLogin(mfaToken:$t, code:$c){ accessToken } }`, { t: next.mfaToken, c: authenticator.generate(secret) });
    expect(login.data.completeMfaLogin.accessToken).toBeTruthy();
    // Reusing the code is denied even after requesting another reset.
    await gql(`mutation{ requestPasswordReset(username:"asha.rao"){ message } }`);
    expect(code(await gql(RESET, { c: validCode }))).toBe('UNAUTHENTICATED');
  });
});

describe('statements and watchlists', () => {
  const LINK = `mutation($f:String!,$t:String!,$u:ID){ statementLink(from:$f,to:$t,userId:$u){ path fileName expiresIn } }`;
  const base = () => url.replace(/\/graphql$/, '');

  it('downloads a PDF statement through a short-lived link, scoped to accounts you may see', async () => {
    const t = await login('trader.one');
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const r = await gql(LINK, { f: '2026-01-01', t: today }, { token: t.accessToken });
    expect(r.data.statementLink.expiresIn).toBe(120);
    const res = await fetch(base() + r.data.statementLink.path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF');
    expect((await fetch(base() + '/statement.pdf?token=garbage')).status).toBe(401);
    const other = (await login('trader.two')).user.id;
    expect(code(await gql(LINK, { f: '2026-01-01', t: today, u: other }, { token: t.accessToken }))).toBe('NOT_FOUND');
    expect(code(await gql(LINK, { f: '2024-01-01', t: today }, { token: t.accessToken }))).toBe('BAD_USER_INPUT');
    const { rows } = await pg.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'statement.downloaded'`);
    expect(rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it('supports up to 10 watchlists and reports how many scripts each holds', async () => {
    const t = await login('trader.two');
    const { rows } = await pg.query(`SELECT id FROM instruments WHERE exchange = 'MCX' ORDER BY symbol LIMIT 2`);
    // Only MCX scripts can be added for now; others are listed but refused.
    const nse = (await pg.query(`SELECT id FROM instruments WHERE exchange = 'NSE' LIMIT 1`)).rows[0];
    const refused = await gql(`mutation($i:ID!){ addToWatchlist(listIndex:9, instrumentId:$i) }`, { i: nse.id }, { token: t.accessToken });
    expect(code(refused)).toBe('BAD_USER_INPUT');
    expect(refused.errors?.[0].message).toBe('This script is not applicable for now.');
    await gql(`mutation($i:ID!){ addToWatchlist(listIndex:9, instrumentId:$i) }`, { i: rows[0].id }, { token: t.accessToken });
    await gql(`mutation($i:ID!){ addToWatchlist(listIndex:9, instrumentId:$i) }`, { i: rows[1].id }, { token: t.accessToken });
    expect(code(await gql(`mutation($i:ID!){ addToWatchlist(listIndex:10, instrumentId:$i) }`, { i: rows[0].id }, { token: t.accessToken }))).toBe('BAD_USER_INPUT');
    const c = await gql(`{ watchlistCounts { listIndex count } }`, {}, { token: t.accessToken });
    expect(c.data.watchlistCounts).toEqual(expect.arrayContaining([{ listIndex: 9, count: 2 }]));
  });
});


describe('trading consent per session and sign-in audit', () => {
  const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status } }`;
  it('blocks orders until the rules are accepted for this session, and records time, IP, device and the exact rules', async () => {
    const t = await freshLogin('trader.two');
    const st = await gql(`{ tradingConsentStatus { required termsVersion rules } }`, {}, { token: t.accessToken });
    expect(st.data.tradingConsentStatus.required).toBe(true);
    const { rows } = await pg.query(`SELECT id FROM instruments WHERE symbol = 'RELIANCE26NOVFUT'`);
    const blocked = await gql(PLACE, { i: { instrumentId: rows[0].id, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(code(blocked)).toBe('FORBIDDEN');
    expect(blocked.errors?.[0].message).toMatch(/accept the trading rules/);
    // stale version is refused
    const stale = await gql(`mutation{ acceptTradingConsent(termsVersion:"${'0'.repeat(64)}"){ id } }`, {}, { token: t.accessToken });
    expect(code(stale)).toBe('CONFLICT');
    const ok = await gql(`mutation($v:String!){ acceptTradingConsent(termsVersion:$v){ id ip userAgent sessionId acceptedAt rules } }`, { v: st.data.tradingConsentStatus.termsVersion }, { token: t.accessToken, ua: 'consent-ua/1.0' });
    expect(ok.data.acceptTradingConsent).toMatchObject({ ip: '127.0.0.1', userAgent: 'consent-ua/1.0' });
    expect(ok.data.acceptTradingConsent.rules).toEqual(st.data.tradingConsentStatus.rules);
    // accepting twice in a session is idempotent
    const again = await gql(`mutation($v:String!){ acceptTradingConsent(termsVersion:$v){ id } }`, { v: st.data.tradingConsentStatus.termsVersion }, { token: t.accessToken });
    expect(again.data.acceptTradingConsent.id).toBe(ok.data.acceptTradingConsent.id);
    const placed = await gql(PLACE, { i: { instrumentId: rows[0].id, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(placed.data.placeOrder.status).toBe('FILLED');
    // a new sign-in is a new session → consent required again
    const t2 = await freshLogin('trader.two');
    expect((await gql(`{ tradingConsentStatus { required } }`, {}, { token: t2.accessToken })).data.tradingConsentStatus.required).toBe(true);
    // consent records are evidence: append-only
    await expect(pg.query(`UPDATE trading_consents SET ip = '1.1.1.1'`)).rejects.toThrow(/append-only|not allowed|immutable/i);
    await expect(pg.query(`DELETE FROM trading_consents`)).rejects.toThrow();
  });

  it('restricts personal and platform login history to administrators while preserving the audit records', async () => {
    await gql(`mutation{ login(username:"trader.two", password:"Wrong-Password-1x"){ accessToken } }`);
    const t = await freshLogin('trader.two');
    expect(code(await gql(`{ loginHistory(limit:20){ action } }`, {}, { token: t.accessToken }))).toBe('FORBIDDEN');
    const broker = await adminLogin('broker.one');
    expect(code(await gql(`{ loginHistory(limit:20){ action } }`, {}, { token: broker.token }))).toBe('FORBIDDEN');
    expect(code(await gql(`query($u:ID){ loginHistory(userId:$u){ action } }`, { u: t.user.id }, { token: broker.token }))).toBe('FORBIDDEN');
    const admin = await adminLogin('admin');
    const mine = await gql(`query($u:ID){ loginHistory(userId:$u,limit:20){ action outcome ip userAgent at detail } }`, { u: t.user.id }, { token: admin.token });
    const actions = mine.data.loginHistory.map((e: any) => `${e.action}:${e.outcome}`);
    expect(actions).toEqual(expect.arrayContaining(['auth.login:SUCCESS', 'auth.login_failed:FAILURE']));
    expect(mine.data.loginHistory[0].ip).toBe('127.0.0.1');
    // another trader can't read it
    const other = await login('trader.one');
    expect(code(await gql(`query($u:ID){ loginHistory(userId:$u){ action } }`, { u: t.user.id }, { token: other.accessToken }))).toBe('FORBIDDEN');
    expect(code(await gql(`{ loginAudit { action } }`, {}, { token: other.accessToken }))).toBe('FORBIDDEN');
    const all = await gql(`{ loginAudit(outcome:"FAILURE", limit:50){ action outcome username ip } }`, {}, { token: admin.token });
    expect(all.data.loginAudit.length).toBeGreaterThan(0);
    expect(all.data.loginAudit.every((e: any) => e.outcome === 'FAILURE')).toBe(true);
    const consents = await gql(`{ consentLog(limit:50){ username ip acceptedAt termsVersion } }`, {}, { token: admin.token });
    expect(consents.data.consentLog.some((c: any) => c.username === 'trader.two')).toBe(true);
  });
});


describe('concurrent sessions: detection, force login, policies', () => {
  const LOGIN = `mutation($u:String!,$p:String!){ login(username:$u,password:$p){ accessToken sessionConflict conflictToken conflictLimit activeSessions{ id ip userAgent lastUsedAt } } }`;
  const STRICT = (onLimit: string, extra: Record<string, unknown> = {}) => ({ ...OPEN_POLICY, TRADER: { maxConcurrent: 1, onLimit, idleMinutes: 480, maxHours: 24, ...extra } });
  const sid = async (token: string) => (await gql(`{ mySessions { id current } }`, {}, { token })).data.mySessions.find((x: any) => x.current).id as string;
  afterAll(() => setConfig('security.sessionPolicy', OPEN_POLICY));

  it('detects a second sign-in, shows the device already signed in, and lets the user force login', async () => {
    await setConfig('security.sessionPolicy', STRICT('ask'));
    await pg.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'test_reset' WHERE user_id = (SELECT id FROM users WHERE username = 'trader.three') AND revoked_at IS NULL`);
    const a = await gql(LOGIN, { u: 'trader.three', p: PW }, { ua: 'Phone-A/1.0' });
    expect(a.data.login.sessionConflict).toBe(false);
    const tokenA = a.data.login.accessToken;
    const sidA = await sid(tokenA);
    const b = await gql(LOGIN, { u: 'trader.three', p: PW }, { ua: 'Laptop-B/2.0' });
    expect(b.data.login).toMatchObject({ sessionConflict: true, accessToken: null, conflictLimit: 1 });
    expect(b.data.login.activeSessions).toHaveLength(1);
    expect(b.data.login.activeSessions[0]).toMatchObject({ id: sidA, userAgent: 'Phone-A/1.0', ip: '127.0.0.1' });
    expect((await gql(`{ me { username } }`, {}, { token: tokenA })).data.me.username).toBe('trader.three'); // A untouched so far
    // the force-login token is bound to the device that asked for it
    expect(code(await gql(`mutation($t:String!){ forceLogin(conflictToken:$t){ accessToken } }`, { t: b.data.login.conflictToken }, { ua: 'Other/9' }))).toBe('UNAUTHENTICATED');
    const events = pubsub.asyncIterableIterator<{ sessionEvents: { reason: string } }>(TOPIC.session(sidA));
    const next = events.next();
    const f = await gql(`mutation($t:String!){ forceLogin(conflictToken:$t){ accessToken sessionConflict } }`, { t: b.data.login.conflictToken }, { ua: 'Laptop-B/2.0' });
    expect(f.data.forceLogin.sessionConflict).toBe(false);
    expect(f.data.forceLogin.accessToken).toBeTruthy();
    expect((await next).value.sessionEvents.reason).toBe('SESSION_REPLACED'); // pushed to device A live
    const kicked = await gql(`{ me { username } }`, {}, { token: tokenA });
    expect(code(kicked)).toBe('UNAUTHENTICATED');
    expect(kicked.errors?.[0].extensions).toMatchObject({ reason: 'SESSION_REPLACED' });
    expect(kicked.errors?.[0].message).toMatch(/signed in on another device/);
    const { rows } = await pg.query(`SELECT action FROM audit_events WHERE actor_id = (SELECT id FROM users WHERE username='trader.three') AND action IN ('auth.concurrent_login_detected','auth.force_login') ORDER BY seq`);
    expect(rows.map((r) => r.action)).toEqual(['auth.concurrent_login_detected', 'auth.force_login']);
  });

  it('replace_oldest signs the old device out automatically; block refuses the new sign-in', async () => {
    await setConfig('security.sessionPolicy', STRICT('replace_oldest'));
    const first = await gql(LOGIN, { u: 'trader.three', p: PW }, { ua: 'Laptop-B/2.0' });
    const second = await gql(LOGIN, { u: 'trader.three', p: PW }, { ua: 'Tablet-C/1.0' });
    expect(second.data.login.sessionConflict).toBe(false);
    expect((await gql(`{ me { id } }`, {}, { token: first.data.login.accessToken })).errors?.[0].extensions).toMatchObject({ reason: 'SESSION_REPLACED' });
    await setConfig('security.sessionPolicy', STRICT('block'));
    const third = await gql(LOGIN, { u: 'trader.three', p: PW }, { ua: 'Phone-D/1.0' });
    expect(code(third)).toBe('FORBIDDEN');
    expect(third.errors?.[0].extensions).toMatchObject({ reason: 'CONCURRENT_LOGIN_BLOCKED' });
    expect((await gql(`{ me { id } }`, {}, { token: second.data.login.accessToken })).data.me.id).toBeTruthy();
  });

  it('signs a device out after the idle limit, and lets a Super Admin sign out any account', async () => {
    await setConfig('security.sessionPolicy', STRICT('ask', { maxConcurrent: 0, idleMinutes: 5 }));
    const t = await gql(LOGIN, { u: 'trader.three', p: PW });
    const token = t.data.login.accessToken;
    await pg.query(`UPDATE sessions SET last_used_at = now() - interval '10 minutes' WHERE id = $1`, [await sid(token)]);
    const idle = await gql(`{ me { id } }`, {}, { token });
    expect(idle.errors?.[0].extensions).toMatchObject({ reason: 'SESSION_IDLE' });
    const t2 = (await gql(LOGIN, { u: 'trader.three', p: PW })).data.login.accessToken;
    const admin = await adminLogin('admin');
    const uid = (await pg.query(`SELECT id FROM users WHERE username='trader.three'`)).rows[0].id;
    const list = await gql(`query($u:ID!){ userSessions(userId:$u){ id ip userAgent } }`, { u: uid }, { token: admin.token });
    expect(list.data.userSessions.length).toBeGreaterThan(0);
    const n = await gql(`mutation($u:ID!){ revokeUserSessions(userId:$u) }`, { u: uid }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(n.data.revokeUserSessions).toBeGreaterThan(0);
    expect((await gql(`{ me { id } }`, {}, { token: t2 })).errors?.[0].extensions).toMatchObject({ reason: 'SESSION_REVOKED' });
    const trader = await login('trader.one');
    expect(code(await gql(`query($u:ID!){ userSessions(userId:$u){ id } }`, { u: uid }, { token: trader.accessToken }))).toBe('FORBIDDEN');
  });
});

describe('encryption at rest', () => {
  it('stores phone numbers only as AES-GCM ciphertext plus a blind index, and still finds them', async () => {
    const PHONE = '9000012345';
    const otp = await gql(`mutation{ requestSignupOtp(phone:"${PHONE}"){ devCode } }`);
    const { rows: o } = await pg.query(`SELECT phone FROM otp_challenges WHERE purpose = 'signup' ORDER BY created_at DESC LIMIT 1`);
    expect(o[0].phone).toMatch(/^[0-9a-f]{64}$/); // never the number itself
    await gql(`mutation($i:RegisterInput!){ registerTrader(input:$i){ status } }`, { i: { displayName: 'Enc Test', username: 'enc.test', phone: PHONE, email: 'Enc@Example.com', password: 'Enc-Strong-Pass-1', code: otp.data.requestSignupOtp.devCode } });
    const { rows } = await pg.query(`SELECT phone, email, phone_enc, phone_hash, email_enc FROM users WHERE username = 'enc.test'`);
    expect(rows[0].phone).toBeNull();
    expect(rows[0].email).toBeNull();
    expect(rows[0].phone_enc).toMatch(/^enc:v2:k1:/);
    expect(rows[0].phone_enc).not.toContain(PHONE);
    expect(decryptField(rows[0].phone_enc, 'users.phone')).toBe('+91' + PHONE);
    expect(decryptField(rows[0].email_enc, 'users.email')).toBe('enc@example.com');
    // bound to its column: the same ciphertext can't be read as another field
    expect(() => decryptField(rows[0].phone_enc, 'users.email')).toThrow();
    // lookups by blind index still work: the same phone can't register again
    const otp2 = await gql(`mutation{ requestSignupOtp(phone:"${PHONE}"){ devCode } }`);
    const dup = await gql(`mutation($i:RegisterInput!){ registerTrader(input:$i){ status } }`, { i: { displayName: 'Enc Two', username: 'enc.two', phone: PHONE, password: 'Enc-Strong-Pass-1', code: otp2.data.requestSignupOtp.devCode } });
    expect(dup.errors?.[0].message).toMatch(/already has an account/);
  });

  it('rotates keys: old ciphertext stays readable via the previous key and is flagged for re-encryption', () => {
    const old = encryptField('secret-value', 'users.phone');
    const saved = { k: process.env.DATA_ENCRYPTION_KEY, id: process.env.DATA_ENCRYPTION_KEY_ID, prev: process.env.DATA_ENCRYPTION_KEYS_PREVIOUS };
    try {
      process.env.DATA_ENCRYPTION_KEYS_PREVIOUS = `k1:${saved.k}`;
      process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
      process.env.DATA_ENCRYPTION_KEY_ID = 'k2';
      (require('../src/config/env') as { resetEnvCache?: () => void }).resetEnvCache?.();
      resetKeyRing();
      expect(decryptField(old, 'users.phone')).toBe('secret-value');
      expect(needsRotation(old)).toBe(true);
      const fresh = encryptField('secret-value', 'users.phone');
      expect(fresh.startsWith('enc:v2:k2:')).toBe(true);
      expect(needsRotation(fresh)).toBe(false);
    } finally {
      if (saved.k === undefined) delete process.env.DATA_ENCRYPTION_KEY; else process.env.DATA_ENCRYPTION_KEY = saved.k;
      // Assigning undefined to process.env stores the string "undefined", overriding the k1 default in CI.
      if (saved.id === undefined) delete process.env.DATA_ENCRYPTION_KEY_ID; else process.env.DATA_ENCRYPTION_KEY_ID = saved.id;
      if (saved.prev === undefined) delete process.env.DATA_ENCRYPTION_KEYS_PREVIOUS; else process.env.DATA_ENCRYPTION_KEYS_PREVIOUS = saved.prev;
      (require('../src/config/env') as { resetEnvCache?: () => void }).resetEnvCache?.();
      resetKeyRing();
    }
    expect(process.env.DATA_ENCRYPTION_KEY_ID).toBe(saved.id);
    expect(decryptField(old, 'users.phone')).toBe('secret-value');
  });
});


describe('input validation', () => {
  const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status } }`;
  it('rejects malformed input objects with a readable BAD_USER_INPUT message', async () => {
    const t = await login('trader.one');
    const { rows } = await pg.query(`SELECT id FROM instruments LIMIT 1`);
    const base = { instrumentId: rows[0].id, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() };
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...base, instrumentId: 'not-a-uuid' }, /Invalid instrument/],
      [{ ...base, quantity: 0 }, /at least 1/],
      [{ ...base, quantity: 5_000_000 }, /too large/],
      [{ ...base, type: 'LIMIT', limitPrice: '12.345' }, /up to 2 decimals/],
      [{ ...base, idempotencyKey: 'x' }, /idempotency key/],
    ];
    for (const [i, rx] of cases) {
      const r = await gql(PLACE, { i }, { token: t.accessToken });
      expect(code(r)).toBe('BAD_USER_INPUT');
      expect(r.errors?.[0].message).toMatch(rx);
    }
    const pay = await gql(`mutation($i:PaymentRequestInput!){ requestPayment(input:$i){ id } }`, { i: { type: 'DEPOSIT', amount: '-5', idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(code(pay)).toBe('BAD_USER_INPUT');
    const signup = await gql(`mutation($i:RegisterInput!){ registerTrader(input:$i){ status } }`, { i: { displayName: 'X', username: 'ab', phone: 'abc', password: 'short', code: '12' } });
    expect(code(signup)).toBe('BAD_USER_INPUT');
  });

  it('rejects control characters, bidi overrides and oversized strings anywhere in the request', async () => {
    expect(code(await gql(`mutation($u:String!,$p:String!){ login(username:$u,password:$p){ accessToken } }`, { u: 'trader.one\u0000', p: 'x' }))).toBe('BAD_USER_INPUT');
    expect(code(await gql(`mutation($u:String!,$p:String!){ login(username:$u,password:$p){ accessToken } }`, { u: 'admin‮exe', p: 'x' }))).toBe('BAD_USER_INPUT');
    const t = await login('trader.one');
    expect(code(await gql(`query($q:String!){ searchInstruments(query:$q){ id } }`, { q: 'a'.repeat(6000) }, { token: t.accessToken }))).toBe('BAD_USER_INPUT');
    // ordinary Unicode (names, ₹, emoji) is fine
    const ok = await gql(`query($q:String!){ searchInstruments(query:$q){ id } }`, { q: 'Rāmā ₹ 🙂' }, { token: t.accessToken });
    expect(ok.errors).toBeUndefined();
  });
});

describe('automated trading (paper)', () => {
  const F = 'id status version position entryPrice stopReason today { pnl orders }';
  const SAVE = `mutation($i:SaveStrategyInput!){ saveStrategy(input:$i){ ${F} } }`;
  let instrumentId: string;
  const always = { side: 'LONG', entry: [{ left: { type: 'price', field: 'close' }, op: 'above', right: { type: 'number', value: 1 } }], exit: [], takeProfitPct: 50 };
  const input = (rules: unknown, extra: Record<string, unknown> = {}) => ({ name: 'Test strategy', instrumentId, interval: 'M1', rules: JSON.stringify(rules), quantity: 2, maxDailyLoss: '100000', maxOrdersPerDay: 10, ...extra });

  beforeAll(async () => {
    const { rows } = await pg.query(`SELECT id FROM instruments WHERE symbol = 'SBIN26NOVFUT'`);
    instrumentId = rows[0].id;
  });

  it('validates rules and keeps strategies private to their owner', async () => {
    const t = await login('trader.one');
    const bad = await gql(SAVE, { i: input({ side: 'LONG', entry: always.entry, exit: [] }) }, { token: t.accessToken });
    expect(code(bad)).toBe('BAD_USER_INPUT');
    expect(bad.errors![0].message).toMatch(/exit condition, a stop-loss or a take-profit/);
    const ok = await gql(SAVE, { i: input(always) }, { token: t.accessToken });
    expect(ok.errors).toBeUndefined();
    expect(ok.data.saveStrategy.status).toBe('DRAFT');
    const other = await login('trader.two');
    const peek = await gql(`query($id:ID!){ strategy(id:$id){ id } }`, { id: ok.data.saveStrategy.id }, { token: other.accessToken });
    expect(code(peek)).toBe('NOT_FOUND');
  });

  it('backtests on in-memory candles and saves the run', async () => {
    const t = await login('trader.one');
    const rules = { side: 'LONG', entry: [{ left: { type: 'ema', period: 9 }, op: 'crossesAbove', right: { type: 'ema', period: 21 } }], exit: [{ left: { type: 'ema', period: 9 }, op: 'crossesBelow', right: { type: 'ema', period: 21 } }], stopLossPct: 1 };
    const s = (await gql(SAVE, { i: input(rules, { interval: 'M15' }) }, { token: t.accessToken })).data.saveStrategy;
    const r = await gql(`mutation($id:ID!){ backtestStrategy(id:$id, days:3){ id metrics trades equity } }`, { id: s.id }, { token: t.accessToken });
    expect(r.errors).toBeUndefined();
    const m = JSON.parse(r.data.backtestStrategy.metrics);
    expect(m.candles).toBeGreaterThan(100);
    expect(m.trades).toBe(JSON.parse(r.data.backtestStrategy.trades).length);
    expect(Number.isInteger(m.netPnl)).toBe(true);
    const runs = await gql(`query($id:ID!){ strategyRuns(strategyId:$id){ id } }`, { id: s.id }, { token: t.accessToken });
    expect(runs.data.strategyRuns).toHaveLength(1);
  });

  it('needs the session consent to start, trades through OrdersService, and closes the position on stop', async () => {
    const t = await freshLogin('trader.three'); // fresh session: rules not accepted yet
    const s = (await gql(SAVE, { i: input(always) }, { token: t.accessToken })).data.saveStrategy;
    const blocked = await gql(`mutation($id:ID!){ startStrategy(id:$id){ id } }`, { id: s.id }, { token: t.accessToken });
    expect(code(blocked)).toBe('FORBIDDEN');
    await acceptConsent(t.accessToken);
    const started = await gql(`mutation($id:ID!){ startStrategy(id:$id){ ${F} } }`, { id: s.id }, { token: t.accessToken });
    expect(started.data.startStrategy.status).toBe('RUNNING');

    const market = app.get(MarketDataService);
    const runner = app.get(AlgoRunnerService);
    const now = Date.now();
    const nextBarSettled = Math.floor(now / 60_000) * 60_000 + 63_000;
    market.setPrice(instrumentId, 80000n); // a tick in the current minute, so that candle exists
    await runner.cycle(nextBarSettled); // ...and has now closed: the entry rule fires
    const after = (await gql(`query($id:ID!){ strategy(id:$id){ ${F} } }`, { id: s.id }, { token: t.accessToken })).data.strategy;
    expect(after.position).toBe(2);
    await runner.cycle(nextBarSettled + 1_000); // same candle again: no second entry
    const { rows: o1 } = await pg.query(`SELECT status, client_ip FROM orders WHERE strategy_id = $1`, [s.id]);
    expect(o1).toHaveLength(1);
    expect(o1[0]).toMatchObject({ status: 'FILLED', client_ip: 'algo' });

    const stopped = await gql(`mutation($id:ID!){ stopStrategy(id:$id){ ${F} } }`, { id: s.id }, { token: t.accessToken });
    expect(stopped.data.stopStrategy).toMatchObject({ status: 'STOPPED', position: 0 });
    const { rows: o2 } = await pg.query(`SELECT side FROM orders WHERE strategy_id = $1 ORDER BY created_at`, [s.id]);
    expect(o2.map((r) => r.side)).toEqual(['BUY', 'SELL']);
    const ev = await gql(`query($id:ID!){ strategyEvents(strategyId:$id){ kind } }`, { id: s.id }, { token: t.accessToken });
    expect(ev.data.strategyEvents.map((e: { kind: string }) => e.kind)).toEqual(['STOPPED', 'EXIT', 'ENTRY', 'STARTED']);
  });

  it('stops by itself and flattens when the daily loss limit is hit', async () => {
    const t = await freshLogin('trader.three');
    await acceptConsent(t.accessToken);
    const s = (await gql(SAVE, { i: input(always, { name: 'Loss guard', maxDailyLoss: '10' }) }, { token: t.accessToken })).data.saveStrategy;
    await gql(`mutation($id:ID!){ startStrategy(id:$id){ id } }`, { id: s.id }, { token: t.accessToken });
    const market = app.get(MarketDataService);
    const runner = app.get(AlgoRunnerService);
    const now = Date.now();
    const nextBarSettled = Math.floor(now / 60_000) * 60_000 + 63_000;
    market.setPrice(instrumentId, 80000n);
    await runner.cycle(nextBarSettled);
    market.setPrice(instrumentId, 79000n); // ₹10 × 2 = ₹20 open loss > ₹10 limit
    await runner.cycle(nextBarSettled + 2_000);
    const st = (await gql(`query($id:ID!){ strategy(id:$id){ ${F} } }`, { id: s.id }, { token: t.accessToken })).data.strategy;
    expect(st).toMatchObject({ status: 'STOPPED', position: 0 });
    expect(st.stopReason).toMatch(/Daily loss limit/);
  });
});

describe('quick unlock: MPIN and fingerprint on a trusted phone', () => {
  const ENROL = `mutation($c:String!,$m:String!,$b:Boolean){ enableQuickUnlock(code:$c, mpin:$m, biometric:$b, deviceName:"Test phone"){ deviceId bioKey } }`;
  const UNLOCK = `mutation($d:ID!,$m:String,$k:String){ quickUnlock(deviceId:$d, mpin:$m, bioKey:$k){ accessToken refreshToken sessionConflict user{ username } } }`;
  async function trust(token: string, mpin: string, biometric = true) {
    await pg.query(`DELETE FROM otp_challenges WHERE purpose = 'device'`); // the request rate limit is tested separately
    const ch = await gql(`mutation{ beginDeviceTrust{ method sentTo devCode } }`, {}, { token });
    expect(ch.errors).toBeUndefined();
    const c = ch.data.beginDeviceTrust.method === 'SMS' ? ch.data.beginDeviceTrust.devCode : PW;
    return { ch: ch.data.beginDeviceTrust, c, r: await gql(ENROL, { c, m: mpin, b: biometric }, { token }) };
  }
  beforeAll(() => tokenCache.delete('trader.three'));
  afterAll(() => tokenCache.delete('trader.three'));

  it('enrolls using the signed-in session, refuses weak MPINs, and excludes administrators', async () => {
    const t = await login('trader.three');
    const ch = await gql(`mutation{ beginDeviceTrust{ method } }`, {}, { token: t.accessToken });
    expect(ch.data.beginDeviceTrust.method).toBe('SESSION');
    const enrolled = await gql(ENROL, { c: '', m: '4826', b: false }, { token: t.accessToken });
    expect(enrolled.errors).toBeUndefined();
    const weak = await trust(t.accessToken, '1234');
    expect(weak.r.errors?.[0].message).toMatch(/too easy/);
    const web = await gql(ENROL, { c: '1', m: '4826', b: false }, { token: t.accessToken, mobile: false });
    expect(code(web)).toBe('UNAUTHENTICATED');
    const a = await adminLogin('admin');
    const adm = await gql(`mutation{ beginDeviceTrust{ method } }`, {}, { token: a.token });
    expect(code(adm)).toBe('FORBIDDEN');
  });

  it('unlocks with the MPIN or the fingerprint key, replacing the phone’s previous session', async () => {
    const t = await login('trader.three');
    const { r } = await trust(t.accessToken, '4826');
    expect(r.errors).toBeUndefined();
    const { deviceId, bioKey } = r.data.enableQuickUnlock;
    expect(bioKey).toHaveLength(43);
    const [row] = (await pg.query(`select mpin_hash, bio_key_hash from device_credentials where id=$1`, [deviceId])).rows;
    expect(row.mpin_hash).toMatch(/^\$argon2id\$/); // never the MPIN itself
    expect(row.bio_key_hash).not.toContain(bioKey);

    const u1 = await gql(UNLOCK, { d: deviceId, m: '4826' });
    expect(u1.data.quickUnlock.user.username).toBe('trader.three');
    expect(u1.data.quickUnlock.sessionConflict).toBe(false);
    // The session the phone had before is gone: reopening the app never counts as another device.
    expect(code(await gql(`{ me { id } }`, {}, { token: t.accessToken }))).toBe('UNAUTHENTICATED');

    const u2 = await gql(UNLOCK, { d: deviceId, k: bioKey });
    expect(u2.data.quickUnlock.accessToken).toBeTruthy();
    expect(code(await gql(`{ me { id } }`, {}, { token: u1.data.quickUnlock.accessToken }))).toBe('UNAUTHENTICATED');
    const me = await gql(`{ me { username } }`, {}, { token: u2.data.quickUnlock.accessToken });
    expect(me.data.me.username).toBe('trader.three');
    const td = await gql(`query($d:ID!){ trustedDevice(deviceId:$d){ biometric deviceName } }`, { d: deviceId }, { token: u2.data.quickUnlock.accessToken });
    expect(td.data.trustedDevice).toEqual({ biometric: true, deviceName: 'Test phone' });
    tokenCache.set('trader.three', { ...t, accessToken: u2.data.quickUnlock.accessToken, refreshToken: u2.data.quickUnlock.refreshToken });
  });

  it('turns itself off after 5 wrong MPINs, and when the password changes', async () => {
    const t = await login('trader.three');
    const { r } = await trust(t.accessToken, '7391', false);
    const d = r.data.enableQuickUnlock.deviceId;
    for (let i = 4; i >= 1; i--) {
      const bad = await gql(UNLOCK, { d, m: '0007' });
      expect(bad.errors?.[0].message).toBe(`Wrong MPIN. ${i} ${i === 1 ? 'try' : 'tries'} left.`);
    }
    const fifth = await gql(UNLOCK, { d, m: '0007' });
    expect(fifth.errors?.[0].message).toMatch(/turned off/);
    const right = await gql(UNLOCK, { d, m: '7391' }); // even the right MPIN no longer works
    expect((right.errors?.[0] as any).extensions.reason).toBe('QUICK_UNLOCK_OFF');
    const audit = await pg.query(`select count(*)::int c from audit_events where action='auth.quick_unlock_failed' and entity_id=$1`, [d]);
    expect(audit.rows[0].c).toBe(5);

    // A forged fingerprint key revokes at once (no guessing).
    const again = await trust(t.accessToken, '7391', true);
    const d2 = again.r.data.enableQuickUnlock.deviceId;
    const forged = await gql(UNLOCK, { d: d2, k: 'x'.repeat(43) });
    expect((forged.errors?.[0] as any).extensions.reason).toBe('QUICK_UNLOCK_OFF');

    // Password change: other phones lose quick unlock.
    const third = await trust(t.accessToken, '7391', false);
    const d3 = third.r.data.enableQuickUnlock.deviceId;
    await pg.query(`update device_credentials set session_id=null where id=$1`, [d3]); // as if enrolled from another phone
    const NEWPW = 'Changed-Passw0rd!x';
    expect((await gql(`mutation($a:String!,$b:String!){ changePassword(currentPassword:$a,newPassword:$b) }`, { a: PW, b: NEWPW }, { token: t.accessToken })).data.changePassword).toBe(true);
    expect((await gql(UNLOCK, { d: d3, m: '7391' })).errors?.[0].message).toMatch(/off on this phone/);
    await gql(`mutation($a:String!,$b:String!){ changePassword(currentPassword:$a,newPassword:$b) }`, { a: NEWPW, b: PW }, { token: t.accessToken });
  });
});

describe('fees: bank & UPI details (maker-checker) and fee payments', () => {
  it('publishes payment details immediately for traders and brokers, then verifies payment', async () => {
    const admin = await adminLogin('admin');
    const checker = await adminLogin('admin');
    const suA = await stepUp(admin.token, 'admin');
    const suC = await stepUp(checker.token, 'admin');
    const ADD = `mutation($i:PayeeAccountInput!){ addPayeeAccount(input:$i){ id status } }`;
    const bad = await gql(ADD, { i: { kind: 'BANK', label: 'HDFC current', accountName: 'K Training Pvt Ltd', accountNumber: '50100123456789', ifsc: 'HDFC123' } }, { token: admin.token, stepUp: suA });
    expect(code(bad)).toBe('BAD_USER_INPUT');
    expect(code(await gql(ADD, { i: { kind: 'UPI', label: 'UPI', accountName: 'K Training', upiId: 'not-a-upi' } }, { token: admin.token, stepUp: suA }))).toBe('BAD_USER_INPUT');
    const add = await gql(ADD, { i: { kind: 'BANK', label: 'HDFC current', accountName: 'K Training Pvt Ltd', bankName: 'HDFC Bank', branch: 'Main Branch', upiId: 'thek@hdfc', accountNumber: '50100123456789', ifsc: 'hdfc0001234' } }, { token: admin.token, stepUp: suA });
    expect(add.data.addPayeeAccount.status).toBe('ACTIVE');
    const id = add.data.addPayeeAccount.id;

    const t = await login('trader.one');
    const visible = async () => (await gql(`{ payeeAccounts { id ifsc } }`, {}, { token: t.accessToken })).data.payeeAccounts.map((p: { id: string }) => p.id);
    expect(await visible()).toContain(id);
    const brokerViewer = await login('broker.one');
    const brokerPayees = await gql(`{ payeeAccounts { id ifsc accountNumber } }`,{}, {token:brokerViewer.accessToken});
    expect(brokerPayees.data.payeeAccounts).toContainEqual(expect.objectContaining({id,ifsc:'HDFC0001234',accountNumber:'50100123456789'}));
    expect(code(await gql(ADD, { i: { kind: 'UPI', label: 'UPI', accountName: 'K', upiId: 'k@okhdfc' } }, { token: t.accessToken }))).toBe('FORBIDDEN');

    const balance = async () => (await gql(`{ accountSummary { balance } }`, {}, { token: t.accessToken })).data.accountSummary.balance;
    const before = await balance();
    const PAY = `mutation($p:ID!,$a:String!,$u:String!,$s:String!){ submitFeePayment(payeeAccountId:$p, amount:$a, purpose:"Course fee, November batch", utr:$u, proof:$s){ id status amount hasProof } }`;
    // A real (tiny) PNG, padded to a realistic size; the upload header allows the larger body.
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a1e2ad3d0000000049454e44ae426082', 'hex'), Buffer.alloc(150 * 1024)]);
    const proof = `data:image/png;base64,${png.toString('base64')}`;
    const up = { token: t.accessToken, headers: { 'x-upload': 'fee-proof' } };
    expect(code(await gql(PAY, { p: id, a: '4999', u: '12', s: proof }, up))).toBe('BAD_USER_INPUT');
    expect(code(await gql(PAY, { p: id, a: '4999', u: 'UTRFAKE123', s: `data:image/png;base64,${Buffer.from('not an image at all, just text pretending'.repeat(5)).toString('base64')}` }, up))).toBe('BAD_USER_INPUT');
    expect((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.accessToken}`, 'x-client': 'mobile' }, body: JSON.stringify({ query: PAY, variables: { p: id, a: '1', u: 'UTRBIG1234', s: proof } }) })).status).toBe(413); // too big without the upload header
    const utr = `UTR${Date.now()}`;
    const paid = await gql(PAY, { p: id, a: '4999', u: utr, s: proof }, up);
    expect(paid.data.submitFeePayment).toMatchObject({ status: 'SUBMITTED', amount: '4999.00', hasProof: true });
    expect(code(await gql(PAY, { p: id, a: '4999', u: utr.toLowerCase(), s: proof }, up))).toBe('CONFLICT');
    const PROOF = `query($id:ID!){ feePaymentProof(id:$id) }`;
    expect((await gql(PROOF, { id: paid.data.submitFeePayment.id }, { token: admin.token })).data.feePaymentProof).toBe(proof);
    expect((await gql(PROOF, { id: paid.data.submitFeePayment.id }, { token: t.accessToken })).data.feePaymentProof).toBe(proof);
    const other = await login('trader.three');
    expect(code(await gql(PROOF, { id: paid.data.submitFeePayment.id }, { token: other.accessToken }))).toBe('NOT_FOUND');
    expect((await pg.query(`SELECT data FROM fee_payment_proofs WHERE fee_payment_id = $1`, [paid.data.submitFeePayment.id])).rows[0].data).not.toContain(png.toString('base64').slice(0, 40)); // encrypted at rest

    const REVIEW = `mutation($id:ID!,$v:Boolean!,$n:String){ reviewFeePayment(id:$id, verified:$v, note:$n){ status } }`;
    expect(code(await gql(REVIEW, { id: paid.data.submitFeePayment.id, v: false }, { token: admin.token }))).toBe('BAD_USER_INPUT');
    expect((await gql(REVIEW, { id: paid.data.submitFeePayment.id, v: true }, { token: admin.token })).data.reviewFeePayment.status).toBe('VERIFIED');
    expect(await balance()).toBe(before); // fees never touch the virtual trading balance
    const mine = (await gql(`{ feePayments { utr status } }`, {}, { token: t.accessToken })).data.feePayments;
    expect(mine).toContainEqual({ utr, status: 'VERIFIED' });

    // Only one bank account (and one UPI ID) is live at a time: the new one replaced the earlier live bank account.
    const statusOf = async (pid: string) => (await pg.query(`SELECT status FROM payee_accounts WHERE id = $1`, [pid])).rows[0].status;
    expect(await statusOf(fundPayeeId)).toBe('DISABLED');
    expect(await visible()).not.toContain(fundPayeeId);
    const ENABLE = `mutation($id:ID!){ enablePayeeAccount(id:$id){ id status approved } }`;
    expect(code(await gql(ENABLE, { id: fundPayeeId }, { token: t.accessToken }))).toBe('FORBIDDEN');
    expect((await gql(ENABLE, { id: fundPayeeId }, { token: admin.token, stepUp: suA })).data.enablePayeeAccount).toMatchObject({ status: 'ACTIVE', approved: true });
    expect(await statusOf(id)).toBe('DISABLED');
    expect(await visible()).toEqual(expect.arrayContaining([fundPayeeId]));
    expect(await visible()).not.toContain(id);
    expect(code(await gql(ENABLE, { id: fundPayeeId }, { token: admin.token, stepUp: suA }))).toBe('CONFLICT'); // already live
    const never = (await pg.query(`INSERT INTO payee_accounts(kind,label,account_name,upi_id,status,created_by_id) SELECT 'UPI','Never approved','K Training','x','DISABLED',id FROM users WHERE username='admin' RETURNING id`)).rows[0].id;
    expect(code(await gql(ENABLE, { id: never }, { token: admin.token, stepUp: suA }))).toBe('CONFLICT');
    expect((await pg.query(`SELECT count(*)::int AS n FROM payee_accounts WHERE status = 'ACTIVE' GROUP BY kind HAVING count(*) > 1`)).rows).toEqual([]);
  });
});

describe('instrument categories and lot details', () => {
  it('labels ETF proxies honestly without replacing their instrument identity', async () => {
    const row=(await pg.query(`INSERT INTO instruments(symbol,name,exchange,segment,lot_size,tick_minor,ref_price_minor,dhan_security_id,dhan_segment) VALUES ('SPX','S&P proxy','US_INDEX','INDEX',1,10,50000,'10009619','INX_EQ') RETURNING id`)).rows[0];
    await pg.query(readFileSync(join(process.cwd(),'drizzle/0026_label_etf_proxies.sql'),'utf8'));
    const renamed=(await pg.query(`SELECT id,symbol,exchange,segment FROM instruments WHERE id=$1`,[row.id])).rows[0];
    expect(renamed).toEqual({id:row.id,symbol:'SPY',exchange:'NYSE',segment:'US_STOCK'});
    await pg.query(readFileSync(join(process.cwd(),'drizzle/0026_label_etf_proxies.sql'),'utf8')); // idempotent
    expect((await pg.query(`SELECT count(*)::int n FROM instruments WHERE symbol='SPY'`)).rows[0].n).toBe(1);
  });

  it('lists MCX, forex, NSE and indices separately, filters mini/mega lots and shows what one lot is', async () => {
    const t = await login('trader.two');
    const Q = `query($c:String,$l:String){ searchInstruments(query:"", category:$c, lotClass:$l, limit:200){ symbol exchange category lotClass lotLabel } }`;
    const mcx = (await gql(Q, { c: 'MCX' }, { token: t.accessToken })).data.searchInstruments;
    expect(mcx.length).toBeGreaterThan(0);
    expect(mcx.every((i: { category: string }) => i.category === 'MCX')).toBe(true);
    const mini = (await gql(Q, { c: 'MCX', l: 'MINI' }, { token: t.accessToken })).data.searchInstruments;
    // Minis are listed as rows linked to their Mega contract (same rate), not the separate MCX mini contracts.
    expect(mini.map((i: { symbol: string }) => i.symbol)).toEqual(expect.arrayContaining([`GOLDM-${CONTRACT_LABEL}-LNK`, `SILVERM-${CONTRACT_LABEL}-LNK`, `CRUDEOILM-${CONTRACT_LABEL}-LNK`]));
    expect(mini.map((i: { symbol: string }) => i.symbol)).not.toContain('GOLDM26NOVFUT');
    expect(mini.find((i: { symbol: string }) => i.symbol === `GOLDM-${CONTRACT_LABEL}-LNK`)).toMatchObject({ lotClass: 'MINI', lotLabel: '100 g' });
    expect(mini.find((i: { symbol: string }) => i.symbol === `SILVERM-${CONTRACT_LABEL}-LNK`).lotLabel).toBe('5 kg');
    const mega = (await gql(Q, { c: 'MCX', l: 'MEGA' }, { token: t.accessToken })).data.searchInstruments;
    expect(mega.find((i: { symbol: string }) => i.symbol === 'GOLD26NOVFUT')).toMatchObject({ lotClass: 'MEGA', lotLabel: '1 kg' });
    const fx = (await gql(Q, { c: 'FOREX' }, { token: t.accessToken })).data.searchInstruments;
    expect(fx).toEqual([expect.objectContaining({ symbol: 'USDINR26NOVFUT', category: 'FOREX', lotLabel: '1,000 USD' })]);
    const nse = (await gql(Q, { c: 'NSE' }, { token: t.accessToken })).data.searchInstruments;
    expect(nse.some((i: { category: string }) => i.category !== 'NSE')).toBe(false);
    // The admin can relabel a lot.
    const admin = await adminLogin('admin');
    const id = (await pg.query(`SELECT id FROM instruments WHERE symbol = 'CRUDEOILM26NOVFUT'`)).rows[0].id;
    const r = await gql(`mutation($i:ID!,$l:String!){ setInstrumentLotLabel(instrumentId:$i, lotLabel:$l){ lotLabel } }`, { i: id, l: '10 bbl' }, { token: admin.token });
    expect(r.data.setInstrumentLotLabel.lotLabel).toBe('10 bbl');
  });
});

describe('broker commission per lot', () => {
  it('pays the broker ₹170 per mini lot (×lots, on opening and on cutting) and lets the admin set their own amounts', async () => {
    const admin = await adminLogin('admin');
    const su = await stepUp(admin.token, 'admin');
    const b1 = (await pg.query(`SELECT id FROM users WHERE username = 'broker.one'`)).rows[0].id;
    const REP = `query($b:ID){ commissionReport(from:"2020-01-01T00:00:00Z", to:"2100-01-01T00:00:00Z", brokerId:$b){ perMiniLot perMegaLot total lines{ username miniLots megaLots commission } } }`;
    const rep = (await gql(REP, { b: b1 }, { token: admin.token })).data.commissionReport;
    expect(rep).toMatchObject({ perMiniLot: '170.00', perMegaLot: '1700.00' });
    for (const l of rep.lines) expect(Number(l.commission)).toBeCloseTo(l.miniLots * 170 + l.megaLots * 1700, 2);
    const traded = rep.lines.find((l: { username: string }) => l.username === 'trader.two');
    expect(traded.miniLots).toBeGreaterThan(0);
    expect(traded.megaLots).toBe(4); // 2 gold lots opened + 2 cut
    // The platform receives brokerage minus broker earnings; both roles can export.
    const platform = await gql(REP, {}, { token: admin.token });
    const feeTotal = Number((await pg.query(`SELECT coalesce(-sum(p.amount_minor),0)::text AS n FROM ledger_postings p JOIN ledger_accounts a ON a.id=p.account_id AND a.type='TRADER_CASH' JOIN journal_entries j ON j.id=p.journal_id AND j.kind='FEE'`)).rows[0].n) / 100;
    const allBroker = Number((await pg.query(`SELECT coalesce(sum(broker_commission_minor),0)::text n FROM orders WHERE status='FILLED'`)).rows[0].n) / 100;
    expect(Number(platform.data.commissionReport.total)).toBeCloseTo(feeTotal-allBroker,2);
    const month = new Date(Date.now()+19800000).toISOString().slice(0,7);
    for(const format of ['PDF','XLSX']) {
      const file = await gql(`query($m:String!,$f:String!){ commissionDownload(month:$m,format:$f){ base64 mimeType } }`, {m:month,f:format}, {token:admin.token});
      expect(file.errors).toBeUndefined();
      expect(Buffer.from(file.data.commissionDownload.base64,'base64').subarray(0,2).toString()).toBe(format==='PDF'?'%P':'PK');
    }
    // Reassignment must neither duplicate admin rows nor reattribute existing broker earnings.
    const traderId=(await pg.query(`SELECT id FROM users WHERE username='trader.two'`)).rows[0].id;
    const b2=(await pg.query(`SELECT id FROM users WHERE username='broker.two'`)).rows[0].id;
    try {
      await pg.query(`UPDATE users SET broker_id=$1 WHERE id=$2`,[b2,traderId]);
      const reassigned=(await gql(REP,{}, {token:admin.token})).data.commissionReport;
      expect(Number(reassigned.total)).toBeCloseTo(feeTotal-allBroker,2);
      expect(reassigned.lines.filter((l:any)=>l.username==='trader.two')).toHaveLength(1);
      expect((await gql(REP,{b:b1},{token:admin.token})).data.commissionReport.total).toBe(rep.total);
    } finally { await pg.query(`UPDATE users SET broker_id=$1 WHERE id=$2`,[b1,traderId]); }
    // Rate changes must not reprice earlier fills.
    await gql(`mutation($b:ID!){ setBrokerCommissionPerLot(brokerId:$b,perMiniLot:"190",perMegaLot:"1900"){ id } }`,{b:b1},{token:admin.token});
    expect((await gql(REP,{b:b1},{token:admin.token})).data.commissionReport.total).toBe(rep.total);
    await gql(`mutation($b:ID!){ setBrokerCommissionPerLot(brokerId:$b,perMiniLot:"170",perMegaLot:"1700"){ id } }`,{b:b1},{token:admin.token});
    // Each broker can have their own amounts.
    const CREATE = `mutation($i:CreateUserInput!){ createUser(input:$i){ id role } }`;
    const ok = await gql(CREATE, { i: { username: 'broker.lot', displayName: 'Lot Broker', phone: '9898000101', role: 'BROKER', tempPassword: 'Brok3r!Pass#26', commissionPerMiniLot: '200' } }, { token: admin.token });
    const id = ok.data.createUser.id;
    const SET = `mutation($b:ID!,$m:String!,$g:String!){ setBrokerCommissionPerLot(brokerId:$b, perMiniLot:$m, perMegaLot:$g){ commissionPerMiniLot commissionPerMegaLot commissionIsDefault } }`;
    expect((await gql(SET, { b: id, m: '180', g: '1800' }, { token: admin.token })).data.setBrokerCommissionPerLot).toEqual({ commissionPerMiniLot: '180.00', commissionPerMegaLot: '1800.00', commissionIsDefault: false });
    expect(code(await gql(SET, { b: id, m: 'abc', g: '1800' }, { token: admin.token }))).toBe('BAD_USER_INPUT');
    // A broker sees only their own report.
    const b = await login('broker.one');
    expect((await gql(REP, {}, { token: b.accessToken })).data.commissionReport.perMiniLot).toBe('170.00');
    expect(code(await gql(REP, { b: id }, { token: b.accessToken }))).toBe('NOT_FOUND');
  });
});

describe('loss watch: warning at 80%, all trades cut at 95%', () => {
  it('warns once at 80% of funds, cuts every open trade at 95% and pauses new trades', async () => {
    const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status rejectReason } }`;
    const market = app.get(MarketDataService);
    const risk = app.get(RiskService);
    const inst = (await pg.query(`SELECT id FROM instruments WHERE symbol = 'ABB26NOVFUT'`)).rows[0].id;
    market.setPrice(inst, 1000000n);
    // A fresh trader with ₹50,000 (approved by the second admin, opening amount credited).
    const admin = await adminLogin('admin');
    const created = await gql(`mutation($i:CreateUserInput!){ createUser(input:$i){ id } }`, { i: { username: 'trader.risk', displayName: 'Risk Trader', phone: '9898000102', role: 'TRADER', tempPassword: PW, openingAmount: '50000', payment: fundEvidence() } }, { token: admin.token });
    const uid = created.data.createUser.id;
    const chk = await adminLogin('admin');
    await gql(`mutation($u:ID!){ approveUser(userId:$u){ status } }`, { u: uid }, { token: chk.token, stepUp: await stepUp(chk.token, 'admin') });
    const t = await login('trader.risk');
    const tok = { token: t.accessToken };
    const STATUS = `{ riskStatus { funds loss lossPct state warnPct cutPct openPositions } }`;
    expect((await gql(STATUS, {}, tok)).data.riskStatus).toMatchObject({ funds: '50000.00', loss: '0.00', state: 'OK', warnPct: 80, cutPct: 95 });

    expect((await gql(PLACE, { i: { instrumentId: inst, side: 'BUY', type: 'MARKET', quantity: 5, idempotencyKey: randomUUID() } }, tok)).data.placeOrder.status).toBe('FILLED');
    const avg = Number((await pg.query(`SELECT avg_price_minor FROM positions WHERE user_id = $1`, [uid])).rows[0].avg_price_minor);
    const priceFor = (lossRupees: number) => BigInt(Math.round(avg - ((lossRupees - 1250) * 100) / 5)); // 10 lots; ₹2,500 brokerage already paid
    const notes = async (kind: string) => (await pg.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND kind = $2`, [uid, kind])).rows[0].n;

    market.setPrice(inst, priceFor(39_000)); // 78%
    await risk.check();
    expect(await notes('risk.warning')).toBe(0);
    market.setPrice(inst, priceFor(41_000)); // 82%
    await risk.check();
    await risk.check(); // a second pass doesn't warn again
    expect(await notes('risk.warning')).toBe(1);
    expect((await gql(STATUS, {}, tok)).data.riskStatus.state).toBe('WARN');

    market.setPrice(inst, priceFor(48_000)); // 96%
    await risk.check();
    expect((await pg.query(`SELECT net_qty FROM positions WHERE user_id = $1`, [uid])).rows[0].net_qty).toBe(0);
    expect(await notes('risk.autocut')).toBe(1);
    const st = (await gql(STATUS, {}, tok)).data.riskStatus;
    expect(st).toMatchObject({ state: 'CUT', openPositions: 0 });
    expect(st.lossPct).toBeGreaterThanOrEqual(95);
    const b1 = (await pg.query(`SELECT count(*)::int AS n FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.username = 'admin' AND n.kind = 'risk.autocut'`)).rows[0].n;
    expect(b1).toBeGreaterThan(0);
    // New trades are paused until funds are added.
    const again = await gql(PLACE, { i: { instrumentId: inst, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, tok);
    expect(again.data.placeOrder.status).toBe('REJECTED');
    expect(again.data.placeOrder.rejectReason).toMatch(/95%/);
    market.setPrice(inst, 636450n);
  });
});

describe('broker creates a trader with an opening amount', () => {
  it('goes to the Super Admin as a request; approving activates the account and credits the amount once', async () => {
    const b = await login('broker.one');
    const tok = { token: b.accessToken };
    const CREATE = `mutation($i:CreateUserInput!){ createUser(input:$i){ id status brokerId openingAmount } }`;
    const base = { username: 'trader.opening', displayName: 'Opening Trader', phone: '9898000112', role: 'TRADER', tempPassword: 'Trad3r!Open#26' };
    expect(code(await gql(CREATE, { i: base }, tok))).toBe('BAD_USER_INPUT'); // amount required from a broker
    expect(code(await gql(CREATE, { i: { ...base, openingAmount: '1000' } }, tok))).toBe('BAD_USER_INPUT'); // below the minimum
    const r = await gql(CREATE, { i: { ...base, openingAmount: '75000', payment: fundEvidence() } }, tok);
    expect(r.data.createUser).toMatchObject({ status: 'PENDING', openingAmount: '75000.00' });
    const id = r.data.createUser.id;
    const admin = await adminLogin('admin');
    const n = await pg.query(`SELECT n.title, n.body FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.username = 'admin' AND n.kind = 'user.review' ORDER BY n.created_at DESC LIMIT 1`);
    expect(n.rows[0].body).toContain('trader.opening');
    expect(n.rows[0].body).not.toContain('75,000');
    expect(n.rows[0].body).toContain('\u2022\u2022\u2022\u2022');
    const seen = await gql(`query($id:ID!){ user(id:$id){ openingAmount status } }`, { id }, { token: admin.token });
    expect(seen.data.user).toMatchObject({ openingAmount: '75000.00', status: 'PENDING' });
    const su = await stepUp(admin.token, 'admin');
    const ap = await gql(`mutation($u:ID!){ approveUser(userId:$u){ status } }`, { u: id }, { token: admin.token });
    expect(ap.data.approveUser.status).toBe('ACTIVE');
    const pay = await pg.query(`SELECT status, amount_minor::text AS amt, requested_by_id, reviewed_by_id FROM payment_requests WHERE user_id = $1`, [id]);
    expect(pay.rows).toHaveLength(1);
    expect(pay.rows[0]).toMatchObject({ status: 'POSTED', amt: '7500000', requested_by_id: b.user.id });
    const bal = await pg.query(`SELECT COALESCE(SUM(p.amount_minor),0)::text AS s FROM ledger_postings p JOIN ledger_accounts a ON a.id = p.account_id WHERE a.owner_id = $1`, [id]);
    expect(bal.rows[0].s).toBe('7500000');
    expect(code(await gql(`mutation($u:ID!){ approveUser(userId:$u){ status } }`, { u: id }, { token: admin.token }))).toBe('CONFLICT');
    expect((await pg.query(`SELECT count(*)::int AS n FROM payment_requests WHERE user_id = $1`, [id])).rows[0].n).toBe(1);
    expect((await pg.query(`SELECT count(*)::int AS n FROM payment_evidence e JOIN payment_requests p ON p.id=e.payment_request_id WHERE e.user_id=$1 AND e.amount_minor=p.amount_minor AND e.purpose='OPENING'`,[id])).rows[0].n).toBe(1);
  });

  it('requires a valid mobile number when the Super Admin creates an account', async () => {
    const admin = await adminLogin('admin');
    const q = `mutation($i:CreateUserInput!){ createUser(input:$i){ id status phone } }`;
    const input = { username: 'broker.mobile', displayName: 'Mobile Broker', role: 'BROKER', tempPassword: PW };
    const missing = await gql(q, {i:input}, {token:admin.token});
    expect(code(missing)).toBe('BAD_USER_INPUT');
    expect(missing.errors![0].message).toContain('Mobile');
    expect(code(await gql(q, {i:{...input,phone:'123'}}, {token:admin.token}))).toBe('BAD_USER_INPUT');
    const valid = await gql(q, {i:{...input,phone:'9898000111'}}, {token:admin.token});
    expect(valid.data.createUser).toMatchObject({status:'ACTIVE',phone:'+919898000111'});
  });

  it('shows encrypted bank/UPI payment evidence to the admin and assigned broker, then rejects without crediting funds', async () => {
    const broker = await login('broker.one'), other = await login('broker.two'), admin = await adminLogin('admin');
    const proof = `data:image/png;base64,${Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a1e2ad3d0000000049454e44ae426082','hex'),Buffer.alloc(150*1024)]).toString('base64')}`;
    const payment = {...fundEvidence(),proof};
    const created = await gql(`mutation($i:CreateUserInput!){ createUser(input:$i){ id status } }`, {i:{username:'trader.proof',displayName:'Proof Trader',phone:'9898000113',role:'TRADER',tempPassword:PW,openingAmount:'65000',payment}}, {token:broker.accessToken,headers:{'x-upload':'fee-proof'}});
    expect(created.errors).toBeUndefined();
    const id = created.data.createUser.id;
    const view = `query($id:ID!){ openingPayment(userId:$id){ id amount utr payerName paidAt hasProof accountNumber ifsc branch upiId } }`;
    const details = (await gql(view,{id},{token:admin.token})).data.openingPayment;
    expect(details).toMatchObject({amount:'65000.00',utr:payment.utr,payerName:payment.payerName,hasProof:true,accountNumber:'50100123456789',ifsc:'HDFC0001234',branch:'Main Branch',upiId:'thek@hdfc'});
    expect((await gql(view,{id},{token:broker.accessToken})).data.openingPayment.utr).toBe(payment.utr);
    expect(code(await gql(view,{id},{token:other.accessToken}))).toBe('NOT_FOUND');
    const raw = (await pg.query(`SELECT utr,payer_name,proof_data FROM payment_evidence WHERE id=$1`,[details.id])).rows[0];
    expect(raw.utr).not.toBe(payment.utr);expect(raw.payer_name).not.toBe(payment.payerName);
    expect(decryptField(raw.utr,'payment_evidence.utr')).toBe(payment.utr);
    const image = `query($id:ID!){ paymentEvidenceProof(id:$id) }`;
    expect((await gql(image,{id:details.id},{token:admin.token})).data.paymentEvidenceProof).toBe(proof);
    expect(code(await gql(image,{id:details.id},{token:other.accessToken}))).toBe('NOT_FOUND');
    const reject = `mutation($id:ID!,$r:String!){ rejectTrader(userId:$id,reason:$r){ status rejectionReason } }`;
    expect(code(await gql(reject,{id,r:'No'},{token:admin.token}))).toBe('BAD_USER_INPUT');
    expect(code(await gql(reject,{id,r:'Payment not found'},{token:broker.accessToken}))).toBe('FORBIDDEN');
    expect((await gql(reject,{id,r:'Payment not found'},{token:admin.token})).data.rejectTrader).toMatchObject({status:'REJECTED',rejectionReason:'Payment not found'});
    expect((await gql(SUMMARY,{u:id},{token:admin.token})).data.accountSummary.balance).toBe('0.00');
    expect((await pg.query(`SELECT count(*)::int AS n FROM payment_requests WHERE user_id=$1`,[id])).rows[0].n).toBe(0);
    expect(code(await gql(`mutation($id:ID!){ approveUser(userId:$id){ id } }`,{id},{token:admin.token}))).toBe('CONFLICT');
    expect(code(await gql(`mutation($id:ID!){ setUserStatus(userId:$id,status:ACTIVE,reason:"Try to bypass rejection"){ id } }`,{id},{token:admin.token}))).toBe('BAD_USER_INPUT');
    expect(code(await gql(`mutation($u:String!,$p:String!){login(username:$u,password:$p){accessToken}}`,{u:'trader.proof',p:PW}))).toBe('UNAUTHENTICATED');
    expect((await pg.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND kind='user.rejected'`,[broker.user.id])).rows[0].n).toBeGreaterThan(0);
  });

  it('rolls back invalid account payment details and prevents reusing an opening payment as a deposit', async () => {
    const broker = await login('broker.one');
    const create = `mutation($i:CreateUserInput!){ createUser(input:$i){ id } }`;
    const base = {username:'trader.reference',displayName:'Reference Trader',phone:'9898000114',role:'TRADER',tempPassword:PW,openingAmount:'50000'};
    expect(code(await gql(create,{i:base},{token:broker.accessToken}))).toBe('BAD_USER_INPUT');
    expect(code(await gql(create,{i:{...base,payment:{...fundEvidence(),payeeAccountId:randomUUID()}}},{token:broker.accessToken}))).toBe('BAD_USER_INPUT');
    expect(code(await gql(create,{i:{...base,payment:{...fundEvidence(),paidAt:'2099-01-01T00:00:00Z'}}},{token:broker.accessToken}))).toBe('BAD_USER_INPUT');
    expect((await pg.query(`SELECT count(*)::int AS n FROM users WHERE username='trader.reference'`)).rows[0].n).toBe(0);
    const payment = fundEvidence();
    expect((await gql(create,{i:{...base,payment}},{token:broker.accessToken})).errors).toBeUndefined();
    expect(code(await gql(create,{i:{...base,username:'trader.reference.dup',phone:'9898000116',payment}},{token:broker.accessToken}))).toBe('CONFLICT');
    expect((await pg.query(`SELECT count(*)::int AS n FROM users WHERE username='trader.reference.dup'`)).rows[0].n).toBe(0);
    const trader = await login('trader.one');
    expect(code(await gql(`mutation($i:PaymentRequestInput!){requestPayment(input:$i){id}}`,{i:{type:'DEPOSIT',amount:'50000',idempotencyKey:randomUUID(),payment}},{token:trader.accessToken}))).toBe('CONFLICT');
  });

  it('retains deposit evidence for review and credits a verified request only once', async () => {
    const trader = await login('trader.one'), admin = await adminLogin('admin');
    const request = `mutation($i:PaymentRequestInput!){ requestPayment(input:$i){id} }`;
    const i = {type:'DEPOSIT',amount:'50000',idempotencyKey:randomUUID(),payment:fundEvidence()};
    expect(code(await gql(request,{i:{...i,payment:undefined}},{token:trader.accessToken}))).toBe('BAD_USER_INPUT');
    const before = Number((await gql(SUMMARY,{}, {token:trader.accessToken})).data.accountSummary.balance);
    const id = (await gql(request,{i},{token:trader.accessToken})).data.requestPayment.id;
    expect((await gql(request,{i},{token:trader.accessToken})).data.requestPayment.id).toBe(id);
    expect(code(await gql(request,{i:{...i,payment:fundEvidence()}},{token:trader.accessToken}))).toBe('CONFLICT');
    const review = await gql(`query($u:ID){paymentRequests(userId:$u){id paymentEvidence{id utr payerName amount accountNumber branch upiId}}}`,{u:trader.user.id},{token:admin.token});
    expect(review.data.paymentRequests.find((p:any)=>p.id===id).paymentEvidence).toMatchObject({utr:i.payment.utr,payerName:'Test Payer',amount:'50000.00',accountNumber:'50100123456789',branch:'Main Branch',upiId:'thek@hdfc'});
    const approve = `mutation($id:ID!){approvePayment(id:$id){id status journalId}}`;
    const a = await gql(approve,{id},{token:admin.token}), b = await gql(approve,{id},{token:admin.token});
    expect(a.data.approvePayment.status).toBe('POSTED');expect(b.data.approvePayment.journalId).toBe(a.data.approvePayment.journalId);
    const after = Number((await gql(SUMMARY,{}, {token:trader.accessToken})).data.accountSummary.balance);
    expect(after-before).toBe(50000);
    expect((await pg.query(`SELECT count(*)::int AS n FROM payment_evidence WHERE payment_request_id=$1`,[id])).rows[0].n).toBe(1);
  });

  it('serializes competing account approval and rejection without crediting a rejected trader', async () => {
    const broker = await login('broker.one'), admin = await adminLogin('admin');
    const created = await gql(`mutation($i:CreateUserInput!){createUser(input:$i){id}}`,{i:{username:'trader.decision.race',displayName:'Decision Trader',phone:'9898000115',role:'TRADER',tempPassword:PW,openingAmount:'50000',payment:fundEvidence()}},{token:broker.accessToken});
    const id=created.data.createUser.id;
    const outcomes = await Promise.all([
      gql(`mutation($id:ID!){approveUser(userId:$id){status}}`,{id},{token:admin.token}),
      gql(`mutation($id:ID!){rejectTrader(userId:$id,reason:"Could not verify payment"){status}}`,{id},{token:admin.token}),
    ]);
    expect(outcomes.filter((r)=>!r.errors)).toHaveLength(1);
    const status=(await pg.query(`SELECT status FROM users WHERE id=$1`,[id])).rows[0].status;
    expect(['ACTIVE','REJECTED']).toContain(status);
    const balance=(await gql(SUMMARY,{u:id},{token:admin.token})).data.accountSummary.balance;
    expect(balance).toBe(status==='ACTIVE'?'50000.00':'0.00');
  });
});

describe('course website', () => {
  it('lists courses publicly, takes enquiries (encrypted, spam-trapped) and lets only a Super Admin work them', async () => {
    const courses = (await gql(`{ siteCourses { slug title fee modules { title topics } } }`)).data.siteCourses;
    expect(courses.length).toBeGreaterThanOrEqual(3);
    const slug = courses[0].slug;
    const SEND = `mutation($i:CourseEnquiryInput!){ submitCourseEnquiry(input:$i) }`;
    expect(code(await gql(SEND, { i: { name: 'Asha', phone: '12345' } }))).toBe('BAD_USER_INPUT');
    expect(code(await gql(SEND, { i: { name: 'Asha', phone: '9876543210', courseSlug: 'no-such-course' } }))).toBe('BAD_USER_INPUT');
    expect((await gql(SEND, { i: { name: 'Asha Rao', phone: '98765 43210', email: 'Asha@Example.com', courseSlug: slug, message: 'Weekend batch?' } })).data.submitCourseEnquiry).toBe(true);
    expect((await gql(SEND, { i: { name: 'Bot', phone: '9876543211', website: 'http://spam' } })).data.submitCourseEnquiry).toBe(true); // trapped, not stored
    const raw = (await pg.query(`SELECT name, phone_enc FROM course_enquiries ORDER BY created_at`)).rows;
    expect(raw.map((r: { name: string }) => r.name)).toEqual(['Asha Rao']);
    expect(raw[0].phone_enc).not.toContain('9876543210');
    const t = await login('trader.one');
    const LIST = `{ courseEnquiries { id name phone email courseSlug status } }`;
    expect(code(await gql(LIST, {}, { token: t.accessToken }))).toBe('FORBIDDEN');
    const admin = await adminLogin('admin');
    const list = (await gql(LIST, {}, { token: admin.token })).data.courseEnquiries;
    expect(list[0]).toMatchObject({ name: 'Asha Rao', phone: '+919876543210', email: 'asha@example.com', courseSlug: slug, status: 'NEW' });
    const upd = await gql(`mutation($id:ID!){ setCourseEnquiryStatus(id:$id, status:"CONTACTED", note:"Called, wants weekend batch"){ status note } }`, { id: list[0].id }, { token: admin.token });
    expect(upd.data.setCourseEnquiryStatus).toMatchObject({ status: 'CONTACTED', note: 'Called, wants weekend batch' });
    expect((await gql(`{ courseEnquiries(status:"NEW") { id } }`, {}, { token: admin.token })).data.courseEnquiries).toEqual([]);
  });

  it('keeps the broker website off by default and only allows live with registration details', async () => {
    expect((await gql(`{ siteBroker { mode offerings brokerage { delivery intraday } } }`)).data.siteBroker).toMatchObject({ mode: 'off', brokerage: { delivery: '0', intraday: '20' } });
    const { CONFIG_REGISTRY } = await import('../src/config-mgmt/registry');
    const s = CONFIG_REGISTRY['site.broker'];
    expect(s.schema.safeParse({ ...s.default, mode: 'live' }).success).toBe(false);
    expect(s.schema.safeParse({ ...s.default, mode: 'preview' }).success).toBe(true);
    expect(s.schema.safeParse({ ...s.default, mode: 'live', legalName: 'Example Broking Pvt Ltd', sebiRegNo: 'INZ000000000', exchanges: [{ name: 'MCX', memberId: '12345' }], address: 'Jaipur', grievanceEmail: 'complaints@example.com' }).success).toBe(true);
  });
});

describe('trader deletes their own account (App Store 5.1.1(v))', () => {
  it('closes the account, signs out every device, cancels waiting orders, keeps records and tells staff', async () => {
    const admin = await adminLogin('admin');
    const created = await gql(`mutation($i:CreateUserInput!){ createUser(input:$i){ id } }`, { i: { username: 'trader.leaving', displayName: 'Leaving Trader', phone: '9898000177', role: 'TRADER', tempPassword: PW, openingAmount: '50000', payment: fundEvidence() } }, { token: admin.token });
    const uid = created.data.createUser.id;
    await gql(`mutation($u:ID!){ approveUser(userId:$u){ status } }`, { u: uid }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    const t = await freshLogin('trader.leaving');
    await acceptConsent(t.accessToken);
    const other = await freshLogin('trader.leaving');
    const tok = { token: t.accessToken };
    const DEL = `mutation($c:String!,$p:String){ deleteMyAccount(confirm:$c, password:$p) }`;

    // A waiting limit order (well below the market) that must be cancelled.
    const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status rejectReason } }`;
    const inst = (await pg.query(`SELECT id FROM instruments WHERE symbol = 'ABB26NOVFUT'`)).rows[0].id;
    app.get(MarketDataService).setPrice(inst, 1000000n);
    const lim = '9000.00';
    const placed = await gql(PLACE, { i: { instrumentId: inst, side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: lim, idempotencyKey: randomUUID() } }, tok);
    expect(placed.data.placeOrder.status).toBe('OPEN');

    // Wrong confirmation word or password changes nothing.
    expect((await gql(DEL, { c: 'delete me', p: PW }, tok)).errors?.[0].message).toMatch(/Type DELETE/);
    expect((await gql(DEL, { c: 'DELETE', p: 'wrong-password' }, tok)).errors?.[0].message).toMatch(/Password is incorrect/);
    expect((await pg.query(`SELECT status FROM users WHERE id = $1`, [uid])).rows[0].status).toBe('ACTIVE');

    // Staff cannot delete themselves here.
    expect((await gql(DEL, { c: 'DELETE', p: PW }, { token: admin.token })).errors?.[0].message).toMatch(/Staff accounts/);

    expect((await gql(DEL, { c: 'delete', p: PW }, tok)).data.deleteMyAccount).toBe(true);
    expect((await pg.query(`SELECT status FROM users WHERE id = $1`, [uid])).rows[0].status).toBe('CLOSED');
    expect((await pg.query(`SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL`, [uid])).rows[0].n).toBe(0);
    expect((await pg.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1 AND status = 'OPEN'`, [uid])).rows[0].n).toBe(0);
    expect((await pg.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1`, [uid])).rows[0].n).toBe(1); // records are kept
    expect((await pg.query(`SELECT count(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'user.self_deleted'`, [uid])).rows[0].n).toBe(1);
    expect((await pg.query(`SELECT count(*)::int AS n FROM notifications WHERE kind = 'account.deletion_requested'`)).rows[0].n).toBeGreaterThan(0);

    // Both devices are signed out, and the password no longer signs in.
    expect(code(await gql(`{ me { id } }`, {}, tok))).toBe('UNAUTHENTICATED');
    expect(code(await gql(`{ me { id } }`, {}, { token: other.accessToken }))).toBe('UNAUTHENTICATED');
    await expect(freshLogin('trader.leaving')).rejects.toThrow();
  });
});

describe('demo account resets at every new sign-in', () => {
  it('cancels waiting orders, clears positions, restores the opening balance and hides the last session', async () => {
    const phone = '9876500011';
    const signIn = async () => {
      const req = await gql(`mutation($p:String!){ requestDemoOtp(phone:$p){ devCode } }`, { p: phone });
      const r = await gql(`mutation($p:String!,$c:String!){ verifyDemoOtp(phone:$p, code:$c){ accessToken sessionConflict user{ id isDemo } } }`, { p: phone, c: req.data.requestDemoOtp.devCode });
      if (r.errors) throw new Error(JSON.stringify(r.errors));
      return r.data.verifyDemoOtp as { accessToken: string; user: { id: string } };
    };
    const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status rejectReason } }`;
    const inst = (await pg.query(`SELECT id FROM instruments WHERE symbol = 'ABB26NOVFUT'`)).rows[0].id;
    app.get(MarketDataService).setPrice(inst, 1000000n);

    const first = await signIn();
    const tok = { token: first.accessToken };
    await acceptConsent(first.accessToken);
    expect((await gql(SUMMARY, {}, tok)).data.accountSummary.balance).toBe('500000.00');
    expect((await gql(PLACE, { i: { instrumentId: inst, side: 'BUY', type: 'MARKET', quantity: 2, idempotencyKey: randomUUID() } }, tok)).data.placeOrder.status).toBe('FILLED');
    expect((await gql(PLACE, { i: { instrumentId: inst, side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: '9000.00', idempotencyKey: randomUUID() } }, tok)).data.placeOrder.status).toBe('OPEN');
    expect((await gql(SUMMARY, {}, tok)).data.accountSummary.balance).not.toBe('500000.00'); // brokerage was cut

    const second = await signIn();
    const tok2 = { token: second.accessToken };
    const uid = second.user.id;
    expect(uid).toBe(first.user.id); // same demo account, fresh slate
    expect((await gql(SUMMARY, {}, tok2)).data.accountSummary.balance).toBe('500000.00');
    expect((await pg.query(`SELECT count(*)::int AS n FROM positions WHERE user_id = $1 AND net_qty <> 0`, [uid])).rows[0].n).toBe(0);
    expect((await pg.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1 AND status = 'OPEN'`, [uid])).rows[0].n).toBe(0);
    expect((await pg.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1`, [uid])).rows[0].n).toBe(2); // records kept for staff
    const seen = await gql(`{ orders(limit:50){ id } }`, {}, tok2);
    expect(seen.data.orders).toHaveLength(0); // the trader sees a clean history
    expect((await pg.query(`SELECT count(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'user.demo_reset'`, [uid])).rows[0].n).toBe(1);

    // Weekly refresh: next week every demo account is signed out and reset, once.
    await acceptConsent(second.accessToken);
    expect((await gql(PLACE, { i: { instrumentId: inst, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, tok2)).errors).toBeUndefined();
    const refresh = app.get(DemoRefreshService);
    expect(await refresh.run()).toBe(0); // already fresh this week
    const nextWeek = new Date(Date.now() + 8 * 86_400_000);
    expect(await refresh.run(nextWeek)).toBeGreaterThanOrEqual(1);
    expect(code(await gql(`{ me { id } }`, {}, tok2))).toBe('UNAUTHENTICATED');
    expect((await pg.query(`SELECT count(*)::int AS n FROM positions WHERE user_id = $1 AND net_qty <> 0`, [uid])).rows[0].n).toBe(0);
    const third = await signIn();
    expect((await gql(SUMMARY, {}, { token: third.accessToken })).data.accountSummary.balance).toBe('500000.00');
    // Idempotent within the week: once refreshed (here: data_since inside next week), this account is left alone.
    await pg.query(`UPDATE users SET data_since = now() + interval '8 days' WHERE id = $1`, [uid]);
    const resets = async () => (await pg.query(`SELECT count(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action = 'user.demo_reset'`, [uid])).rows[0].n;
    const before = await resets();
    await refresh.run(nextWeek);
    expect(await resets()).toBe(before);
  });
});

describe('wipe out', () => {
  const PLACE = `mutation($i:PlaceOrderInput!){ placeOrder(input:$i){ id status } }`;
  let instrumentId: string;
  beforeAll(async () => {
    tokenCache.delete('trader.three');
    instrumentId = (await pg.query(`SELECT id FROM instruments WHERE symbol = 'ABB26NOVFUT'`)).rows[0].id;
    await pg.query(`DELETE FROM otp_challenges WHERE purpose = 'wipe'`);
  });

  it('an approved trader reset disables the account, keeps staff history and re-enables with zero balance', async () => {
    const t = await login('trader.three');
    const broker = await login('broker.two');
    const admin = await adminLogin('admin');
    const buy = await gql(PLACE, { i: { instrumentId, side: 'BUY', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    expect(buy.data.placeOrder.status).toBe('FILLED');
    const req = await gql(`mutation{ requestAccountReset(reason:"Start a fresh trader account",confirm:"WIPE"){ id status } }`, {}, { token: t.accessToken });
    expect(req.data.requestAccountReset.status).toBe('PENDING');
    const DECIDE = `mutation($id:ID!){ decideAccountReset(id:$id,approve:true){ status } }`;
    expect(code(await gql(DECIDE, { id: req.data.requestAccountReset.id }, { token: broker.accessToken }))).toBe('CONFLICT');
    await gql(PLACE, { i: { instrumentId, side: 'SELL', type: 'MARKET', quantity: 1, idempotencyKey: randomUUID() } }, { token: t.accessToken });
    const history = `query($u:ID){ orders(userId:$u,limit:100){ id } }`;
    const before = (await gql(history, { u: t.user.id }, { token: admin.token })).data.orders.length;
    expect((await gql(DECIDE, { id: req.data.requestAccountReset.id }, { token: broker.accessToken })).data.decideAccountReset.status).toBe('APPROVED');
    expect(code(await gql(`{ me { id } }`, {}, { token: t.accessToken }))).toBe('UNAUTHENTICATED');
    expect((await gql(history, { u: t.user.id }, { token: broker.accessToken })).data.orders.length).toBe(before);
    expect((await gql(history, { u: t.user.id }, { token: admin.token })).data.orders.length).toBe(before);
    expect((await gql(SUMMARY, { u: t.user.id }, { token: admin.token })).data.accountSummary.balance).toBe('0.00');
    const reenable = await gql(`mutation($u:ID!){ setUserStatus(userId:$u,status:ACTIVE,reason:"Re-enabled after approved reset"){ status } }`, { u: t.user.id }, { token: broker.accessToken });
    expect(reenable.data.setUserStatus.status).toBe('ACTIVE');
    tokenCache.delete('trader.three');
    const fresh = await login('trader.three');
    expect((await gql(history, {}, { token: fresh.accessToken })).data.orders).toHaveLength(0);
    expect((await gql(SUMMARY, {}, { token: fresh.accessToken })).data.accountSummary.balance).toBe('0.00');
    const unbalanced = await pg.query(`SELECT journal_id FROM ledger_postings GROUP BY journal_id HAVING SUM(amount_minor) <> 0`);
    expect(unbalanced.rows).toHaveLength(0);
  });

  it('Super Admin deletes one broker or trader immediately without changing other accounts', async () => {
    const admin = await adminLogin('admin');
    const checker = await adminLogin('admin');
    const suA = await stepUp(admin.token, 'admin');
    const suC = await stepUp(checker.token, 'admin');
    const id = async (u: string) => (await pg.query(`SELECT id FROM users WHERE username = $1`, [u])).rows[0]?.id as string | undefined;
    const broker = (await id('broker.two'))!;
    const trader = (await id('trader.three'))!;
    expect((await pg.query(`SELECT broker_id FROM users WHERE id = $1`, [trader])).rows[0].broker_id).toBe(broker);
    const others = Number((await pg.query(`SELECT count(*) FROM orders WHERE user_id <> $1`, [trader])).rows[0].count);
    const REQ = `mutation($u:ID!,$r:String!,$w:String!){ requestUserDeletion(userId:$u, reason:$r, confirm:$w){ id status targetUsername } }`;
    const APPROVE = `mutation($id:ID!,$w:String!){ approveUserDeletion(id:$id, confirm:$w) }`;

    // Checks on the request.
    expect((await gql(REQ, { u: trader, r: 'short', w: 'trader.three' }, { token: admin.token, stepUp: suA })).errors?.[0].extensions?.code).toBe('BAD_USER_INPUT');
    expect((await gql(REQ, { u: trader, r: 'Left the course for good', w: 'trader.two' }, { token: admin.token, stepUp: suA })).errors?.[0].extensions?.code).toBe('BAD_USER_INPUT');
    expect((await gql(REQ, { u: admin.id, r: 'Trying to delete an admin', w: 'admin' }, { token: checker.token, stepUp: suC })).errors?.[0].extensions?.code).toBe('FORBIDDEN');

    // Broker first: their trader stays, unassigned.
    const rb = await gql(REQ, { u: broker, r: 'Broker contract ended', w: 'broker.two' }, { token: admin.token, stepUp: suA });
    expect(rb.data.requestUserDeletion).toMatchObject({ status: 'EXECUTED', targetUsername: 'broker.two' });
    expect(await id('broker.two')).toBeUndefined();
    expect((await pg.query(`SELECT broker_id FROM users WHERE id = $1`, [trader])).rows[0].broker_id).toBeNull();

    // Then a trader with orders, positions history, ledger and a past wipe.
    const rt = await gql(REQ, { u: trader, r: 'Left the course for good', w: 'trader.three' }, { token: admin.token, stepUp: suA });
    expect(rt.errors).toBeUndefined();
    const counts = JSON.parse((await gql(`query($u:ID){ userDeletions(userId:$u){ summary } }`, { u: trader }, { token: admin.token })).data.userDeletions[0].summary);
    expect(counts.accounts).toBe(1);
    expect(counts.orders).toBeGreaterThan(0);
    expect(counts.journals).toBeGreaterThan(0);
    tokenCache.delete('trader.three'); tokenCache.delete('broker.two');
    expect(await id('trader.three')).toBeUndefined();
    for (const tbl of ['orders', 'positions', 'payment_requests', 'trading_consents', 'watchlist_items', 'account_wipes', 'sessions']) {
      expect((await pg.query(`SELECT count(*)::int n FROM ${tbl} WHERE user_id = $1`, [trader])).rows[0].n).toBe(0);
    }
    expect((await pg.query(`SELECT count(*)::int n FROM ledger_accounts WHERE owner_id = $1`, [trader])).rows[0].n).toBe(0);
    // Nobody else's data changed, and every remaining journal still balances.
    expect(Number((await pg.query(`SELECT count(*) FROM orders`)).rows[0].count)).toBe(others);
    expect((await pg.query(`SELECT journal_id FROM ledger_postings GROUP BY journal_id HAVING SUM(amount_minor) <> 0`)).rows).toHaveLength(0);
    const login3 = await gql(`mutation{ login(username:"trader.three", password:"${PW}"){ mfaRequired } }`);
    expect(login3.errors?.[0].extensions?.code).toBe('UNAUTHENTICATED');
    // The audit log keeps who deleted whom, and the request history stays readable.
    expect((await pg.query(`SELECT count(*)::int n FROM audit_events WHERE action = 'user.deleted'`)).rows[0].n).toBe(2);
    const hist = (await gql(`query($u:ID){ userDeletions(userId:$u){ status targetUsername summary } }`, { u: trader }, { token: admin.token })).data.userDeletions;
    expect(hist[0]).toMatchObject({ status: 'EXECUTED', targetUsername: 'trader.three' });
    // Data reset history is unaffected by single deletes.
    expect((await gql(`{ platformWipes { id } }`, {}, { token: admin.token })).data.platformWipes).toHaveLength(0);
  });

  it('Super Admin full wipe executes immediately and keeps the audit log', async () => {
    const admin = await adminLogin('admin');
    const checker = await adminLogin('admin');
    const suA = await stepUp(admin.token, 'admin');
    const suC = await stepUp(checker.token, 'admin');
    const REQ = `mutation($r:String!,$w:String!){ requestPlatformWipe(reason:$r, confirm:$w){ id status } }`;
    expect((await gql(REQ, { r: 'End of training batch', w: 'wipe' }, { token: admin.token, stepUp: suA })).errors?.[0].extensions?.code).toBe('BAD_USER_INPUT');
    const req = await gql(REQ, { r: 'End of training batch', w: 'WIPE ALL DATA' }, { token: admin.token, stepUp: suA });
    expect(req.errors).toBeUndefined();
    expect(req.data.requestPlatformWipe.status).toBe('EXECUTED');
    const auditBefore = 0;
    const left = await pg.query(`SELECT role, count(*)::int n FROM users GROUP BY role`);
    expect(left.rows).toEqual([{ role: 'SUPER_ADMIN', n: 1 }]);
    for (const tbl of ['orders', 'positions', 'payment_requests', 'trading_consents', 'strategies', 'watchlist_items', 'ledger_postings', 'journal_entries',
      'ledger_accounts', 'payee_accounts', 'fee_payments', 'config_versions', 'instruments', 'account_wipes']) {
      expect((await pg.query(`SELECT count(*)::int n FROM ${tbl}`)).rows[0].n).toBe(0);
    }
    expect((await pg.query(`SELECT count(*)::int n FROM notifications WHERE kind = 'platform.wipe_completed'`)).rows[0].n).toBe(1);
    // Settings read their defaults again, and both Super Admins can still sign in.
    expect((await gql(`{ appSettings { minDeposit } }`)).data.appSettings.minDeposit).toBe('50000.00');
    expect((await freshLogin('admin')).mfaRequired).toBe(true);
    expect(Number((await pg.query(`SELECT count(*) FROM audit_events`)).rows[0].count)).toBeGreaterThan(auditBefore);
    // Outside an approved wipe, the ledger is still append-only.
    await expect(pg.query(`DELETE FROM audit_events`)).rejects.toThrow(/append-only/);
    expect((await gql(`{ platformWipes { status summary } }`, {}, { token: admin.token })).data.platformWipes[0].status).toBe('EXECUTED');
  });
});


describe('architecture-specific Android downloads', () => {
  it('tells the CI upload why it failed instead of a bare "Internal server error"', async () => {
    const service = app.get(AppReleasesService);
    const auth = jest.spyOn(service, 'verifyCiToken').mockImplementation(() => undefined);
    const store = jest.spyOn(service, 'receiveFromCi').mockRejectedValue(Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' }));
    try {
      const res = await fetch(url.replace('/graphql', '/app-files/ci-upload/variant?version=0.2.0&abi=arm64-v8a'), { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/vnd.android.package-archive' }, body: Buffer.alloc(10) });
      expect(res.status).toBe(500);
      expect(((await res.json()) as { message: string }).message).toMatch(/cannot write APK files to APP_FILES_DIR/);
      expect(service.explainFailure(Object.assign(new Error('x'), { cause: { code: '42P01', message: 'relation "app_releases" does not exist' } }))).toMatch(/Database error 42P01/);
    } finally { auth.mockRestore(); store.mockRestore(); }
  });

  it('keeps a later 32-bit upload out of the main download and serves both files independently', async () => {
    const service = app.get(AppReleasesService);
    const folder = mkdtempSync(join(tmpdir(), 'tradedesk-apk-test-'));
    const storage = jest.spyOn(service, 'filesDir', 'get').mockReturnValue(folder);
    const bytes = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.alloc(2048, 1)]);
    try {
      const universal = await service.receiveFromCi('test-universal', undefined, Readable.from(bytes), bytes.length, '127.0.0.1');
      expect((await service.latest('ANDROID'))?.id).toBe(universal.id);
      const main = await service.receiveFromCi('test-64', undefined, Readable.from(bytes), bytes.length, '127.0.0.1', 'arm64-v8a');
      const compatibility = await service.receiveFromCi('test-32', undefined, Readable.from(bytes), bytes.length, '127.0.0.1', 'armeabi-v7a');
      expect((await service.latest('ANDROID'))?.id).toBe(main.id);
      expect((await service.latest('ANDROID', 'armeabi-v7a'))?.id).toBe(compatibility.id);
      const data = await gql(`{appDownloads{android{id abi downloadPath}android32{id abi downloadPath}}}`);
      expect(data.errors).toBeUndefined();
      expect(data.data.appDownloads.android).toMatchObject({ id: main.id, abi: 'arm64-v8a', downloadPath: '/app-files/android/latest' });
      expect(data.data.appDownloads.android32).toMatchObject({ id: compatibility.id, abi: 'armeabi-v7a', downloadPath: '/app-files/android/32-bit/latest' });
      for (const [route, suffix] of [['/app-files/android/latest', '64-bit.apk'], ['/app-files/android/32-bit/latest', '32-bit.apk']]) {
        const res = await fetch(url.replace('/graphql', route));
        expect(res.status).toBe(200);
        expect(res.headers.get('content-disposition')).toContain(suffix);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
      }
      for (let n = 0; n < 3; n++) await service.receiveFromCi(`test-64-${n}`, undefined, Readable.from(bytes), bytes.length, '127.0.0.1', 'arm64-v8a');
      await (service as any).prune();
      expect((await service.latestApkFile('armeabi-v7a')).row.id).toBe(compatibility.id);
      expect(() => service.receiveFromCi('bad', undefined, Readable.from(bytes), bytes.length, '127.0.0.1', 'x86')).toThrow('Unsupported Android architecture');
    } finally {
      storage.mockRestore();
      if (!folder.startsWith(join(tmpdir(), 'tradedesk-apk-test-'))) throw new Error('Unexpected test folder.');
      rmSync(folder, { recursive: true, force: true });
    }
  });
});


describe('weekly booked display and demo account separation', () => {
  it('resets only the displayed Booked week, preserving lifetime P&L, balances, positions and journal history', async () => {
    const db = app.get(DbService).db, ledger = app.get(LedgerService);
    const name = `weekly.${randomUUID().slice(0, 8)}`;
    const [owner] = await db.insert(userRows).values({ username: name, displayName: 'Weekly display fixture', role: 'TRADER', status: 'ACTIVE', passwordHash: await app.get(PasswordService).hash(PW) }).returning();
    const instrumentId = (await pg.query(`INSERT INTO instruments(symbol,name,exchange,segment,lot_size,ref_price_minor) VALUES($1,'Weekly display instrument','MCX','FUT',1,100000) RETURNING id`, [`WEEK-${randomUUID().slice(0, 8)}`])).rows[0].id;
    const since = tradingWeek.tradingWeekStart();
    const cash = await db.transaction(async tx => {
      const cash = await ledger.cashAccount(tx, owner.id, 'SIMULATED');
      const funding = await ledger.systemAccount(tx, 'FUNDING_SOURCE', 'SIMULATED');
      const pnl = await ledger.systemAccount(tx, 'SIM_MARKET_PNL', 'SIMULATED');
      await ledger.post(tx, { idempotencyKey: randomUUID(), kind: 'OPENING_BALANCE', mode: 'SIMULATED', memo: 'Weekly display funding', postings: [{ accountId: cash, amountMinor: 10000000n }, { accountId: funding, amountMinor: -10000000n }] });
      // Insert historical evidence; never mutate append-only financial records to move their timestamps.
      for (const [amountMinor, at] of [[12345n, new Date(since.getTime() - 1)], [-2345n, new Date(since.getTime() + 1)]] as const) {
        const [order] = await tx.insert(orderRows).values({ userId: owner.id, instrumentId, side: 'SELL', type: 'MARKET', quantity: 1, fillPriceMinor: 100000n, status: 'FILLED', mode: 'SIMULATED', venue: 'SIMULATED', idempotencyKey: randomUUID(), placedById: owner.id, createdAt: at, filledAt: at }).returning();
        const [journal] = await tx.insert(journalEntries).values({ kind: 'TRADE_PNL', mode: 'SIMULATED', memo: 'Weekly display evidence', idempotencyKey: randomUUID(), refType: 'order', refId: order.id, createdAt: at }).returning();
        await tx.insert(ledgerPostings).values([{ journalId: journal.id, accountId: cash, amountMinor, createdAt: at }, { journalId: journal.id, accountId: pnl, amountMinor: -amountMinor, createdAt: at }]);
      }
      await tx.insert(positionRows).values({ userId: owner.id, instrumentId, mode: 'SIMULATED', netQty: 0, avgPriceMinor: 0n, realizedPnlMinor: 10000n });
      return cash;
    });
    const trader = await freshLogin(name);
    const query = `{accountSummary{balance realizedPnl weeklyBookedPnl bookedWeekStartedAt fees} positions{netQty realizedPnl weeklyBookedPnl}}`;
    const before = await gql(query, {}, { token: trader.accessToken });
    expect(before.errors).toBeUndefined();
    expect(before.data.accountSummary).toMatchObject({ balance: '100100.00', realizedPnl: '100.00', weeklyBookedPnl: '-23.45', fees: '0.00', bookedWeekStartedAt: since.toISOString() });
    expect(before.data.positions).toContainEqual({ netQty: 0, realizedPnl: '100.00', weeklyBookedPnl: '-23.45' });
    const historyBefore = (await pg.query(`SELECT count(*)::int AS n FROM ledger_postings WHERE account_id = $1`, [cash])).rows[0].n;
    const clock = jest.spyOn(tradingWeek, 'tradingWeekStart').mockReturnValue(new Date(since.getTime() + 7 * 86400000));
    try {
      const after = await gql(query, {}, { token: trader.accessToken });
      expect(after.errors).toBeUndefined();
      expect(after.data.accountSummary).toMatchObject({ balance: '100100.00', realizedPnl: '100.00', weeklyBookedPnl: '0.00', fees: '0.00' });
      expect(after.data.positions).toContainEqual({ netQty: 0, realizedPnl: '100.00', weeklyBookedPnl: '0.00' });
      expect((await pg.query(`SELECT count(*)::int AS n FROM ledger_postings WHERE account_id = $1`, [cash])).rows[0].n).toBe(historyBefore);
    } finally { clock.mockRestore(); }
  });

  it('filters Real/Demo/All accounts and payment requests before paging and keeps dashboard totals separate', async () => {
    const admin = await adminLogin('admin');
    const prefix = `scope.${randomUUID().slice(0, 8)}`;
    for (const isDemo of [false, true]) {
      const [user] = await app.get(DbService).db.insert(userRows).values({ username: `${prefix}.${isDemo ? 'demo' : 'real'}`, displayName: `${prefix} account`, role: 'TRADER', status: 'ACTIVE', isDemo }).returning();
      await pg.query(`INSERT INTO payment_requests(user_id,type,mode,amount_minor,status,idempotency_key,requested_by_id) VALUES($1,'DEPOSIT','SIMULATED',10000,'REQUESTED',$2,$3)`, [user.id, randomUUID(), admin.id]);
    }
    for (const demo of [false, true, null]) {
      const result = await gql(`query($d:Boolean,$q:String){users(isDemo:$d,search:$q,limit:25){total items{isDemo}} paymentRequests(isDemo:$d,search:$q,limit:25){isDemo}}`, { d: demo, q: prefix }, { token: admin.token });
      expect(result.errors).toBeUndefined();
      expect(result.data.users.total).toBe(demo === null ? 2 : 1);
      expect(result.data.paymentRequests).toHaveLength(demo === null ? 2 : 1);
      if (demo !== null) expect([...result.data.users.items, ...result.data.paymentRequests].every((r: any) => r.isDemo === demo)).toBe(true);
      const counts = (await pg.query(`SELECT count(*) FILTER(WHERE NOT is_demo)::int AS real, count(*) FILTER(WHERE is_demo)::int AS demo FROM users WHERE role='TRADER'`)).rows[0];
      const overview = await gql(`query($d:Boolean){adminOverview(isDemo:$d){traders realTraders demoTraders}}`, { d: demo }, { token: admin.token });
      expect(overview.errors).toBeUndefined();
      expect(overview.data.adminOverview).toEqual({ traders: demo === null ? counts.real + counts.demo : demo ? counts.demo : counts.real, realTraders: counts.real, demoTraders: counts.demo });
    }
    const page = await gql(`query($q:String){users(isDemo:false,search:$q,limit:1,offset:1){total items{id}}}`, { q: prefix }, { token: admin.token });
    expect(page.errors).toBeUndefined(); expect(page.data.users).toEqual({ total: 1, items: [] });
    const overview = await gql(`{adminOverview{traders realTraders}}`, {}, { token: admin.token });
    expect(overview.data.adminOverview.traders).toBe(overview.data.adminOverview.realTraders);
  });
});

describe('Developer administration', () => {
  it('lets a Super Admin create a Developer who signs in without MFA and inherits administration', async () => {
    const admin = await adminLogin('admin');
    const created = await gql(`mutation($i:CreateUserInput!){createUser(input:$i){id role status}}`, { i: { username: 'developer.test', displayName: 'Developer Test', role: 'DEVELOPER', phone: '+919011112222', tempPassword: PW } }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(created.errors).toBeUndefined();
    expect(created.data.createUser).toMatchObject({ role: 'DEVELOPER', status: 'ACTIVE' });
    const developer = await freshLogin('developer.test');
    expect(developer.mfaRequired).toBe(false);
    expect(developer.accessToken).toBeTruthy();
    const overview = await gql(`{adminOverview{traders brokers}}`, {}, { token: developer.accessToken });
    expect(overview.errors).toBeUndefined();
    expect((await gql(`{configItems{key label}}`, {}, { token: developer.accessToken })).errors).toBeUndefined();
    expect((await gql(`{dhanIntegrationStatus{configured connected}}`, {}, { token: developer.accessToken })).errors).toBeUndefined();
    expect(code(await gql(`mutation{beginDhanConnection}`, {}, { token: admin.token }))).toBe('FORBIDDEN');
    // Without configured credentials a Developer gets setup guidance, not an authorization/MFA rejection.
    expect(code(await gql(`mutation{beginDhanConnection}`, {}, { token: developer.accessToken }))).toBe('BAD_USER_INPUT');

    // Only a Developer can create a Super Admin; several can be active.
    const C = `mutation($i:CreateUserInput!){createUser(input:$i){id role status}}`;
    const byAdmin = await gql(C, { i: { username: 'superadmin.two', displayName: 'Second Admin', role: 'SUPER_ADMIN', phone: '+919011113333', tempPassword: PW } }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') });
    expect(code(byAdmin)).toBe('FORBIDDEN');
    const byDev = await gql(C, { i: { username: 'superadmin.two', displayName: 'Second Admin', role: 'SUPER_ADMIN', phone: '+919011113333', tempPassword: PW } }, { token: developer.accessToken });
    expect(byDev.errors).toBeUndefined();
    expect(byDev.data.createUser.role).toBe('SUPER_ADMIN');
    expect(byDev.data.createUser.status).toBe('ACTIVE');
    // Two Super Admins are active together now.
    const { rows } = await pg.query(`SELECT count(*)::int AS n FROM users WHERE role = 'SUPER_ADMIN' AND status = 'ACTIVE'`);
    expect(rows[0].n).toBeGreaterThanOrEqual(2);
    // Only a Developer can suspend a Super Admin.
    const S = `mutation($u:ID!,$s:UserStatus!,$r:String!){ setUserStatus(userId:$u, status:$s, reason:$r){ status } }`;
    const id = byDev.data.createUser.id;
    expect(code(await gql(S, { u: id, s: 'SUSPENDED', r: 'Not needed now' }, { token: admin.token, stepUp: await stepUp(admin.token, 'admin') }))).toBe('FORBIDDEN');
    const off = await gql(S, { u: id, s: 'SUSPENDED', r: 'Not needed now' }, { token: developer.accessToken, stepUp: await stepUp(developer.accessToken, 'developer.test') });
    expect(off.errors).toBeUndefined();
    expect(off.data.setUserStatus.status).toBe('SUSPENDED');
  });
});
