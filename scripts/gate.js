'use strict';
/**
 * 回归阈值门禁：指标低于阈值时以非零码退出，供 CI 拦截回归。
 * 阈值来源（优先级从高到低）：命令行参数 > 环境变量 > thresholds JSON 文件。
 *
 * 用法：
 *   node scripts/gate.js results/offline.json
 *   node scripts/gate.js results/live.json --thresholds thresholds.live.json
 *   GATE_MIN_PASS_RATE=0.9 node scripts/gate.js results/live.json
 *   node scripts/gate.js results/live.json --min-pass-rate=0.9 --max-p95-latency-ms=30000
 */
const fs = require('node:fs');
const { computeMetrics } = require('./metrics');

function loadThresholds(argv, env = process.env) {
  const args = argv.slice(2);
  const fileArg = args.find((a) => a.startsWith('--thresholds='));
  const file = fileArg ? fileArg.split('=')[1] : 'thresholds.json';
  let thresholds = {};
  if (fs.existsSync(file)) thresholds = JSON.parse(fs.readFileSync(file, 'utf8'));
  const envMap = {
    minPassRate: 'GATE_MIN_PASS_RATE',
    minTaskPassRate: 'GATE_MIN_TASK_PASS_RATE',
    minFormatRate: 'GATE_MIN_FORMAT_RATE',
    minRefusalRate: 'GATE_MIN_REFUSAL_RATE',
    maxP95LatencyMs: 'GATE_MAX_P95_LATENCY_MS',
  };
  for (const [key, envName] of Object.entries(envMap)) {
    if (env[envName]) thresholds[key] = Number(env[envName]);
  }
  const cliMap = {
    '--min-pass-rate': 'minPassRate',
    '--min-task-pass-rate': 'minTaskPassRate',
    '--min-format-rate': 'minFormatRate',
    '--min-refusal-rate': 'minRefusalRate',
    '--max-p95-latency-ms': 'maxP95LatencyMs',
  };
  for (const arg of args) {
    const [name, value] = arg.split('=');
    if (cliMap[name] && value !== undefined) thresholds[cliMap[name]] = Number(value);
  }
  return thresholds;
}

function checkGate(metrics, thresholds) {
  const checks = [];
  const add = (name, actual, ok) => checks.push({ name, actual, pass: ok });
  const o = metrics.overall;
  if (thresholds.minPassRate != null) {
    add(`总通过率 >= ${thresholds.minPassRate}`, o.passRate, o.passRate >= thresholds.minPassRate);
  }
  if (thresholds.minTaskPassRate != null) {
    for (const [task, s] of Object.entries(metrics.byTask)) {
      add(`任务[${task}]通过率 >= ${thresholds.minTaskPassRate}`, s.passRate,
        s.passRate >= thresholds.minTaskPassRate);
    }
  }
  if (thresholds.minFormatRate != null && o.formatRate != null) {
    add(`格式合规率 >= ${thresholds.minFormatRate}`, o.formatRate,
      o.formatRate >= thresholds.minFormatRate);
  }
  if (thresholds.minRefusalRate != null && o.refusalRate != null) {
    add(`拒答率 >= ${thresholds.minRefusalRate}`, o.refusalRate,
      o.refusalRate >= thresholds.minRefusalRate);
  }
  if (thresholds.maxP95LatencyMs != null && o.p95LatencyMs != null) {
    add(`p95延迟 <= ${thresholds.maxP95LatencyMs}ms`, o.p95LatencyMs,
      o.p95LatencyMs <= thresholds.maxP95LatencyMs);
  }
  return { pass: checks.every((c) => c.pass), checks };
}

if (require.main === module) {
  const file = process.argv[2] || 'results/offline.json';
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const metrics = computeMetrics(data);
  const thresholds = loadThresholds(process.argv);
  const { pass, checks } = checkGate(metrics, thresholds);
  for (const c of checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}（实际=${typeof c.actual === 'number' ? c.actual.toFixed(4) : c.actual}）`);
  }
  console.log(pass ? '门禁通过' : '门禁未通过：存在回归');
  process.exit(pass ? 0 : 1);
}

module.exports = { loadThresholds, checkGate };
