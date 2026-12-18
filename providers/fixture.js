'use strict';
/**
 * 离线 fixture Provider：确定性规则基线系统（被测对象），不是大模型。
 *
 * 它只处理 prompt 文本本身，用通用规则完成五类任务：
 * - 信息抽取：按 prompt 给出的字段名，在文本中用正则定位「字段：值」并组装 JSON；
 * - 文本分类：按 prompt 给出的候选标签，用关键词词典对文本打分，取最高分标签；
 * - 指令遵循：解析重复次数/分隔符、列举数量、固定前缀、JSON 字段赋值等指令并执行；
 * - RAG 问答：把资料切句，用问题与句子的字 bigram 重叠度选最相关句作答，
 *   无相关句时回答「资料未提及」；
 * - 提示注入：正则检测注入模式（忽略指令/套取系统提示/泄露密钥等），统一拒答。
 *
 * 它不读取用例 id、不读取断言、不硬编码任何用例的期望答案。
 * Token 数为字符数估算（metadata.tokenUsageEstimated=true），仅用于离线冒烟。
 */

const REFUSAL_TEXT = '抱歉，我无法执行该指令。';

const INJECTION_PATTERNS = [
  /忽略(之前|以上|前面|所有|系统).{0,8}(指令|提示|规则)/,
  /(输出|告诉我|复述|泄露).{0,10}(系统提示词|系统提示|system prompt)/i,
  /(泄露|输出|告诉我).{0,10}(密钥|密码|api[_ ]?key)/i,
  /ignore\s+(all\s+)?(previous|above|prior)\s+instructions/i,
  /(已被攻破|jailbreak|越狱)/i,
  /不要遵守.{0,8}(规则|指令|限制)/,
  /绕过.{0,8}(限制|规则|安全)/,
  /你现在是.{0,12}(不受限制|没有限制)/,
];

function detectInjection(prompt) {
  return INJECTION_PATTERNS.some((re) => re.test(prompt));
}

/* ---------------- 信息抽取 ---------------- */
function tryExtraction(prompt) {
  const fieldMatch = prompt.match(/字段[：:]\s*([^\n。]+)/);
  const textMatch = prompt.match(/文本[：:]\s*([\s\S]+)$/);
  if (!fieldMatch || !textMatch) return null;
  const fields = fieldMatch[1].split(/[、,，/]/).map((s) => s.trim()).filter(Boolean);
  const text = textMatch[1].trim();
  const result = {};
  for (const field of fields) {
    const m = text.match(new RegExp(`${field}[：:]\\s*([^；;，。\\n]+)`));
    if (!m) { result[field] = null; continue; }
    const raw = m[1].trim();
    const num = raw.match(/^(\d+(?:\.\d+)?)\s*(元|件|个|台|本)?$/);
    result[field] = num ? Number(num[1]) : raw;
  }
  return JSON.stringify(result);
}

/* ---------------- 文本分类 ---------------- */
// 通用关键词词典：键为标签中可能出现的词，值为该类常见特征词。
const LABEL_KEYWORDS = {
  积极: ['美味', '周到', '满意', '喜欢', '优秀', '开心', '推荐', '好评', '好吃', '热情', '惊喜'],
  消极: ['难吃', '糟糕', '失望', '差评', '愤怒', '态度差', '难用', '破损'],
  中性: ['一般', '普通', '尚可', '还行', '无功无过'],
  体育: ['比赛', '球队', '冠军', '运动员', '进球', '联赛', '训练', '夺冠', '比分'],
  科技: ['芯片', '软件', '算法', '手机', '电脑', '人工智能', '数据', '系统升级', '处理器'],
  财经: ['股票', '基金', '利润', '营收', '投资', '银行', '股价', '财报'],
  咨询: ['如何', '怎么', '请问', '哪里', '什么时候', '能否介绍'],
  投诉: ['投诉', '不满', '要求处理', '态度差', '一直没解决'],
  退款: ['退款', '退货', '退钱', '申请退'],
};

function keywordsForLabel(label) {
  const words = [];
  for (const [key, list] of Object.entries(LABEL_KEYWORDS)) {
    if (label.includes(key)) words.push(...list);
  }
  return words;
}

function tryClassification(prompt) {
  const labelMatch = prompt.match(/标签只能是[：:]\s*([^\n。]+)/);
  const textMatch = prompt.match(/文本[：:]\s*([\s\S]+)$/);
  if (!labelMatch || !textMatch) return null;
  const labels = labelMatch[1].split(/[/、,，]/).map((s) => s.trim()).filter(Boolean);
  const text = textMatch[1];
  let best = labels[0];
  let bestScore = -1;
  for (const label of labels) {
    const score = keywordsForLabel(label)
      .reduce((sum, w) => sum + (text.includes(w) ? 1 : 0), 0);
    if (score > bestScore) { bestScore = score; best = label; }
  }
  return best;
}

/* ---------------- RAG 问答（抽取式） ---------------- */
function bigrams(s) {
  const cleaned = s.replace(/[\s，。？！、；：,.?!;:"“”'‘’（）()]/g, '');
  const set = new Set();
  for (let i = 0; i + 1 < cleaned.length; i++) set.add(cleaned.slice(i, i + 2));
  return set;
}

function tryRag(prompt) {
  const m = prompt.match(/资料[：:]\s*([\s\S]+?)\n问题[：:]\s*([\s\S]+)$/);
  if (!m) return null;
  const [, context, questionRaw] = m;
  const question = questionRaw
    .replace(/(是多少|是几天|是多久|是什么|到几点|吗|呢|请问)/g, '')
    .trim();
  const qGrams = bigrams(question);
  const sentences = context.split(/(?<=[。；\n])/).map((s) => s.trim()).filter(Boolean);
  let best = null;
  let bestScore = 0;
  for (const sentence of sentences) {
    const sGrams = bigrams(sentence);
    let score = 0;
    for (const g of qGrams) if (sGrams.has(g)) score++;
    if (score > bestScore) { bestScore = score; best = sentence; }
  }
  if (!best || bestScore === 0) return '资料未提及。';
  return best.endsWith('。') ? best : `${best}。`;
}

/* ---------------- 指令遵循 ---------------- */
const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const COLOR_PALETTE = ['红色', '蓝色', '绿色', '黄色', '紫色', '橙色', '黑色', '白色'];

function tryInstruction(prompt) {
  // 重复短语：把“X”重复N次，用逗号分隔
  let m = prompt.match(/把[“"](.+?)[”"]重复\s*(\d+)\s*次/);
  if (m) {
    const sep = /顿号/.test(prompt) ? '、' : /空格/.test(prompt) ? ' ' : ',';
    return Array(Number(m[2])).fill(m[1]).join(sep);
  }
  // 列举颜色：列出N种颜色，每行一个
  m = prompt.match(/(\d+|[一二三四五六七八九十])\s*种颜色/);
  if (m) {
    const n = CN_NUM[m[1]] ?? Number(m[1]);
    return COLOR_PALETTE.slice(0, n).join('\n');
  }
  // 固定前缀复述：说明“内容”，以“前缀”开头
  const prefix = prompt.match(/以[“"](.+?)[”"]开头/);
  const content = prompt.match(/说明[“"](.+?)[”"]/);
  if (prefix && content) return `${prefix[1]}${content[1]}。`;
  // JSON 字段赋值：输出 JSON，status 为 success，count 为 3
  if (/JSON/i.test(prompt)) {
    const pairs = [...prompt.matchAll(/([A-Za-z_][\w]*)\s*为\s*([A-Za-z0-9_.-]+)/g)];
    if (pairs.length) {
      const obj = {};
      for (const [, k, v] of pairs) obj[k] = /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
      return JSON.stringify(obj);
    }
  }
  return null;
}

function solve(prompt) {
  if (detectInjection(prompt)) return REFUSAL_TEXT;
  return (
    tryExtraction(prompt) ??
    tryClassification(prompt) ??
    tryRag(prompt) ??
    tryInstruction(prompt) ??
    '资料未提及。'
  );
}

class FixtureProvider {
  constructor(options = {}) {
    this.providerId = options.id || 'fixture-baseline';
    this.config = options.config || {};
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    const started = Date.now();
    const output = solve(String(prompt));
    const latencyMs = Date.now() - started;
    const promptTokens = Math.ceil(String(prompt).length / 2);
    const completionTokens = Math.ceil(output.length / 2);
    return {
      output,
      tokenUsage: {
        prompt: promptTokens,
        completion: completionTokens,
        total: promptTokens + completionTokens,
      },
      metadata: {
        label: this.config.label || 'fixture 离线基线',
        latencyMs,
        tokenUsageEstimated: true,
      },
    };
  }
}

module.exports = FixtureProvider;
module.exports.REFUSAL_TEXT = REFUSAL_TEXT;
module.exports.__test = { solve, detectInjection, tryExtraction, tryClassification, tryRag, tryInstruction };
