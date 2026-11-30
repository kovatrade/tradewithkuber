const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

for (const [platform, file] of [['web', '../lib/position-mark.ts'], ['mobile', '../../mobile/src/position-mark.ts']]) {
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { module, exports: module.exports });
  const { markPosition, positionPnlTotal } = module.exports;
  const position = { instrumentId: 'gold', netQty: 2, avgPrice: '125000.01', ltp: '125000.00', unrealizedPnl: '0.00', instrument: { multiplier: 10 } };
  test(`${platform}: live LTP stays distinct from the bid used to value a long position`, () => {
    const result = markPosition(position, { ltp: '125012.00', bid: '125010.03', ask: '125014.00' });
    assert.equal(result.ltp, '125012.00');
    assert.equal(result.unrealizedPnl, '200.40');
    assert.equal(position.unrealizedPnl, '0.00', 'quote updates do not mutate the stored position');
  });
  test(`${platform}: shorts use the ask and contract multiplier, with exact paise`, () => {
    const result = markPosition({ ...position, netQty: -3 }, { ltp: '124990.00', bid: '124988.00', ask: '124992.02' });
    assert.equal(result.unrealizedPnl, '239.70');
    assert.equal(positionPnlTotal([result, { ...position, unrealizedPnl: '-200.40' }]), '39.30');
  });
  test(`${platform}: a missing touch uses the last traded price and missing metadata preserves the server mark`, () => {
    assert.equal(markPosition(position, { ltp: '125000.02', bid: '0.00' }).unrealizedPnl, '0.20');
    assert.equal(markPosition({ ...position, instrument: undefined, unrealizedPnl: '12.34' }, { ltp: '125010.00', bid: '125005.00' }).unrealizedPnl, '12.34');
  });
}
