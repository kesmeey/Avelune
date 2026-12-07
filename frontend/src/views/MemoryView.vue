<script setup lang="ts">
import { onMounted, ref, computed, watch } from "vue";
import { api, post, date } from "../api";
import { report, state } from "../state";
const items = ref<any[]>([]),
  proposals = ref<any[]>([]);
const query = ref(""),
  kind = ref(""),
  status = ref("active");
const selected = ref<any>();
const detail = ref<any>();
const editing = ref(false);
const form = ref({ text: "", kind: "preference", key: "", projectPath: "" });
const saving = ref(false);
const preview = ref<any>();
const notice = ref("");
const proposalTargets = ref<Record<string, string>>({});
const project = ref(""),
  at = ref(""),
  knownAt = ref(""),
  valueJson = ref(""),
  schema = ref<Record<string, any>>({}),
  index = ref<any>({}),
  imports = ref<any[]>([]),
  jobs = ref<any[]>([]),
  digest = ref<any>(),
  watches = ref<any[]>([]),
  briefs = ref<any[]>([]),
  watchEntity = ref(""),
  watchCondition = ref("发布"),
  watchBusy = ref(false),
  briefNotice = ref("");
async function addWatchItem() {
  if (!watchEntity.value.trim()) return;
  try {
    await post("/api/watches", {
      entity: watchEntity.value,
      triggerCondition: watchCondition.value,
    });
    watchEntity.value = "";
    await load();
  } catch (error) {
    report(error);
  }
}
watch([form, valueJson], () => { preview.value = undefined; }, { deep: true });
watch(() => state.revision, load);
const kinds: Record<string, string> = {
  profile: "用户档案",
  preference: "偏好",
  project: "项目记忆",
  experience: "经历与经验",
  fact: "事实",
};
const origins: Record<string, string> = {
  explicit: "用户明确表达",
  correction: "用户纠正",
  inferred: "系统推断",
  tool: "工具观察",
  import: "历史导入",
};
const filtered = computed(() =>
  items.value.filter((item) => !kind.value || item.kind === kind.value),
);
async function load() {
  try {
    const params = new URLSearchParams({ status: status.value });
    if (project.value) params.set("project", project.value);
    if (query.value) params.set("q", query.value);
    if (at.value) params.set("at", new Date(at.value).toISOString());
    if (knownAt.value)
      params.set("knownAt", new Date(knownAt.value).toISOString());
    const [data, definitions, indexState, jobState, digestData, watchData, briefData] = await Promise.all([
      api("/api/memories?" + params),
      api("/api/memory-schema"),
      api("/api/memory-index"),
      api("/api/background-jobs"),
      api("/api/memory-digest").catch(() => undefined),
      api("/api/watches").catch(() => ({ watches: [] })),
      api("/api/briefs").catch(() => ({ briefs: [] })),
    ]);
    items.value = data.items;
    proposals.value = data.proposals;
    for (const proposal of data.proposals)
      if (!(proposal.id in proposalTargets.value)) proposalTargets.value[proposal.id] = proposal.item_id ?? "";
    imports.value = data.imports;
    schema.value = definitions;
    index.value = indexState;
    jobs.value = jobState.jobs;
    digest.value = digestData;
    watches.value = watchData.watches ?? [];
    briefs.value = briefData.briefs ?? [];
  } catch (error) {
    report(error);
  }
}
async function open(item: any) {
  try {
    selected.value = item;
    detail.value = await api("/api/memories/" + item.id);
    selected.value = detail.value.item;
    editing.value = false;
  } catch (error) {
    report(error);
  }
}
function create() {
  selected.value = undefined;
  detail.value = undefined;
  form.value = { text: "", kind: "preference", key: "", projectPath: "" };
  editing.value = true;
  valueJson.value = "";
  preview.value = undefined;
  notice.value = "";
}
function edit() {
  preview.value = undefined;
  notice.value = "";
  valueJson.value =
    selected.value.value === undefined
      ? ""
      : JSON.stringify(selected.value.value, null, 2);
  form.value = {
    text: selected.value.body,
    kind: selected.value.kind,
    key: selected.value.attribute,
    projectPath: selected.value.scope,
  };
  editing.value = true;
}
async function save() {
  saving.value = true;
  try {
    const input = {
      ...form.value,
      ...(valueJson.value.trim() ? { value: JSON.parse(valueJson.value) } : {}),
    };
    const fingerprint = JSON.stringify(input);
    if (!preview.value || preview.value.fingerprint !== fingerprint) {
      const checked = await post("/api/memory-preview", { ...input, ...(selected.value ? { id: selected.value.id } : {}) });
      preview.value = { ...checked, fingerprint };
      if (checked.action !== "create") return;
    }
    const checked = preview.value;
    const target = selected.value ?? checked.current;
    const data = target && checked.action === "update"
      ? await api("/api/memories/" + target.id, {
          method: "PATCH",
          body: JSON.stringify({
            ...checked.input,
            expectedVersion: target.version,
          }),
        })
      : await post("/api/memories", input);
    await load();
    preview.value = undefined;
    if (data.item) {
      notice.value = data.item.version > 1 ? "偏好已更新，旧内容保留在修订历史中。" : "记忆已保存。";
      await open(data.item);
    } else {
      editing.value = false;
      selected.value = undefined;
      notice.value = "已加入待确认候选，确认后才会生效。";
    }
  } catch (error) {
    report(error);
  } finally {
    saving.value = false;
  }
}
async function forget(purge: boolean) {
  if (
    purge &&
    !confirm(
      "彻底遗忘会清除该条目的内容、历史版本与证据。保留的聊天和备份需另外处理。继续？",
    )
  )
    return;
  try {
    await api(
      "/api/memories/" +
        selected.value.id +
        "?purge=" +
        purge +
        "&version=" +
        selected.value.version,
      { method: "DELETE" },
    );
    selected.value = undefined;
    detail.value = undefined;
    await load();
  } catch (error) {
    report(error);
  }
}
async function resolve(id: string, accept: boolean) {
  try {
    const proposal = proposals.value.find((item) => item.id === id);
    const body: any = { accept };
    if (accept && needsChoice(proposal)) {
      const targetId = proposalTargets.value[id];
      if (!targetId) throw new Error("请选择替换已有偏好或独立新增");
      body.targetId = targetId === "__new__" ? null : targetId;
      if (body.targetId) body.expectedVersion = proposal.alternatives.find((item: any) => item.id === body.targetId)?.version;
    } else if (accept && proposal.stale && proposal.current?.status === "active") {
      body.targetId = proposal.current.id;
      body.expectedVersion = proposal.current.version;
    }
    await post("/api/memory-proposals/" + id, body);
    notice.value = accept ? "已采用，后续对话将读取更新后的偏好。" : "已拒绝该候选。";
    await load();
  } catch (error) {
    report(error);
  }
}
function needsChoice(proposal: any) {
  return ["profile", "preference"].includes(proposal?.input.kind) && !proposal.input.key;
}
function displayValue(item: any) {
  return item?.value === undefined ? item?.body ?? "尚无记录" : JSON.stringify(item.value);
}
onMounted(load);
</script>

<template>
  <main class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">长期上下文</span>
        <h1>偏好与记忆</h1>
        <p>管理助手采用的偏好、项目事实和经历。</p>
      </div>
      <button class="primary" @click="create">＋ 添加记忆</button>
    </div>
    <p v-if="notice" class="muted" role="status">{{ notice }}</p>
    <div class="toolbar">
      <input
        v-model="query"
        @keydown.enter="load"
        aria-label="搜索记忆"
        placeholder="搜索内容、属性或项目…"
      /><select v-model="kind" aria-label="记忆类型">
        <option value="">所有类型</option>
        <option v-for="(label, key) in kinds" :key="key" :value="key">
          {{ label }}
        </option></select
      ><select v-model="status" aria-label="记忆状态" @change="load">
        <option value="active">有效记忆</option>
        <option value="inactive">已停用</option></select
      ><span class="count">{{ filtered.length }} 条</span>
    </div>
    <form class="toolbar" @submit.prevent="load">
      <input
        v-model="project"
        placeholder="项目完整路径（含全局偏好）"
        aria-label="项目筛选"
      /><label>事实有效时间<input v-model="at" type="datetime-local" /></label
      ><label
        >系统得知时间<input v-model="knownAt" type="datetime-local" /></label
      ><button>检索</button>
    </form>
    <div class="button-row">
      <span class="muted small">{{
        index.available
          ? "关键词与本地语义检索已启用"
          : "关键词检索可用 · 本地语义模型未就绪"
      }}</span
      ><button @click="post('/api/memory-index').then(load).catch(report)">
        重建索引
      </button>
      <details>
        <summary>索引状态</summary>
        <pre>{{ index }}</pre>
      </details>
    </div>
    <div class="split-layout">
      <section class="memory-grid">
        <button
          v-for="item in filtered"
          :key="item.id"
          :class="['memory-card', { selected: selected?.id === item.id }]"
          @click="open(item)"
        >
          <div class="card-top">
            <span class="tag">{{ kinds[item.kind] }}</span
            ><span class="muted small">v{{ item.version }}</span>
          </div>
          <p>{{ item.body }}</p>
          <div class="card-bottom">
            <span>{{
              item.scope ? item.scope.split(/[\\/]/).pop() : "用户全局"
            }}</span
            ><span>{{ date(item.updated_at) }}</span>
          </div>
        </button>
        <div v-if="!filtered.length" class="empty-state">
          <h3>还没有相关记忆</h3>
          <p>添加明确的偏好，或在对话中让助手记住一件事。</p>
        </div>
      </section>
      <aside v-if="selected || editing" class="detail-panel">
        <template v-if="editing"
          ><h2>{{ selected ? "纠正记忆" : "添加记忆" }}</h2>
          <form class="stack-form" @submit.prevent="save">
            <label
              >类型<select v-model="form.kind">
                <option v-for="(label, key) in kinds" :key="key" :value="key">
                  {{ label }}
                </option>
              </select></label
            ><label
              >内容<textarea
                v-model="form.text"
                rows="5"
                required
                maxlength="20000"
              ></textarea></label
            ><span class="muted small">常见的回答语言、简洁程度、先给结论等偏好可直接用自然语言填写，保存前会检查已有设置。</span><label
              >属性键<input
                v-model="form.key"
                list="preference-keys"
                placeholder="如 communication.language" /></label
            ><label
              >项目范围<input
                v-model="form.projectPath"
                placeholder="留空代表用户全局，项目使用完整路径"
            /></label>
            <datalist id="preference-keys">
              <option v-for="(rule, key) in schema" :key="key" :value="key">
                {{ rule.description }} · {{ rule.type }}
              </option>
            </datalist>
            <label
              >结构化属性值（JSON）<textarea
                v-model="valueJson"
                rows="3"
                placeholder='字符串："中文"；集合：["Vue","Python"]；布尔值：true'
              ></textarea
              ><span class="muted small"
                >{{ schema[form.key]?.description }}
                {{ schema[form.key]?.type }}</span
              ></label
            >
            <div class="button-row">
              <button type="button" @click="editing = false">取消</button
              ><button class="primary" :disabled="saving">{{ preview?.fingerprint ? (preview.action === 'review' ? '提交待确认候选' : preview.action === 'update' ? '确认更新' : '保存') : '保存' }}</button>
            </div>
            <div v-if="preview && preview.action !== 'create'" class="history-item" role="status">
              <p v-if="preview.input.key">识别属性：{{ schema[preview.input.key]?.description || preview.input.key }}</p>
              <p v-if="preview.current">当前：{{ displayValue(preview.current) }} · v{{ preview.current.version }}</p>
              <p>新内容：{{ preview.input.text }}</p>
              <p v-if="preview.action === 'update'">确认后更新同一条记录，旧内容保留在修订历史中。</p>
              <p v-else>{{ preview.reviewReason }}。提交后可在下方核对处理。</p>
            </div>
          </form></template
        ><template v-else
          ><div class="panel-heading">
            <h2>记忆详情</h2>
            <button class="quiet" @click="selected = undefined">×</button>
          </div>
          <p class="detail-content">{{ selected.body }}</p>
          <p v-if="detail?.superseded" class="muted small">该记录已合并，原始内容与证据保留。
            <button class="quiet" @click="open({ id: detail.superseded.replacement_id })">查看当前偏好</button>
          </p>
          <p v-for="record in detail?.replaces" :key="record.item_id" class="muted small">已合并同属性旧记录（v{{ record.version }}）
            <button class="quiet" @click="open({ id: record.item_id })">查看保留的历史</button>
          </p>
          <dl>
            <dt>来源类型</dt>
            <dd>{{ origins[selected.origin] || selected.origin }}</dd>
            <dt>作用域</dt>
            <dd>{{ selected.scope || "用户全局" }}</dd>
            <dt>属性键</dt>
            <dd>{{ selected.attribute || "—" }}</dd>
            <dt>有效时间</dt>
            <dd>{{ date(selected.valid_from) }} 起</dd>
            <dt>当前版本</dt>
            <dd>v{{ selected.version }}</dd>
            <dt>结构化值</dt>
            <dd>
              <code>{{ selected.value }}</code>
            </dd>
          </dl>
          <div class="button-row">
            <button @click="edit">编辑纠正</button
            ><button v-if="selected.status === 'active'" @click="forget(false)">
              停用</button
            ><button class="danger-text" @click="forget(true)">彻底遗忘</button>
          </div>
          <h3>修订历史</h3>
          <div
            v-for="version in detail?.versions"
            :key="version.version"
            class="history-item"
          >
            <span class="muted small"
              >v{{ version.version }} · {{ date(version.created_at) }}</span
            >
            <p>{{ version.body }}</p>
            <span class="muted small">{{ version.reason }}</span>
          </div>
          <h3>来源证据</h3>
          <p v-if="!detail?.evidence.length" class="muted small">
            暂无来源引用
          </p>
          <div
            v-for="evidence in detail?.evidence"
            :key="evidence.id"
            class="evidence-item"
          >
            <span>{{ evidence.source_type }}</span
            ><code>{{ evidence.source_id }}</code>
            <p v-for="root in evidence.roots" :key="root.id">
              {{ root.text || root.id }}
              <span class="muted small">{{ date(root.created_at) }}</span>
            </p>
          </div></template
        >
      </aside>
    </div>
    <section
      v-if="proposals.some((item) => item.status === 'pending')"
      class="section-block"
    >
      <h2>待确认偏好与推断</h2>
      <div
        v-for="proposal in proposals.filter(
          (item) => item.status === 'pending',
        )"
        :key="proposal.id"
        class="list-row"
      >
        <div>
          <p>{{ proposal.input.text }}</p>
          <p class="muted small">{{ proposal.input.projectPath || "用户全局" }} · {{ proposal.input.reason || "待用户确认" }}</p>
          <p v-if="proposal.current">当前：{{ displayValue(proposal.current) }} · v{{ proposal.current.version }}</p>
          <p v-if="proposal.input.value !== undefined">建议：{{ displayValue(proposal.input) }}</p>
          <p v-if="proposal.stale" class="muted small">候选生成后记录已变化，请核对当前值后再决定。</p>
          <p v-for="conflict in proposal.input.conflicts?.filter((item: any) => item.id !== proposal.item_id)" :key="conflict.id" class="muted small">
            同属性旧记录：{{ conflict.body }} · v{{ conflict.version }}（确认后合并停用，保留历史）
          </p>
          <label v-if="needsChoice(proposal)">处理方式
            <select v-model="proposalTargets[proposal.id]">
              <option value="">请选择处理方式</option>
              <option value="__new__">作为独立偏好新增</option>
              <option v-for="item in proposal.alternatives" :key="item.id" :value="item.id">替换：{{ item.body }}</option>
            </select>
          </label>
          <p v-if="needsChoice(proposal)" class="muted small">可替换同范围的自定义偏好；涉及回答语言等标准属性时，可在添加记忆中补充属性与新值。</p>
          <span class="muted small"
            >{{ date(proposal.created_at) }} ·
            {{ proposal.input.sourceId }}</span
          >
        </div>
        <div class="button-row">
          <button @click="resolve(proposal.id, false)">拒绝</button
          ><button class="primary" :disabled="(needsChoice(proposal) && !proposalTargets[proposal.id]) || (proposal.stale && proposal.current?.status !== 'active') || (schema[proposal.input.key] && proposal.input.value === undefined)" @click="resolve(proposal.id, true)">
            {{ proposal.stale ? "核对后替换当前值" : "采用" }}
          </button>
        </div>
      </div>
    </section>
    <section v-if="digest" class="section-block">
      <h2>记忆周报与领域空间（Spaces）</h2>
      <p>{{ digest.summary }}</p>
      <div v-if="digest.spaces?.length" style="display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px">
        <span v-for="sp in digest.spaces" :key="sp.space" class="badge">
          {{ sp.space }}（{{ sp.count }}）
        </span>
      </div>
      <details v-if="digest.recentMemories?.length">
        <summary>最近 7 天记忆动态（{{ digest.recentMemories.length }}）</summary>
        <div v-for="m in digest.recentMemories" :key="m.id" class="list-row">
          <span>[{{ m.space }}] {{ m.body }}</span>
          <span class="muted small">{{ date(m.updatedAt) }}</span>
        </div>
      </details>
    </section>

    <section class="section-block">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px">
        <h2>主动关注（Watchlist）与每日早报</h2>
        <div class="button-row">
          <button
            :disabled="watchBusy"
            @click="
              watchBusy = true;
              post('/api/watches/scan')
                .then((r) => { briefNotice = `已扫描 ${r.result?.candidates ?? 0} 条资讯，触发 ${r.result?.triggered?.length ?? 0} 条提醒`; return load(); })
                .catch(report)
                .finally(() => (watchBusy = false));
            "
          >
            立即巡检关注项
          </button>
          <button
            class="primary"
            :disabled="watchBusy"
            @click="
              watchBusy = true;
              post('/api/briefs/run')
                .then((r) => { briefNotice = r.ok ? '已生成今日早报' : '尚未配置 RSS 源或暂无新资讯（请在设置页配置）'; return load(); })
                .catch(report)
                .finally(() => (watchBusy = false));
            "
          >
            生成今日早报
          </button>
        </div>
      </div>
      <p v-if="briefNotice" class="muted small">{{ briefNotice }}</p>
      <form
        style="display: flex; gap: 8px; margin: 10px 0"
        @submit.prevent="addWatchItem"
      >
        <input v-model="watchEntity" placeholder="想关注的事物（如：DeepSeek V4、某电影）" style="flex: 2" />
        <input v-model="watchCondition" placeholder="触发条件（如：发布 / 上映）" style="flex: 1" />
        <button type="submit">＋ 添加关注</button>
      </form>
      <div v-for="w in watches" :key="w.id" class="list-row">
        <span>
          <strong>{{ w.entity }}</strong> · 条件：{{ w.triggerCondition }} · 状态：{{ w.status }}
        </span>
        <button
          v-if="w.status === 'watching'"
          @click="post('/api/watches/' + w.id + '/dismiss').then(load).catch(report)"
        >
          取消关注
        </button>
      </div>
      <details v-if="briefs.length" style="margin-top: 10px">
        <summary>近期早报记录（{{ briefs.length }}）</summary>
        <div v-for="b in briefs" :key="b.briefId" class="list-row">
          <span>{{ b.date }} · {{ b.items?.length ?? 0 }} 条精选</span>
          <span class="muted small">{{ date(b.createdAt) }}</span>
        </div>
      </details>
    </section>

    <section class="section-block">
      <h2>整理与迁移</h2>
      <details>
        <summary>后台任务（{{ jobs.length }}）</summary>
        <div v-for="job in jobs" :key="job.id" class="list-row">
          <span>{{ job.kind }} · {{ job.status }} · {{ job.error }}</span
          ><button
            v-if="
              ['failed', 'waiting_configuration', 'unknown'].includes(
                job.status,
              )
            "
            @click="
              post('/api/background-jobs/' + job.id + '/retry')
                .then(load)
                .catch(report)
            "
          >
            重试可重放任务
          </button>
        </div>
      </details>
      <details v-for="batch in imports" :key="batch.id">
        <summary>
          {{ date(batch.created_at) }} · {{ batch.source }} · 导入
          {{ batch.report.imported }} / {{ batch.report.total }} · 冲突
          {{ batch.report.conflicts.length }}
        </summary>
        <pre>{{ JSON.stringify(batch.report, null, 2) }}</pre>
      </details>
    </section>
  </main>
</template>
