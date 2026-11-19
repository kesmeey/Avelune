<script setup lang="ts">
import { ref, onMounted, watch } from "vue";
import { api, post, date, labels } from "../api";
import { state, report } from "../state";
import {
  delegationState,
  delegationDeliveryText,
  canIntegrateDelegation,
  retryDelivery,
} from "../delegations";
const tab = ref("background"),
  jobs = ref<any[]>([]),
  tasks = ref<any[]>([]),
  selected = ref<any>();
const output = ref(""),
  reply = ref("");
const goals = ref<any[]>([]);
const creating = ref(false),
  saving = ref(false);
const form = ref({
  name: "",
  task: "",
  cwd: "",
  worker: "pi",
  dependsOn: "",
  isolation: "direct",
  prompt: "",
  time: "09:00",
  mode: "assist",
  frequency: "daily",
  at: "",
  days: [1, 2, 3, 4, 5],
});
async function load() {
  try {
    const [background, scheduled] = await Promise.all([
      api("/api/delegations"),
      api("/api/tasks"),
    ]);
    jobs.value = background.jobs;
    tasks.value = scheduled.tasks;
    goals.value = (await api("/api/task-goals")).tasks.filter(
      (goal: any) => goal.status !== "merged",
    );
    if (selected.value)
      selected.value = jobs.value.find((item) => item.id === selected.value.id);
  } catch (error) {
    report(error);
  }
}
async function open(job: any) {
  selected.value = job;
  try {
    output.value = (
      await api("/api/delegations/" + encodeURIComponent(job.id) + "/output")
    ).output;
  } catch (error) {
    report(error);
  }
}
async function create() {
  saving.value = true;
  try {
    if (tab.value === "background")
      await post("/api/delegations", {
        task: form.value.task,
        cwd: form.value.cwd,
        worker: form.value.worker,
        dependsOn: form.value.dependsOn
          .split(/[,\n，]/)
          .map((value) => value.trim())
          .filter(Boolean),
        isolation: form.value.isolation,
        operationId: crypto.randomUUID(),
      });
    else
      await post("/api/tasks", {
        op: "add",
        name: form.value.name,
        prompt: form.value.prompt,
        ...(form.value.frequency === "once"
          ? { at: form.value.at.replace("T", " ") }
          : { time: form.value.time }),
        ...(form.value.frequency === "weekly" ? { days: form.value.days } : {}),
        mode: form.value.mode,
        projectPath: form.value.cwd,
      });
    creating.value = false;
    await load();
  } catch (error) {
    report(error);
  } finally {
    saving.value = false;
  }
}
async function action(job: any, action: string) {
  try {
    if (action === "integrate") await retryDelivery(job.id);
    else
      await post(
        "/api/delegations/" + encodeURIComponent(job.id) + "/" + action,
        action === "reply" ? { text: reply.value } : {},
      );
    reply.value = "";
    await load();
  } catch (error) {
    report(error);
  }
}
async function scheduleAction(task: any, op: string) {
  try {
    await post("/api/tasks", { op, id: task.id });
    await load();
  } catch (error) {
    report(error);
  }
}
onMounted(load);
watch(() => state.revision, load);
</script>

<template>
  <main class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">持续执行</span>
        <h1>任务</h1>
        <p>跟踪后台工作，管理按时执行的任务。</p>
      </div>
      <button class="primary" @click="creating = true">
        ＋ {{ tab === "background" ? "后台任务" : "定时任务" }}
      </button>
    </div>
    <div class="tabs">
      <button
        :class="{ active: tab === 'background' }"
        @click="tab = 'background'"
      >
        后台任务 <span>{{ jobs.length }}</span></button
      ><button
        :class="{ active: tab === 'scheduled' }"
        @click="tab = 'scheduled'"
      >
        定时任务 <span>{{ tasks.length }}</span>
      </button>
    </div>
    <div v-if="tab === 'background'" class="split-layout">
      <section class="table-card">
        <table v-if="jobs.length">
          <thead>
            <tr>
              <th>任务</th>
              <th>执行状态</th>
              <th>验收</th>
              <th>创建时间</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="job in [...jobs].reverse()"
              :key="job.id"
              tabindex="0"
              @click="open(job)"
              @keydown.enter="open(job)"
            >
              <td>
                <b class="truncate">{{ job.task }}</b
                ><span class="subtext">{{ job.worker }} · {{ job.cwd }}</span>
              </td>
              <td>
                <span :class="['badge', job.status]">{{
                  delegationState(job).label
                }}</span>
              </td>
              <td>
                <span :class="['badge', job.reviewStatus]">{{
                  job.reviewStatus === "not_applicable"
                    ? "—"
                    : labels[job.reviewStatus] || job.reviewStatus
                }}</span>
              </td>
              <td class="muted small">{{ date(job.createdAt) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty-state">
          <h3>后台任务会在这里持续跟踪</h3>
          <p>创建任务后，助手可以继续处理其他对话。</p>
        </div>
      </section>
      <aside v-if="selected" class="detail-panel">
        <div class="panel-heading">
          <h2>任务详情</h2>
          <button class="quiet" @click="selected = undefined">×</button>
        </div>
        <p>{{ selected.task }}</p>
        <details>
          <summary>任务授权与来源</summary>
          <p>
            {{ selected.authorization?.grantId }} · v{{
              selected.authorization?.grantVersion
            }}
            · {{ selected.executionBackend }}
          </p>
          <p>来源请求 {{ selected.requestId || "用户直接创建" }}</p>
          <p>{{ selected.authorization?.actions?.join("、") }}</p>
          <RouterLink to="/permissions">查看或收窄授权 ↗</RouterLink>
        </details>
        <dl>
          <dt>执行器</dt>
          <dd>{{ selected.worker }}</dd>
          <dt>项目</dt>
          <dd>{{ selected.cwd }}</dd>
          <dt>工作方式</dt>
          <dd>{{ selected.direct ? "直接执行" : "工作副本" }}</dd>
          <dt>执行后端</dt>
          <dd>
            {{
              selected.executionBackend === "host" ? "宿主执行" : "旧任务未记录"
            }}
          </dd>
          <dt>最新状态</dt>
          <dd>{{ selected.message }}</dd>
        </dl>
        <pre class="delivery-summary">{{
          delegationDeliveryText(selected)
        }}</pre>
        <div class="button-row">
          <button
            v-if="
              ['queued', 'starting', 'running', 'needs_attention'].includes(
                selected.status,
              )
            "
            class="danger-outline"
            @click="action(selected, 'cancel')"
          >
            取消任务</button
          ><button
            v-if="canIntegrateDelegation(selected)"
            @click="action(selected, 'integrate')"
          >
            重试交付</button
          ><button @click="open(selected)">刷新输出</button>
        </div>
        <form
          v-if="selected.status === 'needs_attention'"
          class="stack-form"
          @submit.prevent="action(selected, 'reply')"
        >
          <label>回复执行器<input v-model="reply" required /></label
          ><button class="primary">发送</button>
        </form>
        <h3>终端输出</h3>
        <pre class="log-output">{{ output || "暂无终端输出" }}</pre>
      </aside>
    </div>
    <section v-else class="table-card">
      <table v-if="tasks.length">
        <thead>
          <tr>
            <th>任务</th>
            <th>时间</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="task in tasks" :key="task.id">
            <td>
              <b>{{ task.name }}</b
              ><span class="subtext">{{ task.prompt }}</span>
            </td>
            <td>
              {{
                task.at ||
                (task.days?.length ? "每周 " + task.days.join("、") : "每天") +
                  " " +
                  task.time
              }}
            </td>
            <td>
              <span
                class="badge"
                :class="task.enabled ? 'active' : 'inactive'"
                >{{ task.enabled ? "已启用" : "已停用" }}</span
              >
            </td>
            <td>
              <div class="button-row">
                <button
                  @click="
                    scheduleAction(task, task.enabled ? 'disable' : 'enable')
                  "
                >
                  {{ task.enabled ? "停用" : "启用" }}</button
                ><button
                  class="danger-text"
                  @click="scheduleAction(task, 'delete')"
                >
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty-state">
        <h3>安排下一次执行</h3>
        <p>添加每天、每周或一次性任务。</p>
      </div>
    </section>
    <div v-if="creating" class="modal-backdrop">
      <form class="modal stack-form" @submit.prevent="create">
        <div class="panel-heading">
          <h2>{{ tab === "background" ? "创建后台任务" : "创建定时任务" }}</h2>
          <button type="button" class="quiet" @click="creating = false">
            ×
          </button>
        </div>
        <template v-if="tab === 'background'"
          ><label
            >任务目标<textarea
              v-model="form.task"
              rows="5"
              required
              placeholder="描述目标、允许改动范围与验收条件"
            ></textarea>
          </label>
          <div class="form-grid">
            <label
              >前置任务（可选）<input
                v-model="form.dependsOn"
                placeholder="任务编号或目标 ID，多个用逗号分隔" /></label
            ><label>执行器<input v-model="form.worker" readonly /></label
            ><label
              >工作方式<select v-model="form.isolation">
                <option value="direct">直接在项目中执行</option>
                <option value="worktree">使用工作副本</option>
              </select></label
            >
          </div></template
        ><template v-else
          ><label>名称<input v-model="form.name" required /></label
          ><label
            >执行内容<textarea
              v-model="form.prompt"
              rows="4"
              required
            ></textarea>
          </label>
          <label
            >重复方式<select v-model="form.frequency">
              <option value="daily">每天</option>
              <option value="weekly">每周</option>
              <option value="once">一次性</option>
            </select></label
          >
          <label v-if="form.frequency === 'once'"
            >执行日期<input v-model="form.at" type="datetime-local" required
          /></label>
          <fieldset v-if="form.frequency === 'weekly'">
            <legend>星期</legend>
            <label v-for="day in 7" :key="day" class="inline-option"
              ><input v-model="form.days" type="checkbox" :value="day" />{{
                ["一", "二", "三", "四", "五", "六", "日"][day - 1]
              }}</label
            >
          </fieldset>
          <div class="form-grid">
            <label v-if="form.frequency !== 'once'"
              >执行时间<input v-model="form.time" type="time" required /></label
            ><label
              >运行模式<select v-model="form.mode">
                <option value="assist">助理</option>
                <option value="research">调研</option>
                <option value="coding">编码</option>
              </select></label
            >
          </div></template
        ><label
          >项目完整路径<input
            v-model="form.cwd"
            :required="tab === 'background'"
            placeholder="如 E:\my-project" /></label
        ><button class="primary" :disabled="saving">
          {{ saving ? "创建中…" : "创建任务" }}
        </button>
      </form>
    </div>
    <section class="section-block">
      <details>
        <summary>任务目标与依赖（{{ goals.length }}）</summary>
        <div v-for="goal in goals" :key="goal.id" class="list-row">
          <div>
            <b>{{ goal.title }}</b>
            <p class="muted small mono">{{ goal.id }}</p>
            <p class="muted small">
              {{ labels[goal.status] || goal.status }} ·
              {{ goal.parent_id ? "父目标 " + goal.parent_id : "独立目标" }}
            </p>
          </div>
          <RouterLink
            v-if="goal.current_run_id"
            :to="'/runs?run=' + goal.current_run_id"
            >当前 attempt ↗</RouterLink
          >
        </div>
      </details>
    </section>
  </main>
</template>
