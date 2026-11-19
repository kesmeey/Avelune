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
const project = ref(""),
  at = ref(""),
  knownAt = ref(""),
  valueJson = ref(""),
  schema = ref<Record<string, any>>({}),
  index = ref<any>({}),
  imports = ref<any[]>([]),
  jobs = ref<any[]>([]);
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
    const [data, definitions, indexState, jobState] = await Promise.all([
      api("/api/memories?" + params),
      api("/api/memory-schema"),
      api("/api/memory-index"),
      api("/api/background-jobs"),
    ]);
    items.value = data.items;
    proposals.value = data.proposals;
    imports.value = data.imports;
    schema.value = definitions;
    index.value = indexState;
    jobs.value = jobState.jobs;
  } catch (error) {
    report(error);
  }
}
async function open(item: any) {
  try {
    selected.value = item;
    detail.value = await api("/api/memories/" + item.id);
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
}
function edit() {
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
    const data = selected.value
      ? await api("/api/memories/" + selected.value.id, {
          method: "PATCH",
          body: JSON.stringify({
            ...input,
            expectedVersion: selected.value.version,
          }),
        })
      : await post("/api/memories", input);
    await load();
    await open(data.item);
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
    await post("/api/memory-proposals/" + id, { accept });
    await load();
  } catch (error) {
    report(error);
  }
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
            ><label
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
              ><button class="primary" :disabled="saving">保存</button>
            </div>
          </form></template
        ><template v-else
          ><div class="panel-heading">
            <h2>记忆详情</h2>
            <button class="quiet" @click="selected = undefined">×</button>
          </div>
          <p class="detail-content">{{ selected.body }}</p>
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
            ><button v-if="status === 'active'" @click="forget(false)">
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
      <h2>待处理推断</h2>
      <div
        v-for="proposal in proposals.filter(
          (item) => item.status === 'pending',
        )"
        :key="proposal.id"
        class="list-row"
      >
        <div>
          <p>{{ proposal.input.text }}</p>
          <span class="muted small"
            >{{ date(proposal.created_at) }} ·
            {{ proposal.input.sourceId }}</span
          >
        </div>
        <div class="button-row">
          <button @click="resolve(proposal.id, false)">拒绝</button
          ><button class="primary" @click="resolve(proposal.id, true)">
            采用
          </button>
        </div>
      </div>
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
