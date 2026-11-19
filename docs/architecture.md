> 当前范围：2026-11-11 用户明确选择 pi + DeepSeek + Docker。旧执行器、消息桥接、私人 MCP 与 Windows 专用适配均已移除；源码中保留的旧来源类型用于历史记录，不提供相应新入口。

# 重构后的边界与运行协议

2026-11-11。本项目仍以 pi 1.5.2 负责模型与工具循环；Vue、数据库、任务、权限和执行环境由应用持有。它是本地单用户应用，`owner` 用作资源和记忆命名空间，不宣称提供多租户账号系统。

```mermaid
flowchart LR
  UI[Vue 工作台] --> API[认证与应用接口]
  API --> Q[按会话串行的输入队列]
  Q --> RUN[RunService / TaskGraph]
  RUN --> PA[PA · pi RPC 池]
  PA --> TOOLS[工具契约与持久回执]
  TOOLS --> CA[后台 worker · 独立 attempt]
  CA --> REVIEW[只读 reviewer / 测试副本]
  REVIEW --> DELIVERY[交付与通知 outbox]
  RUN --> MEM[本地偏好与记忆]
  TOOLS --> POLICY[任务授权与当前版本校验]
  PA --> GATEWAY[主服务模型代理]
  CA --> GATEWAY
  REVIEW --> GATEWAY
  API --> DB[(SQLite WAL)]
```

## 数据职责

| 实体 | 职责与一致性 |
|---|---|
| conversations / messages | 会话、原始输入、最终答复、归档；消息引用会话 |
| requests / run_inputs | 接收回执、幂等键、下一轮输入与 steer 接收、应用、清除和恢复状态 |
| task_goals / task_dependencies | 任务目标、可信输入来源、结构化约束、父子关系与无环依赖 |
| runs / run_attempts | 一次运行的身份、总截止时间、状态与预算；同一目标可有多个 attempt |
| model_calls / model_http_requests | pi 观察到的模型轮次、代理实际请求、usage、预留量和费用估计 |
| tool_invocations / tool_operations | pi 工具事件与应用端执行回执；按 runId + toolCallId 去重并核对参数指纹 |
| run_events | 单调递增序号和持久事件；SSE 重连补取，最终消息校正流式预览 |
| runtime_interrupts / recovery_items | 待回答问题、恢复位置、未知写入与人工核对结论 |
| authorization_grants / run_credentials / policy_decisions | 授权来源与版本、凭证摘要、逐次决策及工具调用关联 |
| runtime_instances / sandbox_instances | 模型与扩展容器、独立命令容器的实际策略、资源和清理结果 |
| uploads / upload_resources / artifacts / artifact_relations | 附件身份、会话归属、24 小时有效期，产物正文位置、工具调用及输入关联 |
| schedules / schedule_occurrences | 事务更新定时任务，唯一触发记录防止同一时刻重复入队 |
| delegations / reviews / deliveries / notifications | 持久委派、独立验收、基线与交付状态、通知 outbox 和 ACK |

SQLite 采用 WAL、foreign_keys、busy_timeout 和 FULL synchronous。网络与外部进程执行在事务之外。接收请求和用户消息一起提交；终态回复和 outbox 一起提交；记忆版本、证据、索引任务与失效事件一起提交。`begin()` 和运行结算也使用同步事务。

消息、任务依赖、attempt 对任务的引用及产物关系使用实际外键。事件和凭据中的 run 引用保留逻辑关联，以兼容先接收后执行的请求与旧历史；不为不存在的旧 run 伪造执行证据。服务的增量建表、列检查和旧记录验证可重复执行，损坏输入不覆盖原件。

SQLite 保存业务状态。原生 pi JSONL、附件、日志、交付基线和工作副本保留为文件。原生 session 的 ID、分支父节点、compaction、文件哈希及本轮关联另有数据库投影，不重新实现 pi 的会话树。

## 偏好与记忆

`MemoryService` 是权威入口。常用属性有类型规则，集合明确区分替换、添加和移除。已有属性更新必须带读取时的版本；推断只能进入候选，用户确认前不会覆盖明确偏好。

有效时间表示事实何时成立，记录时间表示系统何时得知。纠正生成版本并更新双时间断言；有界纠正保留边界之外的旧事实。导入前不存在的完整历史不能凭空重建，原元数据保留在导入记录中。

来源继承原始标识。摘要、再次注入和整理不会新增独立证据；当前版本的支持数量与全部历史分开。后台整理只使用原始用户输入和控制器确认的执行回执；工具回执不能推断用户画像。候选保存基准版本，提交前再次检查用户纠正。置信度是筛选启发式，不是准确率或执行授权。

上下文先读取当前有效画像，再召回项目事实与经验。画像、检索内容分别计量长度，结构化值、条目版本和时间也计入预算。当前任务约束来自 TaskGraph，优先于记忆。worker 和 reviewer 使用逻辑原项目的记忆，即使执行目录是工作副本。

召回采用 FTS5、中文子串及双字片段，再与本地 embedding 排名融合。作用域、时间、状态和版本先过滤。索引只保存派生数据，可重建；旧向量不能使已纠正或遗忘的内容重新生效。原始证据按身份进一步过滤，跨会话证据不直接暴露给 agent。

公开权重通过本机已有代理从 Hugging Face 官方下载，按固定 revision 校验 LFS SHA-256 与 Git blob。真实离线模型采用 Xenova/bge-small-zh-v1.5：查询附检索指令、CLS 池化、512 维，BGE 相似度下限为 0.42；中文片段匹配、排名与相似度共同参与融合。固定 12 个正例首位命中 11/12、前三位 12/12，4 个无关负例无误召回。原多语言 MiniLM 在同一集合首位为 75%，故切换中文模型。具体样例、遗漏和延迟保存在 memory-quality.json；小样例不代表完整生产质量。

停用保留历史用于管理；彻底遗忘清理内容、版本、断言、向量、索引任务、候选及导入正文。来源排除标记阻止保留聊天被再次提取。聊天、原始执行日志及离线备份是独立资料，需要单独清理。

旧 `profile` / `taste` 映射为画像或偏好。无明确属性或作用域的记录先停用。重复导入跳过；源记录变化或属性冲突写报告，不覆盖当前用户版本。每批保留计数、错误、原 ID、原时间、原类型和来源，原文件不删除。

暂不引入图数据库。当前问题能用作用域、时间、证据链、任务依赖和混合检索表达；真实使用后若反复出现多跳关系漏召回，再用固定查询集比较关系投影与现方案，而非先增加第二个权威存储。

## 调度、工具与恢复

同一会话串行，不同会话共享额度。全局运行调度区分交互、后台执行和整理优先级，并有等待老化。原生 session 文件受资源键保护。RPC 进程按会话、模型、目录、角色、模式及配置版本复用，闲置回收；worker、reviewer 和无会话辅助运行在结束后关闭。

任务目标与某次 PA 回复分开。worker 执行成功先进入待验收，独立 reviewer 通过后目标才完成；父目标等待当前 attempt 派发的子目标，旧 attempt 不覆盖新的聚合状态。依赖只接受无环图，前置目标完成前不占执行槽。同一会话仍保持输入顺序。

pi 的并行工具批次不替代应用资源协调。独立应用查询最多并发 4 个；共享项目、记忆及计划任务的修改通过资源键和版本串行化。

工具声明输入与结果 schema、操作性质、超时、输出预算、资源键、重试规则和取消支持。服务端再次检查身份、当前授权、参数、剩余预算与取消。工具发现按职责裁剪；只读任务的计划和模型工具仅暴露查询参数，摘要无工具。

同一调用 ID 重投核对深层参数指纹，已确认结果直接返回。未知写入不会自动重放，生成待核对记录；同一授权存在未知写入时，后续修改先等待核对。尚未取得资源锁的取消不标为已经执行。恢复会创建新 attempt、继承仍有效的原授权，并保留原输入；授权已变化时不恢复旧权限。

HTTP 查询的安全重试由传输层负责，写入重投由持久回执负责。总时限覆盖退避和读取。反复同样失败由 pi 运行监控结束；相同稳定查询结果连续不变会阻止继续同一动作。后台状态快照不使用该规则，以避免误杀正常轮询。

停止先清除 pi 输入队列，再 abort，清理完成后释放实际执行槽位。未应用输入保留清除或未知状态，用户可恢复为下一轮。普通停止保留独立后台任务，勾选级联后才停止本轮派发的任务。撤销任务授权则影响所有共享该授权的活跃执行器。

问题、回答和恢复位置持久化。活跃运行可直接收到回答；停止或重启后的回答走新 attempt，重新检查授权和未知操作。重启不盲目重派 CA 或未确认写入。

完整日志、网页和长结果保存为产物，模型只收到有限预览和 artifactId，可按字节继续读取。SSE 持久序号用于去重与补取，服务实例标识处理重启与旧游标，最终消息覆盖临时预览。

运行总截止时间、单工具超时、模型轮数、工具次数和输出量分别管理。代理先保守预留 token / 费用，再按实际 usage 校正。价格由配置提供，费用是估计值，不是供应商账单；缺失 usage 时保留未知预留，不宣称零费用。

## 授权与执行后端

| 后端或组件 | 实际边界 |
|---|---|
| Docker pi / 扩展 | 固定应用镜像；非 root；只读根；cap-drop ALL；无 Docker socket；仅当前项目和本轮私有状态；内部网络只通受限代理 |
| Docker 文件工具 | 在本轮容器挂载命名空间中执行真实文件系统调用；主服务先授权，再执行；避免仅靠宿主路径字符串检查 |
| Docker shell | 独立有界容器；凭据屏蔽；默认无网络；research 项目只读；reviewer 复制只读源到临时副本执行测试 |
| 文档解析 | 独立无网络容器；输入只读、临时输出；ZIP 展开、内存、进程、输出与时间均有限制 |
| 已移除的外部接入 | 不启动 herdr/Kimi、私人 MCP 或消息桥接；无 Windows 专用执行器。历史来源元数据仅保留用于读取和审计 |

`network=none` 禁止命令网络，网页读取仍走主服务的公网校验；`restricted` 再限制网页域名并在每次重定向检查；`bridge` 显式允许独立命令容器联网。完整 pi 容器始终不直连宿主或互联网，模型和业务 API 通过受限代理访问。网络策略随授权快照保存，后端固定 Docker；当前任务按其授权快照执行，授权收窄或撤销会中止受影响的活跃操作。

运行凭据只存摘要，默认 15 分钟，活跃运行续期。停止、结束、到期或撤销后不能继续调用；恢复重新签发。有效权限取任务、角色、父任务和资源范围交集。工作副本只能由控制器绑定到原授权项目，不接受模型声明的角色、来源或 manual 标记作为授权。

模型与搜索密钥由主服务持有。Windows 使用 CurrentUser DPAPI；可移植存储使用独立文件密钥和 AES-GCM。`npm run credentials:migrate` 可将旧配置改为凭据引用，启动器支持引用。pi 仅使用运行 token 请求模型代理，不得到供应商密钥。

后端能力不足、启动失败或清理未确认会返回具体状态，不回退到宿主。重启后按持久资源与所有权标签清理旧容器；无法核验的资源保留待核对。源码与扩展在受管镜像中冻结为只读视图，项目改动不能即时替换正在执行的控制代码。

## 验证与运维

`npm run test:all` 包含原有回归、新增 completion、真实 Docker 命令、完整 pi 隔离、文档解析以及临时应用的 PA → worker → reviewer → outbox 链路。所有联网模型均为本机合成服务，不使用真实账号，也不发送实际渠道消息。

性能基线在 `docs/benchmarks/runtime-local.json`。本机合成响应下，JSON 每轮 416–623 ms，RPC 首轮约 468 ms、复用约 8–9 ms，常驻约 102 MiB，闲置回收通过。这些数值不代表真实模型延迟、费用或 Docker 冷镜像构建耗时。

保留策略：业务回执、授权、事件、原生会话与产物默认长期保留，避免清理后旧写入再次执行；上传有效期 24 小时。缓存和 embedding 可重建。停止服务后整体备份数据库及 WAL、原生会话、产物、工作副本和加密凭据；DPAPI 备份依赖原 Windows 用户，不等于跨账号可解密备份。

2026-11-11 用户补充并明确授权 DeepSeek 官方 API，指定 deepseek-flash。官方认证和真实 Docker pi → 模型代理 → 本地记忆工具闭环已通过，具体用量见 acceptance。用户随后明确选择仅保留 pi + DeepSeek，并统一 Docker，因此旧渠道、herdr/Kimi、私人 MCP 接入与 Windows 专用 VM 适配已移除。真实中文 ONNX 已下载并完成离线质量评估。

参考： [pi 1.5.2 扩展与 RPC](https://github.com/earendil-works/pi/tree/v1.5.2/packages/coding-agent/docs)、[Windows Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli)、[Anthropic 缓存 usage](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、[OpenAI 缓存 usage](https://developers.openai.com/api/docs/guides/prompt-caching)。
