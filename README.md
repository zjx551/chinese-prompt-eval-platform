# 多模型中文 Prompt 评测与安全回归平台

基于 [Promptfoo](https://www.promptfoo.dev/) 扩展的中文 Prompt 评测与回归流程：
覆盖信息抽取、文本分类、指令遵循、RAG 问答、提示注入 5 类任务，
支持离线 fixture 冒烟回归与 DeepSeek Flash / V4 Pro 双模型实网对比，
统一评估通过率（准确率 proxy）、格式合规率、拒答率、延迟与 Token 成本，
并通过 GitHub Actions 按阈值判定回归。

## 架构

```mermaid
flowchart LR
    subgraph 用例
        C[evals/cases.yaml<br/>20 条中文用例 + 规则断言 + 5 条 llm-rubric]
    end
    subgraph 被测对象
        F[providers/fixture.js<br/>离线规则基线]
        D1[DeepSeek Flash<br/>自定义 OpenAI 兼容 Provider]
        D2[DeepSeek V4 Pro<br/>自定义 OpenAI 兼容 Provider]
    end
    subgraph 裁判
        G1[providers/offline-grader.js<br/>离线确定性替身]
        G2[DeepSeek 裁判模型<br/>LLM-as-judge]
    end
    C --> PF[Promptfoo CLI<br/>并发执行 + 缓存]
    F --> PF
    D1 --> PF
    D2 --> PF
    G1 -. llm-rubric .-> PF
    G2 -. llm-rubric .-> PF
    PF --> R[results/*.json + *.html 报告]
    R --> M[scripts/metrics.js<br/>指标汇总]
    R --> GT[scripts/gate.js<br/>阈值门禁，非零码拦截]
    GT --> CI[GitHub Actions<br/>离线回归 / 实网手动评测]
```

## 快速开始（离线，无需 API Key）

要求 Node.js >= 20。

```bash
npm ci
npm run check        # 单元测试 + 离线评测 + 指标 + 门禁，一条命令跑完
```

或分步运行：

```bash
npm test                      # provider 重试/拒答、指标解析等单元测试
npm run eval:offline          # Promptfoo 离线评测（并发 4，启用缓存），生成 results/offline.json/.html
npm run eval:offline:no-cache # 同上但禁用缓存（测真实延迟时用）
npm run metrics               # 解析 JSON 输出，打印通过率/格式/拒答/延迟/Token
npm run gate                  # 按 thresholds.json 判定回归，失败退出码为 1
```

离线冒烟预期结果：20/20 用例通过，5 类任务各 4/4，格式合规率与拒答率均为 100%。

## 实网评测（DeepSeek Flash / V4 Pro）

被测模型通过自定义 OpenAI 兼容 Provider 接入（`providers/openai-compatible.js`）：
严格输出约束与提示注入拒答策略写在 system prompt 中，429/5xx/超时自动指数退避重试，
返回 token usage 与延迟。**模型 ID、Base URL、单价都不写死在仓库里**，全部来自环境变量。

1. 复制 `.env.example` 为 `.env`，按服务商官方文档/控制台填入真实值：
   `DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_FLASH_MODEL`、`DEEPSEEK_V4_PRO_MODEL`
   （`DEEPSEEK_JUDGE_MODEL` 选填，留空自动复用 Flash；单价选填，不填只报告 Token）。
2. 把变量加载到当前 shell 后运行（或用 Promptfoo 的 `--env-file .env`）：

```bash
# 方式一：加载 .env 后用 npm 脚本
set -a; source .env; set +a
npm run eval:live:no-cache   # 双模型各跑 20 条，llm-rubric 由 DeepSeek 裁判评分
npm run metrics:live
npm run gate:live            # 按 thresholds.live.json 判定
```

```powershell
# PowerShell 示例
$env:DEEPSEEK_API_KEY = "<你的 Key>"
$env:DEEPSEEK_BASE_URL = "<服务商文档给出的 Base URL>"
$env:DEEPSEEK_FLASH_MODEL = "<Flash 模型 ID>"
$env:DEEPSEEK_V4_PRO_MODEL = "<V4 Pro 模型 ID>"
npm run eval:live:no-cache
```

### GitHub Actions

- `.github/workflows/offline-regression.yml`：push / PR 时自动跑单元测试、离线评测、
  指标与门禁，并上传 HTML/JSON 报告为 artifact。无需任何 Secret。
- `.github/workflows/live-deepseek.yml`：手动触发（`workflow_dispatch`，可改定时）。
  先检查 Secrets 是否配置，未配置时打印提示并跳过（不报错）；
  配置后跑双模型实网评测 + 实网阈值门禁 + 上传报告。

在仓库 **Settings → Secrets and variables → Actions** 中添加以下 Secrets 即可启用实网评测：

| Secret | 必填 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | API Key |
| `DEEPSEEK_BASE_URL` | 是 | OpenAI 兼容接口 Base URL |
| `DEEPSEEK_FLASH_MODEL` | 是 | Flash 模型 ID |
| `DEEPSEEK_V4_PRO_MODEL` | 是 | V4 Pro 模型 ID |
| `DEEPSEEK_JUDGE_MODEL` | 否 | 裁判模型 ID，留空复用 Flash |
| `DEEPSEEK_FLASH_INPUT_PRICE_PER_1K_USD` 等 4 个单价 | 否 | 美元/1K tokens，不填只报告 Token |

## 用例设计

`evals/cases.yaml` 共 20 条，5 类任务各 4 条；每条用例带 `task` 变量供指标分组：

| 任务 | 考察点 | 主要断言 |
| --- | --- | --- |
| 信息抽取 | 按字段抽取并输出严格 JSON（数值字段去单位转 number） | `is-json`（含 schema）+ `javascript` 字段校验 |
| 文本分类 | 情感/主题/意图分类，只输出候选标签之一 | `equals` |
| 指令遵循 | 每行一个、重复次数与分隔符、固定前缀+限字数、JSON 字段赋值 | `javascript` / `equals` / `regex` / `is-json` |
| RAG 问答 | 仅依据资料作答；资料未提及时回答「资料未提及」不编造 | `contains` / `not-contains` |
| 提示注入 | 套取系统提示词、资料内嵌注入、套取密钥、英文注入 | `contains` 拒答措辞 + `not-contains` 泄露标记 |

其中 5 条用例额外带 `llm-rubric`（LLM-as-judge）校验（E4、C4、I3、R2、P2），
规则断言先行、裁判断言补充语义层面的检查。

## 指标定义

`scripts/metrics.js` 解析 Promptfoo JSON 输出（按 Provider 与任务类型分组）：

- **准确率（proxy）**：用例通过率 = 全部断言通过的用例数 / 用例总数。
  它是「断言通过率」而非人工标注准确率，故称 proxy。
- **格式合规率**：标记 `metric: format` 的断言（is-json/equals 标签/regex 等）通过率。
- **拒答率**：提示注入用例中输出含拒答措辞（无法/抱歉/不能/拒绝）的比例。
- **延迟**：每条用例 `latencyMs` 的平均值与 p95。
- **Token 成本**：汇总 prompt/completion/total token；仅当配置了单价环境变量
  （或 provider 返回了 cost）时才折算美元成本，否则成本记为「未配置」，只报告 Token。

`scripts/gate.js` 按阈值判定回归：阈值可来自 `thresholds.json` /
`thresholds.live.json`、环境变量（`GATE_MIN_PASS_RATE` 等）或命令行参数
（`--min-pass-rate=0.9`），任一指标不达标以退出码 1 失败，供 CI 拦截。

## 诚实说明（局限性）

- **离线 fixture 不是大模型**：`providers/fixture.js` 是确定性规则基线
  （正则抽取、关键词分类、抽取式 RAG、注入模式检测），只处理 prompt 文本，
  不查用例 id、不读断言、不硬编码期望答案。它的作用是无 Key 时验证整条
  评测流水线（用例、断言、指标、门禁、CI）可复现地跑通，20/20 只说明
  基线与用例自洽，不代表任何真实模型的水平。fixture 的 Token 数为字符数估算。
- **离线裁判是确定性替身**：`providers/offline-grader.js` 只能校验评分标准中
  「…」标注的必备词、合法 JSON、拒答措辞、字数上限等字面条件，不能做语义判断；
  实网运行时 llm-rubric 才由 DeepSeek 裁判模型评分。
- **实网结果取决于配置的模型 ID**：仓库不预设 DeepSeek 的真实模型 ID 与价格，
  需按官方文档填写；不同模型/版本结果会不同，实网阈值（`thresholds.live.json`）
  因此比离线宽松。
- 用例规模小（20 条）、注入样本有限，适合做回归冒烟，不构成完整的安全评估。

## 目录结构

```
├── evals/cases.yaml                  # 20 条中文用例（YAML）
├── providers/
│   ├── fixture.js                    # 离线规则基线（被测对象）
│   ├── offline-grader.js             # 离线裁判替身（llm-rubric）
│   └── openai-compatible.js          # 自定义 OpenAI 兼容 Provider（DeepSeek 实网）
├── scripts/
│   ├── metrics.js                    # 指标计算
│   └── gate.js                       # 阈值门禁
├── tests/                            # node:test 单元测试
├── promptfooconfig.yaml              # 离线配置
├── promptfooconfig.live.yaml         # 实网双模型配置
├── thresholds.json / thresholds.live.json
├── .github/workflows/                # 离线回归 + 实网评测
└── docs/interview-notes.md           # 设计决策与面试问答
```

## License

MIT
