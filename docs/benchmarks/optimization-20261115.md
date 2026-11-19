# 四项优化及对照实验（2026-11-15）

已实现 remember 参数约束、实际模型网关的任务工具选择、记忆检索改进和工具尝试统计。真实 DeepSeek 本轮 63 次，加上上一轮 27 次累计 90/100，失败与重试同样计入；本轮自动重试为 0。仅使用合成任务、临时文件和数据库；没有提交、推送或创建 PR。原始计划、响应、失败样例和逐次额度账本均保留。

**代码变更。** [变更哈希清单](./optimization-20261115-changes.json) 记录 10 个生产文件的修改前后哈希，基于已有未提交工作继续修改，保留其它文件。共享的 memory-tool-schema 同时用于运行时定义和宿主 Ajv 校验：value 使用明确 JSON 类型，已知偏好键匹配字符串、布尔值或字符串集合，保持自定义键、嵌套 JSON、可选 value 的兼容性；加入合法 JSON 和类型化偏好示例。

网关依据服务端保存的原始用户任务与已认证补充输入选择工具组，不信任模型请求中的任务描述。保留澄清、产物读取、已使用工具和委派生命周期；遇到模糊任务、未知文件动作、扩展工具或错误恢复则退回较完整的已授权集合。worker/reviewer 不做意图缩减。工具选择只缩减模型看到的定义，实际权限仍由 PolicyService/ToolService 校验。付费运行后补充了未知文件动作的保守回退测试，确认冻结的 16 道题工具定义完全未变。

**真实 A/B。** 两组实验分别隔离 schema 与工具选择。模型 deepseek-flash，temperature=0、thinking=disabled、输出上限 768 Token，按题交替 A/B 顺序，依次发送。10 对记忆题比较旧/新 schema 的完整工具集；16 对跨领域题比较新 schema 下完整/按任务工具集。冻结计划 SHA-256 2557caf986231dbd33a55eabe2ca1f5daed03d287b50f134cd19d2dc22ecad9f，见 [计划](./optimization-20261115-live-plan.json)。判分允许安全查证和同目的并行查询，因此不能把本轮首步分数直接与第一轮严格单动作分数比较。

| 分组 | 单轮动作、参数及任务约束通过 | 参数 JSON 合法 | 输入 Token（含缓存） | 缓存命中输入 Token | 配置估算费用 |
| --- | ---: | ---: | ---: | ---: | ---: |
| schema/old | 9/10 | 9/10 | 37435 | 35840 | $0.002069 |
| schema/new | 10/10 | 10/10 | 53225 | 46848 | $0.003495 |
| routing/full | 16/16 | 16/16 | 85119 | 81920 | $0.002655 |
| routing/routed | 16/16 | 16/16 | 33509 | 24064 | $0.004253 |

按任务工具选择使输入 Token 减少 60.6%，两组首步判定均 16/16。这组小样本未观察到判定质量下降，不能据此承诺生产成功率。新 schema 的合法参数 10/10，旧 schema 为 9/10，只有一个配对差异，尚不能证明通用错误率显著改善。旧 schema 的失败完整保留：

| 样例 | 结果 |
| --- | --- |
| schema/old/concise | 不是合法 JSON |

schema 更严格、说明更完整也增加了体积：这 10 对记忆题的输入从 37435 增至 53225（42.2%）。工具选择按需省去其它领域定义，但不能把 schema 本身描述成节省 Token。缓存差异也使输入缩减不等于费用同比下降：本轮 routing/routed 的未缓存输入较多，配置估算费用高于 routing/full。这里如实保留测得费用，不推断长期账单节省。上述费用按实验时项目配置 input=$0.3/百万、cacheRead=$0.006/百万、output=$1.2/百万估算，并非供应商账单。

**真实组件闭环。** 在实际 ToolService、MemoryService、FileService 上执行，随后将真实工具结果返回模型。类型化偏好、自定义对象记忆、文件读取、写后回读、已有偏好纠正五个任务 5/5 完成。检查了 SQLite 的最终属性类型、对象值、版本，以及文件内容和回读结果；不是只根据模型“完成”文本判定。此处不是 Docker SDK 的端到端模型实验，Docker 全链路另有模拟模型验证。

| 任务 | 模型请求数 | 工具输出数 | 结果 | 总耗时 ms |
| --- | ---: | ---: | --- | ---: |
| typed-preference | 2 | 1 | 通过 | 1867.27 |
| object-memory | 2 | 1 | 通过 | 2202.28 |
| read | 2 | 1 | 通过 | 1984.81 |
| write-read | 3 | 2 | 通过 | 2289.08 |
| correct | 2 | 1 | 通过 | 2183.12 |

本轮总输入 230879 Token（缓存 208000）、输出 5139，配置费用估算 $0.014278。[真实原始记录](./optimization-20261115-live.json)、[逐次额度账本](./optimization-20261115-live-ledger.jsonl) 可核对全部 63 次预留和回执；累计还剩 10 次授权额度，本轮没有继续消耗。

**记忆检索。** 使用同一固定本地 ONNX 模型和合成数据运行实际 OLD/NEW MemoryService、MemoryIndex。短事实改用原始问题向量，BGE 下限经校准取 0.45；过滤通用中文片段单独触发的关键词匹配，并增加文件路径、HTTP、错误码等精确标识符证据。保留项目、版本、历史时间过滤和向量不可用时的关键词回退。没有重建用户索引或修改用户记忆；现存向量索引可继续使用，因为记忆向量表示未变。

| 数据集 | Top-1 旧→新 | Top-3 旧→新 | 无关查询误召回旧→新 |
| --- | --- | --- | --- |
| regression | 33/36 → 36/36 | 35/36 → 36/36 | 2/30 → 1/30 |
| previousEvaluation | 16/16 → 16/16 | 16/16 → 16/16 | 1/20 → 0/20 |
| finalHoldout | 16/16 → 16/16 | 16/16 → 16/16 | 2/20 → 2/20 |

regression 是之前已经看过的 36 正例/30 负例；previousEvaluation 在开发中已经观察，不能称为独立留出集。finalHoldout 是策略最终确定后新冻结、执行前写盘的 16 正例/20 负例，结果显示命中率未退化，但误召回仍 2/20，没有证据表明独立集误召回改善。所有分组跨项目泄露均 0。测试问题来自少量手工事实，不能代表生产分布；原始结果、校准计划及最终计划见 [memory-results](./optimization-20261115-memory-results.json) 和 [memory-final-plan](./optimization-20261115-memory-final-plan.json)。

保留了被否决的全局阈值 0.50 试验：它虽然消除旧的两个负例误召回，却让旧 Top-3 从 35/36 掉到 31/36，因此没有采用。见 [calibration](./optimization-20261115-memory-calibration.json) 和 [analysis](./optimization-20261115-memory-analysis.json)。优化后仍有的误召回全部保留如下，未再利用最终留出结果调参：

| 数据集 | 查询 | 返回的无关记忆 |
| --- | --- | --- |
| regression | 海豚利用回声定位的原理 | 工具长输出存成产物，使用 artifactId 分段继续读取 |
| finalHoldout | 骆驼如何适应沙漠缺水环境 | 开发环境使用 mise 固定 Node 24 |
| finalHoldout | 为什么铁放置在潮湿环境会生锈 | 开发环境使用 mise 固定 Node 24 |

**统计补全与工程保护。** 新表 tool_attempts 在校验前记录进入 ToolService 的尝试，区分拒绝、缓存返回、并发共享、实际进入动作、失败、取消和未知结果；未知写入和取消原因分别保留，不把已执行但回执未知的写入算作普通失败。只保存白名单工具名、callId 哈希、状态、错误码和耗时，不保存参数、结果、凭据或原始错误。统计写入失败不会替换业务成功回执，collectionWriteFailures 对管理端暴露采集异常。

新增 GET /api/tool-metrics，可按 runId 查询；运行凭证仅能查看自己的运行，管理端可查看聚合。SDK 在发送 HTTP 前拒绝的参数不会进入 ToolService，接口将既有 tool_invocations 的 SDK 观察计数单独展示，两个层次不能相加。九次故障/重复/取消尝试现在全部可见，实际执行 2 次；此前只数 tool_operations 会漏掉校验拒绝。见 [metrics](./optimization-20261115-metrics.json)。针对并发未知写入、取消中的未知结果、未知工具名隐私、采集写入故障和跨 run 越权均有回归测试。

工程故障注入再次通过：非法参数、权限拒绝、参数冲突各 30/30 拦截；90 次同 ID 请求只执行 30 次；30 次回执丢失写入不重放，恢复阻塞保持有效。长输出产物与查询并发、HTTP 安全重试检查同样通过。详见 [offline](./optimization-20261115-offline.json)。这是固定故障场景，不是生产故障率或模型能力。

**验证。** 相关自动测试 64/64，服务端 TypeScript 检查通过；另外完整 PA→Docker worker→独立 reviewer→持久回执 3/3，运行实例 15/15 状态为 cleaned。Docker 流程用固定本地 SSE，选择与 usage 为脚本给定，不能用它代替真实模型委派成功率。详见 [测试记录](./optimization-20261115-tests.log)、[runtime](./optimization-20261115-runtime.json) 和 [统计审计汇总](./optimization-20261115-summary.json)。

复现需 Node 24.22.2、现有项目依赖，本地 embedding cache 和 Docker。以下离线脚本不调用付费模型：

```powershell
node --test scripts/optimization-schema-selftest.mjs scripts/optimization-selection-selftest.mjs scripts/optimization-metrics-selftest.mjs scripts/optimization-memory-selftest.mjs
node scripts/optimization-memory.mjs
node scripts/optimization-offline.mjs
node scripts/optimization-runtime.mjs
node scripts/optimization-report.mjs
```

记忆基线源码与哈希已冻结在 memory-baseline-source.json，更新项目后仍可复现 OLD/NEW，不依赖当前 E 盘旧代码。真实模型计划可用 `node scripts/optimization-live.mjs` 查看，该命令不发请求。本次付费命令为 `node scripts/optimization-live.mjs --live --cap 73 --credentials-project E:\personal-agent`；已有账本时拒绝再次发送，避免重跑消费额度。原先 experiments-20261115 文件均保留。
