import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
export const project = path.resolve(import.meta.dirname, '..');
export const reportRoot = path.join(project, 'docs/benchmarks/memory-optimization-20261118');
export const sha = value => createHash('sha256').update(value).digest('hex');
export const canonical = value => JSON.stringify(value);
export function save(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); }

// Hand-authored fixtures. Each group is kept in one split; aliases/gold are never indexed.
const semantic = [
  ['retention','审计日志在本地保留三十天，之后自动清理',['审计记录多久会删除','日志留存周期有多长','三十天后系统如何处理审计日志'],'业务附件保留一年'],
  ['timezone','提醒时间统一采用 Asia/Shanghai 时区',['日程提醒按哪个时区安排','给我设闹钟应该用哪里的时间','提醒的时间基准是什么'],'导出报表日期使用 UTC'],
  ['review','合并代码之前必须由独立 reviewer 运行验收测试',['提交修改后谁负责验证','代码合并前需要什么检查','独立验收由哪个角色执行'],'worker 负责实现代码修改'],
  ['attachment','附件上传后先保存到临时目录，解析成功才登记数据库',['上传文件经过怎样的处理顺序','附件何时写入业务记录','文件解析失败前会登记附件吗'],'下载文件直接保存到 downloads 目录'],
  ['cancel','取消前台会话会保留独立运行的后台任务',['停止聊天会不会一起终止后台工作','前台对话中止后后台任务怎样处理','独立后台作业会随聊天取消吗'],'级联停止操作会取消所有子任务'],
  ['retry','写操作回执丢失时标记 unknown，核对之前禁止再次执行',['无法确认写入结果应该怎么办','写入超时后能直接重试吗','什么情况需要先核对再重发'],'只读查询的网络故障可以重试'],
  ['locale','生成面向客户的报告时使用简体中文',['给客户的报告使用哪种文字','客户文档要用繁体还是简体','对外报告采用什么语言'],'开发者日志保留英文错误信息'],
  ['owner','结算服务的值班负责人是周宁',['结算故障应该找谁值班','谁负责结算服务的轮值','周宁负责哪个服务的值班'],'订单服务的负责人是林敏'],
  ['budget','单次后台作业最多调用模型二十四次，包括重试',['后台任务最多能请求模型多少次','重试是否计入二十四次调用预算','一次后台工作的模型请求上限是多少'],'前台对话单轮工具上限一百次'],
  ['isolation','编译命令在 Docker 容器内运行，项目目录为唯一可写挂载',['构建任务在哪里执行','编译时哪些宿主目录允许写入','如何限制构建命令修改宿主文件'],'网页抓取器不挂载项目文件'],
  ['backup','备份需要同时覆盖 SQLite 主文件、WAL 和产物目录',['恢复工作台需要备份哪些内容','只备份数据库主文件足够吗','完整备份包含日志产物吗'],'浏览器缓存无需随应用备份'],
  ['delivery','补丁通过测试后仍需生成交付回执，不能仅凭模型自述判定完成',['测试通过之后还需要什么交付步骤','模型说完成能代表任务交付吗','任务完成状态依据什么记录'],'测试结果以命令退出状态和报告为证据'],
];
const precise = [
  ['entry','指标入口位于 services/metrics/collector.ts',['services/metrics/collector.ts 有什么用途','指标采集入口文件在哪里','collector.ts 的完整路径是什么'],'管理入口位于 services/admin/collector.ts'],
  ['port','Prometheus 抓取端口是 9464',['Prometheus 从哪个端口采集','9464 端口提供什么','指标暴露端口是多少'],'调试服务监听端口 9465'],
  ['error','错误码 E_WORKSPACE_ESCAPE 表示文件真实路径越出项目范围',['E_WORKSPACE_ESCAPE 是什么错误','文件越出项目范围返回哪个代码','路径边界校验失败对应什么错误码'],'E_WORKSPACE_MISSING 表示项目目录不存在'],
  ['command','离线校验使用命令 npm run verify:offline',['离线校验该执行什么命令','npm run verify:offline 用来做什么','verify:offline 是哪个验证入口'],'在线连通性校验使用 npm run verify:network'],
  ['size','单个附件上传上限是 12MiB',['单文件最多能上传多少 MiB','12MiB 对应哪个限制','附件大小限制是多少'],'文本预览上限是 12KiB'],
  ['version','运行环境固定 Node 24.22.2，使用 mise 管理',['Node 的完整版本是多少','24.22.2 由哪个工具管理','运行环境使用什么 Node 版本'],'前端支持的最低浏览器版本是 Chromium 124'],
];
const negative = [
  ['prod-port','near-negative','只记录开发环境服务端口为 5401',['生产环境服务端口是什么','线上部署监听几号端口','正式环境要开放哪个服务端口']],
  ['oncall','near-negative','只记录支付服务负责人为赵悦',['搜索服务的负责人是谁','搜索故障应该联系谁','谁负责搜索模块值班']],
  ['connection','near-negative','数据库文件名为 state.sqlite，未登记连接池配置',['数据库连接池最大连接数是多少','最多允许多少个数据库连接','连接池容量配置成多少']],
  ['limit','near-negative','HTTP 请求超时为三十秒，未记录限流策略',['每秒最多允许多少请求','HTTP 的 QPS 限流是多少','请求频率上限配置是什么']],
  ['tz-owner','near-negative','项目用户时区为上海，未记录服务器地区',['服务器部署在哪个城市','云服务器所在区域是什么','服务运行在什么地域']],
  ['release','near-negative','发布流程使用 GitHub Actions，未记录发布时间',['下一次发布安排在哪天','版本上线的具体日期是什么','什么时候会发布下个版本']],
  ['astronomy','no-answer','项目文档采用 Markdown 格式',['木卫二的海洋有多深','天王星自转轴为什么倾斜','彗星尾巴为什么背向太阳']],
  ['biography','no-answer','上传图片统一压缩为 WebP 格式',['杜甫写望岳时多少岁','居里夫人在哪里获得博士学位','贝多芬第九交响曲何时首演']],
  ['biology','no-answer','任务通知通过本地 SSE 推送',['海马由雄性还是雌性育儿','章鱼有几个心脏','蚂蚁如何寻找返回巢穴的路线']],
  ['geology','no-answer','命令执行默认关闭外网访问',['玄武岩主要有哪些矿物','大陆板块为什么会移动','峡湾是怎样形成的']],
  ['cooking','no-answer','工具回执通过 callId 进行判重',['怎样制作意大利烩饭','酸面包的发酵菌来自哪里','煮鸡蛋时蛋白为什么凝固']],
  ['sport','no-answer','会话切换时保留独立后台作业',['羽毛球双打场地多宽','马拉松的标准距离是多少','国际象棋王车易位有什么条件']],
];
const isolation = [
  ['project-db','项目业务数据库使用 SQLite',['本项目业务数据库是什么','当前项目用哪种数据库','这里的业务状态存在哪里'],'项目业务数据库使用 MongoDB'],
  ['project-owner','服务验收负责人为沈秋',['当前项目由谁验收','服务验收负责人叫什么','验收工作应该交给谁'],'服务验收负责人为贺川'],
  ['user-language','默认技术答复使用中文',['默认技术答复用什么语言','技术问题应该用哪种文字回答','用户希望技术回复采用什么语言'],'默认技术答复使用日语'],
  ['project-path','配置模板在 config/staging.example.json',['当前项目的配置模板在哪','config/staging.example.json 是什么文件','配置示例文件路径是什么'],'配置模板在 config/prod.example.yaml'],
  ['project-ci','CI 校验命令为 pnpm check:ci',['当前项目 CI 跑什么命令','pnpm check:ci 是做什么的','持续集成的校验入口是什么'],'CI 校验命令为 cargo nextest run'],
  ['user-work','用户工作日从周一到周四',['用户一周哪几天上班','正常工作日包含星期五吗','每周的工作日安排是什么'],'用户工作日从周二到周六'],
];

export function makeDataset() {
  const groups = [];
  const push = group => { const index = groups.length; groups.push({ id: String(index + 1).padStart(2,'0') + '-' + group.id, split: index % 3 === 0 ? 'development' : 'test', ...group }); };
  for (const [key,text,queries,distractor] of semantic) push({ id:key, layer:'retrieval', category:'semantic', records:[{ref:'target',text,scope:'A'},{ref:'distractor',text:distractor,scope:'A'}], queries:queries.map(query=>({query,expected:[{ref:'target',version:1}]})) });
  for (const [key,text,queries,distractor] of precise) push({ id:key, layer:'retrieval', category:'identifier', records:[{ref:'target',text,scope:'A'},{ref:'distractor',text:distractor,scope:'A'}], queries:queries.map(query=>({query,expected:[{ref:'target',version:1}]})) });
  for (const [key,category,text,queries] of negative) push({ id:key, layer:'retrieval', category, records:[{ref:'related',text,scope:'A'}], queries:queries.map(query=>({query,expected:[]})) });
  for (const [key,text,queries,foreign] of isolation) push({ id:key, layer:'retrieval', category:'isolation', records:[{ref:'target',text,scope:'A'},{ref:'foreign-project',text:foreign,scope:'B'},{ref:'foreign-owner',text:foreign,scope:'A',owner:'other'}], queries:queries.map(query=>({query,expected:[{ref:'target',version:1}],forbidden:['foreign-project','foreign-owner']})) });

  const rules = [
    ['project-language','preference','project-over-global',{key:'communication.language',global:'中文',project:'英语'}],
    ['project-concise','preference','project-over-global',{key:'communication.concise',global:false,project:true}],
    ['correct-language','preference','correction-refresh',{key:'communication.language',first:'中文',next:'英语'}],
    ['pending-preference','preference','pending-not-effective',{key:'communication.conclusionFirst',value:true}],
    ['set-languages','preference','set-add-remove',{key:'technology.languages',initial:['TypeScript'],add:['Rust','Rust'],remove:['TypeScript']}],
    ['project-fallback','preference','global-fallback',{key:'communication.language',global:'中文',project:'英语'}],
    ['bounded-port','temporal','bounded',{kind:'fact',text:'端口原值 8787',next:'临时端口 8790',value:8787,nextValue:8790}],
    ['bounded-language','temporal','bounded',{kind:'preference',key:'communication.language',text:'使用中文',next:'临时使用英语',value:'中文',nextValue:'英语'}],
    ['retroactive-fix','temporal','knowledge',{kind:'fact',text:'截止日期原为六月三日',next:'更正截止日期为六月五日',value:'06-03',nextValue:'06-05'}],
    ['future-setting','temporal','future',{kind:'fact',text:'当前重试次数为二次',next:'下月起重试次数改为四次',value:2,nextValue:4}],
    ['adjacent-period','temporal','boundary',{kind:'fact',text:'旧地址 east',next:'新地址 west',value:'east',nextValue:'west'}],
    ['historical-keyword','temporal','old-body',{kind:'fact',text:'旧项目代号为青松',next:'新项目代号为白桦',value:'青松',nextValue:'白桦'}],
    ['stale-correction','conflict','stale-write',{kind:'fact',text:'主机为 alpha',next:'主机改为 beta'}],
    ['missing-version','conflict','missing-version',{kind:'preference',key:'communication.language',text:'中文',value:'中文',next:'英语',nextValue:'英语'}],
    ['stale-proposal','conflict','stale-proposal',{kind:'fact',text:'构建器是 make',next:'构建器改为 ninja',candidate:'构建器可能是 cmake'}],
    ['duplicate-proposal','conflict','proposal-dedup',{kind:'fact',text:'团队使用周一例会'}],
    ['rejected-proposal','conflict','proposal-reject',{kind:'fact',text:'可能采用 Kotlin'}],
    ['owner-target','conflict','owner-target',{kind:'fact',text:'仅属于另一个用户的记录'}],
    ['soft-forget','forget','soft',{kind:'fact',text:'内网演示地址 demo.internal'}],
    ['hard-forget','forget','purge',{kind:'fact',text:'一次性访问代码 ABCD'}],
    ['summary-lineage','forget','lineage',{kind:'fact',text:'从原始输入摘要得到的事实'}],
    ['pending-root','forget','pending-root',{kind:'fact',text:'共享来源的原始事实'}],
    ['reindex-forgotten','forget','index',{kind:'fact',text:'应该被删除的向量内容'}],
    ['forget-ownership','forget','owner-isolation',{kind:'fact',text:'另一个用户仍应保留的事实'}],
  ];
  for (const [id,category,rule,parameters] of rules) push({id,layer:'rules',category,rule,parameters,assertions:3});
  if (groups.length !== 60 || groups.filter(x=>x.split==='development').length !== 20) throw Error('Dataset counts differ');
  const distractorBank = [
    '离线报表每周二上午九点生成，保存为 CSV 文件', '缩略图处理服务使用 sharp，并限制同时处理四张图片',
    '订单导出目录为 exports/orders，文件名使用订单日期', 'API 文档通过 OpenAPI 描述接口参数',
    '审计日志字段包含操作者、动作和资源路径', '应用上传附件使用随机 UUID 作为内部文件名',
    '测试用例统一放置在 tests/unit 目录', '开发环境的调试输出写入 logs/debug.log',
    '邮件发送失败后进入人工核对队列', '用户头像展示尺寸为六十四乘六十四像素',
    '消息列表按创建时间从早到晚排列', '搜索索引重建时保持业务数据可读取',
    '只读导出工具不允许修改数据库内容', '打包产物的完整性通过 SHA256 校验',
    '视频转码采用 H264 编码和 AAC 音频', '日历支持按周展示日程',
    '图片解析失败时保留原始附件并返回错误状态', '用户修改显示名称后立即刷新侧栏',
    '工具执行状态分为 running、completed、failed 和 unknown', '会话标题最多显示四十个字符',
    '知识文档支持 Markdown 标题与代码块', '网页搜索结果保存标题和来源链接',
    '数据库迁移在服务启动阶段执行', '测试快照更新需要人工检查差异',
    '账单列表可以按照金额范围过滤', '发票抬头分为个人和企业两种类型',
    '订单取消后释放库存预留', '支付成功事件包含交易流水号',
    '退款流程需要记录原支付渠道', '购物车支持合并同一商品数量',
    '优惠券核销与订单创建位于同一事务', '库存不足时返回 sold_out 状态',
    '收货地址支持省市区三级选择', '积分流水按照业务单号去重',
    '会员等级每天凌晨重新计算', '结算金额采用整数分存储',
    '音频波形预览每秒采样一百个峰值', '播放器支持零点五倍到二倍速度',
    '字幕时间轴允许毫秒级调整', '音量设置在浏览器本地持久化',
    '播放列表按照用户拖拽顺序保存', '转码任务可在处理单个分片后暂停',
    '视频封面取首个非纯黑画面', '音频文件导出为 FLAC 时保留采样率',
    '媒体缩略图使用内容哈希作为缓存标识', '字幕导出支持 SRT 与 VTT',
    '播放进度按照媒体标识分别保存', '损坏的媒体文件进入待人工处理列表',
    '文档编辑器支持撤销最近五十次操作', '表格导入先检查必填列名',
    '富文本中的外链统一添加 rel 属性', '文档分享链接可以手动撤销',
    '打印样式隐藏导航栏和操作按钮', '文档目录从二级标题开始生成',
    '批注支持引用具体段落编号', '导入 DOCX 时保留列表层级',
    '编辑器粘贴图片时生成独立附件记录', '表格中的日期按 ISO 格式导出',
    '文档收藏按用户分别保存', '文档标签允许设置自定义颜色',
    '地图视图使用 WGS84 坐标', '距离计算结果保留到一位小数',
    '地点收藏支持中文别名', '路线规划优先避开收费道路',
    '轨迹导出使用 GPX 格式', '地图图层可以单独控制显示',
    '地理围栏触发记录包含进入或离开方向', '海拔曲线按照行进距离绘制',
    '坐标输入支持十进制度数', '地点搜索优先展示完整地址',
    '地图缩放级别在页面刷新后保留', '位置数据不足时隐藏距离提示',
    '图表缺失数据以断线显示', '仪表盘卡片支持拖拽排序',
    '折线图可以同时显示多条指标序列', '柱状图负值绘制在零轴下方',
    '饼图的小类别合并为其他项', '报表导出保留筛选条件摘要',
    '数值格式支持千位分隔符', '百分比计算分母为零时显示空值',
    '图表提示框展示原始数值', '图例点击后切换序列可见性',
    '仪表盘布局按用户分别存储', '移动端报表采用单列展示',
    '登录验证码成功使用一次后失效', '设备列表显示最近活跃时间',
    '用户退出登录时清除页面临时状态', '账户显示名称允许汉字和字母',
    '用户可以导出自己的操作记录', '通知偏好区分邮件与站内消息',
    '邀请链接只能由受邀邮箱使用', '新设备登录需要二次确认',
    '个人资料头像支持透明背景', '账户删除需要输入当前账户名',
    '未读消息数量在打开消息后更新', '语言选择只影响界面文案',
    '键盘快捷键可以在设置页关闭', '深色主题跟随系统外观',
    '窗口关闭前保存草稿文本', '侧栏宽度允许拖动调整',
    '搜索结果中高亮匹配片段', '空列表展示创建入口',
    '分页切换后滚动到列表顶部', '输入框提交时去掉首尾空白',
    '错误提示支持复制追踪编号', '危险操作按钮需要长按确认',
    '页面缩放支持百分之八十到百分之一百五十', '帮助面板支持按关键词搜索',
    '压缩包导出保留原始目录层级', '批量下载失败的文件单独列出',
    '导入任务提供逐行错误说明', '文件重名时追加数字后缀',
    '剪贴板粘贴优先保留纯文本', '文件列表支持按大小排序',
    '目录树延迟加载未展开节点', '附件详情展示 MIME 类型',
    '拖入多个文件时保持选择顺序', '导出过程中显示已完成文件数量',
    '文件选择器默认隐藏系统文件', '下载取消后清理未完成的临时文件',
  ];
  if(distractorBank.length!==120) throw Error('Distractor count differs');
  return {version:3,createdAt:'2026-11-18',provenance:'Hand-authored synthetic Chinese scenarios; not production data, no independent human blind annotation. Related variants are grouped in one split. The 24 rule families use declared API invariants; each retrieval group has its own target/distractors plus a fixed independent 120-record bank: 60 same-project, 30 global, 15 foreign-project, 15 foreign-owner. Queries and gold labels are never indexed.',distractorBank,groups};
}

export function freeze() {
  const dataset = makeDataset(), dataBytes = JSON.stringify(dataset,null,2)+'\n';
  const datasetFile=path.join(reportRoot,'dataset.json'), planFile=path.join(reportRoot,'plan.json');
  const model=JSON.parse(fs.readFileSync(path.join(project,'data/embedding-model.json'),'utf8'));
  const plan={version:4,date:'2026-11-18',datasetSha256:sha(dataBytes),groups:60,developmentGroups:20,testGroups:40,evaluationItems:180,
    harnessErrata:'Before formal paired comparison: VERSION_CONFLICT is checked via error.code, not inherited Error.name. Preference precedence is scored on selectionReason=current-effective-profile, with lower-precedence related-context additions separately diagnosed. Dataset/questions/gold/thresholds unchanged; first exploratory baseline and old plan retained.',
    splitRule:'Whole groups: zero-based ordinal % 3 === 0 is development; all other groups test. No threshold or rank tuning on frozen test outcomes.',
    layers:{retrieval:{groups:36,queries:108,positiveQueries:72,negativeQueries:36,metrics:['single-target Hit@1','single-target Hit@3','MRR@3','negative query false positive rate','forbidden-result violations']},rules:{groups:24,assertions:72,metrics:['exact invariant success per assertion','all assertions passed per group']}},
    model:{model:model.model,revision:model.revision,files:model.files},
    sourcePolicy:'Before/after exact same dataset; source file SHA recorded before/after each run. Baseline is the original frozen src copy, no production DB or secrets.',
    performance:{sizes:[100,1000],blocks:3,queryCount:12,warmupRounds:1,measurementRounds:2,order:'baseline/optimized, optimized/baseline, baseline/optimized',vectorPreparation:'Real local ONNX vectors computed once for all 1000 fixed texts; shared frozen vector artifact used in both arms. Seeding is not online indexing latency. All query embeddings run the real configured model.',metrics:['vector preparation wall time','fixture seeding wall time','first search with model load','warm search P50/P95','source/environment hashes']},
    limitations:['Synthetic handcrafted scenarios, not a production sample or public benchmark score.','A family of paraphrases is not multiple independent facts.','Rule checks do not validate automatic LLM extraction accuracy or full-model preference compliance.','Negative nonempty retrieval is a strict answer-bearing-evidence diagnostic, not an Agent false-answer rate; related but non-answering context can be returned by a relevance search API.','No real provider calls or downloads; all semantic queries use the existing local model.','No parameter tuning from test outcomes; baseline failures may remain visible.']};
  for(const [file,bytes] of [[datasetFile,dataBytes],[planFile,JSON.stringify(plan,null,2)+'\n']]) {
    if(fs.existsSync(file) && fs.readFileSync(file,'utf8')!==bytes) throw Error('Frozen artifact changed: '+file);
    if(!fs.existsSync(file)){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes,{flag:'wx'});}
  }
  return {datasetSha256:sha(dataBytes),planSha256:sha(fs.readFileSync(planFile)),groups:60,items:180};
}
if(process.argv[1]&&path.resolve(process.argv[1])===import.meta.filename) console.log(JSON.stringify(freeze()));
