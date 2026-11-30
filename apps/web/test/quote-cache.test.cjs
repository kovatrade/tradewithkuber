const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

for (const [platform, file] of [['web', '../lib/quote-cache.ts'], ['mobile', '../../mobile/src/quote-cache.ts']]) {
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { module, exports: module.exports });
  const create = module.exports.createQuoteCache;
  const quote = { instrumentId: 'gold', ltp: '125000.00', bid: '124999.00', ask: '125001.00', ts: '2026-11-30T10:00:00.000Z' };

  test(`${platform}: Watchlist and Positions observers receive the same immutable quote`, () => {
    const cache = create();
    const seen = [[], []];
    const unwatch = cache.subscribe(ids => { if (ids.includes('gold')) seen[0].push(cache.current().gold); });
    cache.subscribe(ids => { if (ids.includes('gold')) seen[1].push(cache.current().gold); });
    cache.merge([quote]);
    const old = cache.current();
    cache.merge([{ ...quote, ltp: '125002.00' }]);
    assert.strictEqual(seen[0][1], seen[1][1]);
    assert.equal(old.gold.ltp, '125000.00');
    assert.equal(cache.current().gold.ltp, '125002.00');
    unwatch();
    cache.merge([{ ...quote, ltp: '125003.00' }]);
    assert.equal(seen[0].length, 2);
    assert.equal(seen[1].length, 3);
  });

  test(`${platform}: a delayed snapshot from another screen cannot roll back a stream update in the same second`, () => {
    const cache = create();
    cache.merge([quote]);
    const snapshot = cache.capture(['gold']);
    cache.merge([{ ...quote, ltp: '125005.00' }]);
    cache.merge([{ ...quote, ltp: '124990.00' }], snapshot);
    assert.equal(cache.current().gold.ltp, '125005.00');
  });

  test(`${platform}: an older overlapping snapshot cannot replace a newer applied snapshot`, () => {
    const cache = create();
    const first = cache.capture(['gold']), second = cache.capture(['gold']);
    cache.merge([{ ...quote, ltp: '125010.00' }], second);
    cache.merge([quote], first);
    assert.equal(cache.current().gold.ltp, '125010.00');
  });

  test(`${platform}: basic updates retain detail fields and old timestamps are ignored`, () => {
    const cache = create();
    cache.merge([{ ...quote, lowerCircuit: '100000.00', depth: { levels: [{ bidPrice: '124999.00' }] } }]);
    cache.merge([{ ...quote, ltp: '125001.00' }]);
    assert.equal(cache.current().gold.lowerCircuit, '100000.00');
    assert.equal(cache.current().gold.depth.levels[0].bidPrice, '124999.00');
    const current = cache.current();
    cache.merge([{ ...quote, ts: '2026-11-30T09:59:59.000Z' }]);
    assert.strictEqual(cache.current(), current);
  });
}
