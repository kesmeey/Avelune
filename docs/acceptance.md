# 最终验收与回退

2026-11-11（Asia/Shanghai）。最终范围按用户两次明确选择收敛为 **pi + DeepSeek + Docker Desktop**。herdr/Kimi、Telegram、QQ 投递、私人 MCP 自动接入和 Windows 专用 VM 适配已移除；这些是需求范围变更，不代表未安装的系统或未提供的账号曾验收通过。TODO 未勾选项为 0。

## 剩余六项的处理

| 原待办 | 最终结果 | 证据 |
|---|---|---|
| 多 agent 统一记忆接口 | PA、pi worker、reviewer 通过运行身份访问本地服务；旧外部执行器移除 | completion-memory／runtime、真实 pi Docker、完整 workflow |
| 真实语义检索及质量调优 | 官方固定 revision 权重已校验并离线运行，中文 BGE 替代原 MiniLM | memory-quality、completion-memory 的真实 ONNX 用例 |
| 实际执行器和部署能力 | pi 1.5.2、Node 24.22.2、Docker、启动器与 DeepSeek Flash 已验证；只注册 pi | app 回归、workflow runtime inventory、既有 DeepSeek 真实记录 |
| Windows 专用 VM | 用户选择移除，统一 Docker；无主机功能安装或重启需求 | windows-sandbox.ts 已删除，runtime 不再暴露该适配，host 设置被拒绝 |
| 全部执行路径受约束 | 当前模型、扩展、文件与命令使用 Docker，旧 CA／渠道／MCP 入口移除 | sandbox、isolation；旧 executor／来源和 host PATCH 被拒绝 |
| 扩展、解析与辅助进程边界 | 受信扩展与文档解析实际隔离；不再加载私人 MCP | isolation、document、runtime-mounts 与固定只读镜像 |

## 检查

~~~powershell
npm run typecheck
npm run build
npm run test:all
npm audit
~~~

保留功能包含 11 组原有回归；委派状态机 43 个场景继续覆盖并发、幂等、取消、重启、验收与交付。移除的测试仅针对已取消的 herdr/Kimi、Telegram、旧远程 Notion 等客户端。历史数据、来源与本地缓存导入继续保留相应校验。

completion 为 33 项，真实 ONNX 用例无需跳过；memory-quality 使用真实本地模型；Docker shell 3 项、完整 pi 隔离／文档解析／PA → worker → 独立 reviewer → outbox 3 项均实际执行。原工具测试保留 1 项仅适用非 Windows 的进程树用例按声明跳过，Windows 启停和 Docker 清理另有实测。

完整 workflow 同时确认：旧 Telegram 来源请求失败、旧 Kimi 执行器请求失败、host 设置 PATCH 失败；runtime 只列 pi 执行器与 Docker 能力，未注册 Windows 专用后端。普通回归全部使用本机合成模型，不追加付费 API 调用。

## 中文模型与质量

模型为 Xenova/bge-small-zh-v1.5，revision 75c43b069aac4d136ba6bc1122f995fedcfd2781，512 维。公开文件从 Hugging Face 官方下载，模型 LFS SHA-256／小文件 Git blob 哈希一致后，再进行离线加载验证并原子写就绪清单。worker 不继承代理、账号或密钥；正常运行禁止远程下载。

同一集合比较：原多语言 MiniLM 首位 75%；中文 BGE 首位 11/12（91.7%），前三位召回 12/12，跨项目泄漏 0；4 个无关负例的误召回为 0。上下文上限和 research 任务约束均保持。延迟和每条样例详见 [质量报告](benchmarks/memory-quality.json)。其中仍有 1 个首位失配，不能据此声称任意查询准确。

权重和 tokenizer 是可重建派生资源，不含私人数据。首次准备需要公开网络；运行阶段离线。变更模型后重启并在记忆页重建索引。向量版本、状态、作用域、时间过滤与遗忘防复活机制继续有效。

## DeepSeek 官方真实联调

此前用户明确授权最多 3 次合成请求，并指定 deepseek-flash。GET /models 返回 200；真实 Docker pi → 模型代理 → remember → 最终答复闭环通过，共使用 2 次模型请求，每次上限 512 输出 token，未发送第三次请求。

官方 usage 合计输入 5,562、输出 86、总计 5,648 token，第二次包含 2,688 个缓存命中 token。按当时配置峰值费率估算约 0.000982 USD，估算不是账单。密钥在 Windows CurrentUser DPAPI 中，pi 仅得到运行 token；只发送合成提示及工具定义，测试数据库与容器已清理。

报告 D:\gal\personal-agent-deepseek-live-report.json，日志 D:\gal\personal-agent-deepseek-live.log。DeepSeek 配置与凭据由本轮同步保留，不复制到验证副本或日志。

## 应用与回退

本轮在独立实现副本修改；应用时逐项核对 E:\personal-agent 的 SHA-256 基线，先备份受影响文件再同步或删除。旧集成源码也在备份中保留。生成的前端资源由构建替换，权重缓存单独校验复制。私人 config、凭据、聊天、附件和实际工作项目不复制或删除。

备份目录 D:\gal\personal-agent-before-final-todo-20261111，文件清单为该目录 applied-manifest.json。最终原目录验证日志 D:\gal\personal-agent-final-todo-source-verification.log。回退前停止对应服务，恢复清单中的原文件，并对本轮新增文件按清单移除，再用相应锁文件安装与构建；运行数据始终单独备份。

## 最终原目录检查结果

E:\personal-agent 已完成 npm ci、typecheck、build、test:all、selftest:report-summary、npm audit 和 git diff --check，全部通过，审计 0 漏洞。completion 33/33，真实 ONNX 不再跳过；6 项真实 Docker 验收通过。仅保留 1 项声明不适用于 Windows 的进程树测试跳过。

39 个文件写入、23 个旧源码删除均有原文件备份；111 个未参与修改的原文件保持基线值，Vite 生成资源另行记录。DeepSeek Flash 配置和加密凭据保留。用户数据库及真实会话未启动，未追加付费模型请求。界面已完成真实离线索引重建与中文检索检查，截图为 D:\gal\personal-agent-final-todo-preview.png（合成样例）。

## 2026-11-25 偏好冲突优化

新增 15 项偏好冲突回归，覆盖纯文本中文→日语、属性和语言别名、误分类、全局与项目隔离、新会话继承、未读取版本、并发修改、旧无键记录、多个历史记录原子合并、候选过期、推断与明确偏好隔离、临时和条件表达、来源遗忘，以及无法解析的新正文不能沿用旧结构化值。

验证通过：typecheck、build、selftest:memory（65/65）、selftest:completion（33/33）、selftest:runtime（11/11）、selftest:server-security（11/11）、真实离线 memory-quality 与应用/Pi 联调。应用联调使用回环合成模型服务，包含真实 remember 工具调用、新会话读取更新值和候选确认，共 16 次本地请求，付费模型请求为 0。测试计数包含不同脚本组的重叠用例，不相加作为独立覆盖数。本轮未重新执行与该修改无关的 Docker 隔离验收。

Vue 页面在独立临时数据库中实际验证了只读预览、确认更新、v1/v2 历史、复杂偏好进入候选、明确独立新增后生效。验证截图 D:\gal\personal-agent-preference-conflicts-20261125.jpg 为合成数据。临时服务和数据库均已清理，真实用户配置、凭据与数据库未用于测试。日志位于 D:\gal\personal-agent-preferences-*-20261125.log。

识别范围是常见表达的有界规则；复杂、复合或无法确定属性的自然语言需要用户确认。已有的未知自定义字段仍可管理，不宣称完成任意文本的通用语义冲突判定。
