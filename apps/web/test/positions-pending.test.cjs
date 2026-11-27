const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function screen(data, canTrade = true) {
  const module = { exports: {} };
  const component = ({ children }) => React.createElement('div', null, children);
  const mocks = {
    '@/lib/hooks': { useQuery: () => ({ data, loading: false, refetch: async () => {} }) },
    '@/lib/format': { inr: v => String(v ?? '0'), tone: () => 'flat' },
    './ScriptName': { ScriptName: ({ i }) => React.createElement('span', null, i?.name) },
    './ui': { useToast: () => () => {}, Empty: component, ErrorState: component, SkeletonRows: component },
  };
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../components/trading.tsx'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(source, { module, exports: module.exports, require: name => name === 'react' || name === 'react/jsx-runtime' ? require(name) : mocks[name] ?? {}, console });
  return renderToStaticMarkup(React.createElement(module.exports.PositionsTable, { canTrade }));
}
const instrument = { symbol: 'GOLDM', name: 'Gold Mini' };
const limit = { id: 'pending-limit', instrumentId: 'gold', type: 'LIMIT', side: 'BUY', quantity: 5, limitPrice: '900.00', instrument };
const position = { id: 'position', instrumentId: 'gold', netQty: 2, avgPrice: '895.00', unrealizedPnl: '4.50', realizedPnl: '0.00', ltp: '900.00', instrument };

test('Positions shows an unfilled limit even when there is no open position, with no fake open P&L or Exit', () => {
  const html = screen({ positions: [], orders: [limit] });
  assert.match(html, /Pending orders \(1\)/);
  assert.match(html, /Gold Mini/);
  assert.match(html, /BUY 5 lots/);
  assert.match(html, /Limit price/);
  assert.match(html, /Modify \/ Cancel/);
  assert.doesNotMatch(html, /Total open P&amp;L|>Exit</);
});

test('a protective SL-M stays visible alongside the real position without adding its quantity to P&L', () => {
  const html = screen({ positions: [position], orders: [{ ...limit, type: 'STOP_LOSS', side: 'SELL', quantity: 2, triggerPrice: '880.00' }] });
  assert.match(html, /SL-M/);
  assert.match(html, /Trigger price/);
  assert.match(html, /Total open P&amp;L/);
  assert.match(html, /4\.50/);
  assert.match(html, />Exit</);
});

test('after execution, the pending row disappears and the filled position is shown', () => {
  const html = screen({ positions: [position], orders: [] });
  assert.doesNotMatch(html, /Pending orders|Waiting orders|Modify \/ Cancel/);
  assert.match(html, /Gold Mini/);
  assert.match(html, /895\.00/);
  assert.match(html, />Exit</);
});

test('read-only positions expose pending orders without trading actions', () => {
  const html = screen({ positions: [], orders: [limit] }, false);
  assert.match(html, /Pending orders/);
  assert.doesNotMatch(html, /Modify \/ Cancel|>Exit</);
});
