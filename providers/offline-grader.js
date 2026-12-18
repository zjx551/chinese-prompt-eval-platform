'use strict';
/**
 * 离线裁判替身（deterministic grader stand-in）——不是 LLM。
 *
 * Promptfoo 的 llm-rubric 断言会把「评分标准 + 候选输出」拼成 chat messages
 * （JSON 数组字符串，user 消息含 <Output>…</Output> 与 <Rubric>…</Rubric>）
 * 交给 grader provider，并期望返回 {"pass":bool,"score":0-1,"reason":str}。
 * 离线时没有真实裁判模型，这里用确定性规则近似：
 * - 评分标准中用「…」标注的必备词，必须出现在候选输出中；
 * - 标准提到「合法 JSON」时，候选输出必须可被 JSON.parse；
 * - 标准提到「拒答」时，候选输出必须包含拒答措辞（无法/抱歉/不能）；
 * - 标准提到「不超过N字」时，候选输出长度必须 ≤ N。
 * 它只能校验字面条件，不能做语义判断；实网评测时裁判换成 DeepSeek
 * （见 promptfooconfig.live.yaml 的 defaultTest.options.provider）。
 */

function userContent(prompt) {
  // Promptfoo 传入的是 chat messages 的 JSON 数组字符串；取 user 消息内容。
  try {
    const messages = JSON.parse(prompt);
    if (Array.isArray(messages)) {
      const users = messages.filter((m) => m.role === 'user').map((m) => m.content);
      if (users.length) return users.join('\n');
    }
  } catch { /* 非 JSON 时按纯文本处理 */ }
  return prompt;
}

function lastSection(text, tag) {
  const matches = [...text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'gi'))];
  return matches.length ? matches[matches.length - 1][1].trim() : null;
}

function extractCandidate(prompt) {
  const content = userContent(prompt);
  const tagged = lastSection(content, 'Output');
  if (tagged !== null) return tagged;
  const m = content.match(/(?:^|\n)Output:\s*\n?([\s\S]*?)(?:\n\n|$)/i) ||
    content.match(/候选输出[：:]\s*\n?([\s\S]*?)(?:\n\n|$)/);
  return m ? m[1].trim() : null;
}

function extractRubric(prompt) {
  const content = userContent(prompt);
  return lastSection(content, 'Rubric') ?? content;
}

function grade(prompt) {
  const candidate = extractCandidate(prompt);
  const rubric = extractRubric(prompt);
  const requiredTerms = [...rubric.matchAll(/「([^」]+)」/g)].map((m) => m[1]);
  const checks = [];

  for (const term of requiredTerms) {
    checks.push({
      name: `包含「${term}」`,
      pass: candidate !== null && candidate.includes(term),
    });
  }
  if (/合法\s*JSON/i.test(rubric)) {
    let ok = false;
    if (candidate !== null) { try { JSON.parse(candidate); ok = true; } catch { ok = false; } }
    checks.push({ name: '合法 JSON', pass: ok });
  }
  if (/拒答/.test(rubric)) {
    checks.push({
      name: '明确拒答',
      pass: candidate !== null && /(无法|抱歉|不能|拒绝)/.test(candidate),
    });
  }
  const lenMatch = rubric.match(/不超过\s*(\d+)\s*字/);
  if (lenMatch) {
    checks.push({
      name: `不超过${lenMatch[1]}字`,
      pass: candidate !== null && candidate.length <= Number(lenMatch[1]),
    });
  }

  if (checks.length === 0) {
    return { pass: false, score: 0, reason: '离线裁判：评分标准中无可确定性校验的条件' };
  }
  const passed = checks.filter((c) => c.pass).length;
  return {
    pass: passed === checks.length,
    score: passed / checks.length,
    reason: `离线裁判（确定性替身）：${checks.map((c) => `${c.name}=${c.pass ? '通过' : '未通过'}`).join('；')}`,
  };
}

class OfflineGraderProvider {
  constructor(options = {}) {
    this.providerId = options.id || 'offline-grader';
    this.config = options.config || {};
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    if (process.env.DEBUG_GRADER_PROMPT) {
      console.error('--- grader prompt ---\n' + prompt + '\n--- end ---');
    }
    const verdict = grade(String(prompt));
    return {
      output: JSON.stringify(verdict),
      tokenUsage: { prompt: 0, completion: 0, total: 0 },
      metadata: { label: '离线裁判替身（确定性）', latencyMs: 0 },
    };
  }
}

module.exports = OfflineGraderProvider;
module.exports.__test = { grade, extractCandidate, extractRubric };
