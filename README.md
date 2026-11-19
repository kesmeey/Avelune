# Avelune

基于 Vue 3、SQLite、pi 和 DeepSeek 的本地个人助理。工作台提供对话、偏好与记忆、任务、运行详情、权限和设置六个页面。默认模型为 deepseek-flash；所有 agent、文件工具和 shell 统一在 Docker 隔离环境运行。

## 启动

需要 Windows、运行中的 Docker Desktop Linux 引擎。项目固定 Node 24.22.2、pi 1.5.2；npm 脚本使用项目安装的 Node。

~~~powershell
cd E:\personal-agent
npm ci
npm run build
npm run app
~~~

启动器核验进程身份和本地认证接口，复用已运行实例后再打开工作台。运行只绑定本机 127.0.0.1。密钥使用 Windows CurrentUser DPAPI；配置文件保存凭据引用，不把供应商密钥传给 pi。

~~~powershell
npm run app:restart
npm run app:stop
node app/launch.ts --no-window
~~~

首次启动会增量建立数据库、导入可验证的旧本地数据。原文件保留，冲突记录为报告。Docker 不可用时返回明确错误。

## Telegram 私聊

可启用一个专用 Telegram Bot，从已绑定的账号私聊发送任务。本机服务通过 Telegram Bot API 主动收发消息，沿用 `127.0.0.1` 工作台配置。使用时电脑和 Personal Agent 需保持运行并能访问 `api.telegram.org`。

1. 在 Telegram 私聊 [@BotFather](https://t.me/BotFather)，发送 `/newbot` 创建一个专用 Bot。在项目文件夹的本机终端运行 `npm run telegram:setup`，粘贴 BotFather 返回的 Token。输入隐藏，Token 存入当前 Windows 用户的加密凭据库。
2. 如需查询自己的 Telegram 数字用户 ID，先运行 `npm run app:stop`，再运行 `npm run telegram:setup -- --identify`。按终端提示向自己的 Bot 私聊发送一次性 `/bind` 验证码。终端会显示私聊发送者的数字 ID。已知 ID 时可以直接填写。旧 Bot 若积压大量待处理消息，建议使用新建的专用 Bot 完成绑定。
3. 在现有本机 `config.json` 中添加或更新 `telegramBridge`，保留其他配置项。将 `userId` 和 `projectPath` 换成自己的数字 ID 和固定项目目录，相对路径按项目安装目录解析。

~~~json
{
  "telegramBridge": {
    "enabled": true,
    "userId": "123456789",
    "projectPath": "D:\\projects\\my-project",
    "mode": "research",
    "credentialRef": "credential:telegram:bot"
  }
}
~~~

运行 `npm run app:restart` 加载设置。发 `/help` 查看用法，发送普通文本（例如「检查这个项目的测试配置」）即可排队。Bot 先返回任务编号，完成后发结果，也可以用 `/status <任务编号>` 查询。`research` 为默认模式，对项目文件只读。需要写入时，可在本机显式将 `mode` 改为 `coding`，任务仍遵循已绑定目录的授权与 Docker 隔离。设置 `enabled: false` 并重启可关闭桥接。

桥接默认使用专用会话。更换账号、项目或模式会建立新绑定。收到重复的 Telegram 更新时，已接收的任务只入队一次。发送结果失败时，待投递消息会保留。若进程恰好在 Telegram 收到消息后、本机保存确认前停止，该段回复可能在重启后再次送达。

如电脑依赖本地 HTTP／Mixed 代理访问 Telegram，可在 `telegramBridge` 中增加 `"proxyUrl": "http://127.0.0.1:7890"`，端口以代理软件的实际设置为准。该配置只作用于 Telegram 请求，识别脚本和主服务均使用它；无需设置全局环境变量。支持回环地址的 HTTP 代理，不接受代理账号密码。Clash 需保持运行。未配置时仍使用现有网络方式。

Telegram 可以使用多个本机显式授权的项目。在 `telegramBridge` 中以 `additionalProjectPaths` 数组添加额外目录，默认 `projectPath` 继续保留。例如 `"additionalProjectPaths": ["D:\\projects\\blog"]`。每轮任务只授权一个目录，各项目保留独立会话。私聊发送 `/projects` 查看编号，发送 `/project 2` 切换项目；也可以在任务开头写已授权的绝对目录，再另起一行说明任务。选择会保留到重启后，后续消息沿用所选项目。消息本身不能增加目录授权，新增目录需修改本机配置并重启。

执行任务前需运行 Docker Desktop，且启用 Linux 容器。`docker info --format '{{.OSType}}'` 应输出 `linux`。本机可运行 `npm run runtime:prepare` 提前构建执行镜像。

## 本地记忆

偏好采用属性类型、全局／项目作用域、来源和版本。纠正即时生效，推断进入候选；有效时间与系统得知时间可以分别查询。忘记的内容在重建、重启及后台提取时保持排除。

语义检索采用固定 revision 的 [BGE 中文 ONNX](https://huggingface.co/Xenova/bge-small-zh-v1.5)，按[原模型说明](https://huggingface.co/BAAI/bge-small-zh-v1.5)使用 CLS 池化和查询指令。准备阶段核对官方文件哈希，运行阶段离线读取本地模型。FTS5、中文短查询与语义排名融合；未准备模型时降级为关键词并记录原因。

~~~powershell
npm run models:prepare
npm run selftest:memory-quality
~~~

下载需要代理时，可仅在当前 PowerShell 会话设置 HTTPS_PROXY，然后执行 models:prepare；脚本通过 Node 的环境代理支持连接官方 Hugging Face，不修改系统代理。准备成功后重启应用，并在记忆页重建索引。运行数据中的 embedding-model.json 保存 revision、文件哈希和就绪时间。

12 个中文正例中，首位命中 11/12、前三位召回 12/12；4 个无关负例无误召回，跨项目泄漏为 0。此为固定合成样例的回归结果，完整数据与延迟在 [memory-quality.json](docs/benchmarks/memory-quality.json)。

## 任务与隔离

PA、pi worker 与 reviewer 共用运行、工具、记忆和授权接口，职责和资源范围由服务端确定。任务目标与 attempt 分离，支持父子关系、无环依赖、取消、持久输入、提问和恢复。worker 成功后等待独立验收，再更新父目标与交付状态。

工具采用输入／结果 schema、资源锁、预算、调用幂等和持久回执。长输出保存为产物，可分段读取；未知写入先核对。Docker 使用非 root、只读根、有限挂载和资源额度，模型密钥保留在主服务；网络经受限通道访问。

当前执行范围为 pi + DeepSeek + Docker。请求入口包括本地工作台和按需启用的 Telegram 私聊桥接。herdr/Kimi、QQ 投递、私人 MCP 自动接入和 Windows 专用 VM 适配已移除。旧来源信息可作为历史记录保留。

## 验证与数据

~~~powershell
npm run typecheck
npm run build
npm run test:all
npm audit
~~~

test:all 包含保留功能回归、真实离线 ONNX 质量评估、真实 Docker 命令、文档解析和 PA → worker → reviewer → outbox 验收。普通测试只用本机合成模型，不发送付费请求。DeepSeek 官方认证和真实工具闭环的既有结果见验收记录。

SQLite 保存业务状态；原生 pi 会话、附件、完整日志和工作副本保留为文件。config.json、data、memory 和凭据均不进入版本库。整体备份应覆盖数据库及 WAL、原生会话、产物和加密凭据；DPAPI 依赖原 Windows 用户。

[TODO](TODO.md) · [架构与数据职责](docs/architecture.md) · [验收、范围变更与回退](docs/acceptance.md)
