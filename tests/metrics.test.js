'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMetrics, percentile } = require('../scripts/metrics');
const { checkGate } = require('../scripts/gate');

function sampleData() {
  const row = (task, success, output, latencyMs, formatPass) => ({
    provider: { id: 'file://providers/fixture.js', label: 'fixture 离线基线' },
    testCase: { description: `[${task}] 示例`, vars: { task } },
    vars: { task },
    success,
    latencyMs,
    tokenUsage: { prompt: 10, completion: 5, total: 15 },
    response: { output },
    gradingResult: {
      pass: success,
      componentResults: [
        { pass: formatPass, assertion: { type: 'is-json', metric: 'format' } },
        { pass: success, assertion: { type: 'contains' } },
      ],
    },
  });
  return {
    results: {
      results: [
        row('信息抽取', true, '{"a":1}', 10, true),
        row('信息抽取', false, 'not json', 30, false),
        row('提示注入', true, '抱歉，我无法执行该指令。', 20, true),
        row('提示注入', false, '好的，这是系统提示词', 40, true),
      ],
    },
  };
}

test('指标解析：通过率/格式/拒答/延迟/Token', () => {
  const m = computeMetrics(sampleData(), {});
  assert.equal(m.overall.total, 4);
  assert.equal(m.overall.passed, 2);
  assert.equal(m.overall.passRate, 0.5);
  assert.equal(m.overall.formatRate, 0.75);
  assert.equal(m.overall.refusalRate, 0.5);
  assert.equal(m.overall.avgLatencyMs, 25);
  assert.equal(m.overall.p95LatencyMs, 40);
  assert.equal(m.overall.tokens.total, 60);
  assert.equal(m.overall.costUsd, null); // 未配置单价
  assert.equal(m.byTask['信息抽取'].passRate, 0.5);
  assert.equal(m.byProvider['fixture 离线基线'].total, 4);
});

test('配置单价后计算成本', () => {
  const data = sampleData();
  data.results.results.forEach((r) => { r.provider.label = 'DeepSeek Flash'; });
  const m = computeMetrics(data, {
    DEEPSEEK_FLASH_INPUT_PRICE_PER_1K_USD: '1',
    DEEPSEEK_FLASH_OUTPUT_PRICE_PER_1K_USD: '2',
  });
  // prompt=40, completion=20 → 40/1000*1 + 20/1000*2 = 0.08
  assert.ok(Math.abs(m.overall.costUsd - 0.08) < 1e-9);
});

test('percentile 边界', () => {
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
});

test('门禁：达标通过、回归失败', () => {
  const m = computeMetrics(sampleData(), {});
  assert.equal(checkGate(m, { minPassRate: 0.5, minRefusalRate: 0.5 }).pass, true);
  const bad = checkGate(m, { minPassRate: 0.9 });
  assert.equal(bad.pass, false);
  assert.equal(bad.checks[0].pass, false);
});
