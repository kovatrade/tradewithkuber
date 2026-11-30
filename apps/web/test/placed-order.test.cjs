const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

for (const [platform, file] of [['web', '../components/ModifyOrder.tsx'], ['mobile', '../../mobile/src/modify-order.tsx']]) {
  function receipt(status, error) {
    const module = { exports: {} };
    const order = { id: 'limit-1', instrumentId: 'gold', type: 'LIMIT', side: 'BUY', quantity: 2, limitPrice: '123000.00', status: 'OPEN' };
    const view = ({ children }) => React.createElement('div', null, children);
    const ui = {
      useQuery: (_query, variables) => {
        assert.equal(variables.id, order.id);
        return { data: { orders: [{ ...order, status }] }, error, refetch: async () => {} };
      },
      useToast: () => () => {},
      Notice: view, Row: view,
      Button: ({ title, disabled }) => React.createElement('button', { disabled }, title),
    };
    const mocks = {
      '@/lib/hooks': ui, '@/components/ui': ui, './ui': ui,
      'react-native': { View: view },
      './active': { useActive: () => true },
      '@/lib/format': { inr: String }, './theme': { inr: String },
    };
    const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    vm.runInNewContext(source, { module, exports: module.exports, require: name => name === 'react' || name === 'react/jsx-runtime' ? require(name) : mocks[name] ?? {} });
    return renderToStaticMarkup(React.createElement(module.exports.PlacedOrderActions, { order, onDismiss: () => {} }));
  }

  test(`${platform}: a just-placed pending Limit has a Modify action`, () => {
    const html = receipt('OPEN');
    assert.match(html, /Limit pending/);
    assert.match(html, /Modify order/);
    assert.match(html, /New order/);
  });
  for (const status of ['FILLED', 'CANCELLED', 'REJECTED']) {
    test(`${platform}: a ${status} order cannot be modified from the placement receipt`, () => {
      assert.doesNotMatch(receipt(status), /Modify order/);
    });
  }
  test(`${platform}: Modify is disabled when order status cannot be refreshed`, () => {
    const html = receipt('OPEN', 'Network unavailable');
    assert.match(html, /Unable to refresh order status/);
    assert.match(html, /<button\b[^>]*\bdisabled=""[^>]*>Modify order/);
  });
}
