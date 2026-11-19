<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch, computed } from "vue";
import { useRoute } from "vue-router";
import { api, post, date, duration, labels } from "../api";
import { state, report } from "../state";
const route = useRoute();
const runs = ref<any[]>([]),
  detail = ref<any>();
const selectedId = ref(String(route.query.run ?? ""));
const cascade = ref(false),
  answers = ref<Record<string, string>>({}),
  resolution = ref("confirmed_completed"),
  note = ref("");
const active = computed(
  () =>
    runs.value.filter((item) =>
      ["preparing", "queued", "running", "waiting_input", "stopping"].includes(
        item.status,
      ),
    ).length,
);
async function open(id: string) {
  try {
    selectedId.value = id;
    detail.value = await api("/api/runs/" + id);
  } catch (error) {
    report(error);
  }
}
async function load() {
  try {
    runs.value = (await api("/api/runs")).runs;
    if (selectedId.value) await open(selectedId.value);
  } catch (error) {
    report(error);
  }
}
async function cancel() {
  try {
    await post("/api/runs/" + selectedId.value + "/cancel", {
      cascade: cascade.value,
    });
    await load();
  } catch (error) {
    report(error);
  }
}
onMounted(load);
const polling = setInterval(() => {
  if (document.visibilityState === "visible") void load();
}, 3000);
onUnmounted(() => clearInterval(polling));
async function answer(id: string) {
  try {
    await post("/api/questions/" + id + "/answer", {
      answer: answers.value[id],
    });
    await load();
  } catch (error) {
    report(error);
  }
}
async function recover(id: string) {
  try {
    await post("/api/recovery/" + id, {
      resolution: resolution.value,
      note: note.value,
    });
    await load();
  } catch (error) {
    report(error);
  }
}
watch(() => state.revision, load);
watch(
  () => route.query.run,
  (value) => {
    if (value) open(String(value));
  },
);
</script>

<template>
  <main class="page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">执行过程</span>
        <h1>运行记录</h1>
        <p>查看模型、工具、记忆和权限如何参与一次运行。</p>
      </div>
      <button @click="load">刷新</button>
    </div>
    <div class="metrics-row">
      <div>
        <span>最近运行</span><strong>{{ runs.length }}</strong>
      </div>
      <div>
        <span>当前执行</span><strong>{{ active }}</strong>
      </div>
      <div>
        <span>已完成</span
        ><strong>{{
          runs.filter((item) => item.status === "completed").length
        }}</strong>
      </div>
    </div>
    <div class="split-layout">
      <section class="table-card">
        <table v-if="runs.length">
          <thead>
            <tr>
              <th>运行</th>
              <th>状态</th>
              <th>耗时</th>
              <th>时间</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="run in runs"
              :key="run.id"
              tabindex="0"
              @click="open(run.id)"
              @keydown.enter="open(run.id)"
            >
              <td>
                <b>{{
                  run.kind === "conversation"
                    ? "对话"
                    : run.kind === "review"
                      ? "独立验收"
                      : "摘要整理"
                }}</b
                ><span class="subtext mono">{{ run.id.slice(0, 16) }}</span>
              </td>
              <td>
                <span :class="['badge', run.status]">{{
                  labels[run.status] || run.status
                }}</span>
              </td>
              <td>
                {{
                  duration(
                    run.detail?.metrics?.queueMs === undefined
                      ? undefined
                      : new Date(run.updated_at).getTime() -
                          new Date(run.created_at).getTime(),
                  )
                }}
              </td>
              <td class="muted small">{{ date(run.created_at) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty-state">
          <h3>每次运行都有迹可循</h3>
          <p>开始对话后，可以在这里查看执行过程。</p>
        </div>
      </section>
      <aside v-if="detail" class="detail-panel wide-panel">
        <div class="panel-heading">
          <h2>运行详情</h2>
          <button
            class="quiet"
            @click="
              detail = undefined;
              selectedId = '';
            "
          >
            ×
          </button>
        </div>
        <div class="button-row">
          <span :class="['badge', detail.status]">{{
            labels[detail.status]
          }}</span
          ><button
            v-if="
              ['failed', 'interrupted', 'cancelled', 'timed_out'].includes(
                detail.status,
              ) && detail.detail.identity.role === 'assistant'
            "
            @click="
              post('/api/runs/' + selectedId + '/retry')
                .then(load)
                .catch(report)
            "
          >
            按当前授权恢复</button
          ><button
            v-if="
              [
                'preparing',
                'queued',
                'running',
                'waiting_input',
                'stopping',
              ].includes(detail.status)
            "
            class="danger-outline"
            @click="cancel"
          >
            停止
          </button>
        </div>
        <dl>
          <dt>项目范围</dt>
          <dd>{{ detail.detail?.identity?.projectPath }}</dd>
          <dt>角色</dt>
          <dd>{{ detail.detail?.identity?.role }}</dd>
          <dt>模式</dt>
          <dd>{{ labels[detail.detail?.identity?.mode] }}</dd>
          <dt>模型用量</dt>
          <dd>
            {{ detail.detail?.usage?.tokens?.toLocaleString() || "—" }} tokens
          </dd>
          <dt>结束说明</dt>
          <dd>{{ detail.detail?.error || "—" }}</dd>
        </dl>
        <h3>工具调用</h3>
        <div v-for="tool in detail.tools" :key="tool.call_id" class="run-tool">
          <div>
            <b>{{ tool.name }}</b
            ><span :class="['badge', tool.status]">{{
              labels[tool.status]
            }}</span>
          </div>
          <p>{{ tool.detail.detail }}</p>
          <small class="muted">{{
            duration(
              tool.finished_at
                ? new Date(tool.finished_at).getTime() -
                    new Date(tool.started_at).getTime()
                : undefined,
            )
          }}</small>
        </div>
        <p v-if="!detail.tools.length" class="muted small">
          本次运行暂无工具记录。
        </p>
        <h3>运行产物</h3>
        <div
          v-for="artifact in detail.artifacts || []"
          :key="artifact.id"
          class="history-item"
        >
          <a
            :href="'/api/artifacts/' + encodeURIComponent(artifact.id)"
            target="_blank"
            rel="noopener noreferrer"
            >{{ artifact.name }} ↗</a
          ><small class="muted">
            {{ artifact.bytes.toLocaleString() }} 字节</small
          >
        </div>
        <p v-if="!detail.artifacts?.length" class="muted small">
          本次运行暂无产物。
        </p>
        <h3>采用的记忆</h3>
        <div
          v-for="item in detail.memories"
          :key="item.item_id"
          class="history-item"
        >
          <span class="tag">v{{ item.version }} · {{ item.reason }}</span>
          <p>{{ item.status === "deleted" ? "该记忆已被遗忘" : item.body }}</p>
        </div>
        <p v-if="!detail.memories.length" class="muted small">
          本次运行未注入长期记忆。
        </p>
        <h3>权限检查</h3>
        <div
          v-for="decision in detail.decisions"
          :key="decision.id"
          class="decision"
        >
          <span :class="decision.allowed ? 'success-text' : 'danger-text'">{{
            decision.allowed ? "允许" : "拒绝"
          }}</span
          ><code>{{ decision.action }}</code
          ><small>{{ decision.resource || decision.reason }}</small>
        </div>
      </aside>
    </div>
    <section v-if="detail" class="section-block">
      <h2>执行与恢复</h2>
      <label
        ><input
          v-model="cascade"
          type="checkbox"
        />停止时同时停止本轮派发的后台任务</label
      >
      <div
        v-for="question in detail.questions"
        :key="question.id"
        class="settings-card"
      >
        <b>{{ question.question }}</b>
        <p>{{ question.status }} {{ question.answer }}</p>
        <form
          v-if="question.status === 'waiting'"
          @submit.prevent="answer(question.id)"
        >
          <textarea
            v-model="answers[question.id]"
            required
            placeholder="补充具体要求"
          ></textarea
          ><button class="primary">回答并继续</button>
        </form>
      </div>
      <details open>
        <summary>输入队列</summary>
        <div v-for="input in detail.inputs" :key="input.id" class="list-row">
          <span>{{ input.mode }} · {{ input.status }} · {{ input.text }}</span
          ><button
            v-if="['cleared', 'unknown'].includes(input.status)"
            @click="
              post(
                '/api/run-inputs/' + encodeURIComponent(input.id) + '/restore',
              )
                .then(load)
                .catch(report)
            "
          >
            按当前授权恢复为下一轮
          </button>
        </div>
      </details>
      <details>
        <summary>执行 attempts、模型请求与原生会话</summary>
        <pre>{{
          JSON.stringify(
            {
              attempts: detail.attempts,
              modelCalls: detail.modelCalls,
              modelRequests: detail.modelRequests,
              nativeSession: detail.nativeSession,
              retrieval: detail.retrieval,
            },
            null,
            2,
          )
        }}</pre>
      </details>
      <div v-for="item in detail.recovery" :key="item.id" class="settings-card">
        <b>{{ item.kind }} · {{ item.status }}</b>
        <pre>{{ item.evidence }}</pre>
        <form
          v-if="item.status === 'pending'"
          @submit.prevent="recover(item.id)"
        >
          <select v-model="resolution">
            <option value="confirmed_completed">已核实完成</option>
            <option value="confirmed_not_executed">已核实未执行</option>
            <option value="abandoned">放弃后续处理</option></select
          ><input
            v-model="note"
            required
            placeholder="填写实际核对依据"
          /><button>保存核对结论</button>
        </form>
        <p v-else>{{ item.resolution }}</p>
      </div>
    </section>
  </main>
</template>
