<script setup lang="ts">
import { ref, onMounted } from "vue";
import { api, post, date, labels } from "../api";
import { report } from "../state";
const grants = ref<any[]>([]),
  sandbox = ref<any>({});
const runtime = ref<any>({}),
  editing = ref<any>(),
  actions = ref<string[]>([]),
  project = ref(""),
  affected = ref<string[]>([]);
async function load() {
  try {
    const data = await api("/api/permissions");
    grants.value = data.grants;
    sandbox.value = data.sandbox;
    runtime.value = await api("/api/runtime");
  } catch (error) {
    report(error);
  }
}
function edit(grant: any) {
  editing.value = grant;
  actions.value = [...grant.scope.actions];
  project.value = grant.scope.projectPath;
}
async function narrow() {
  try {
    const result = await post(
      "/api/permissions/" + editing.value.id + "/narrow",
      {
        expectedVersion: editing.value.version,
        actions: actions.value,
        projectPath: project.value,
      },
    );
    affected.value = result.affectedRuns;
    editing.value = undefined;
    await load();
  } catch (error) {
    report(error);
  }
}
async function revoke(grant: any) {
  if (
    !confirm(
      "撤销后，关联运行的后续操作会被拒绝，并停止可中止的活跃操作。继续？",
    )
  )
    return;
  try {
    await post("/api/permissions/" + grant.id + "/revoke");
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
        <span class="eyebrow">执行范围</span>
        <h1>权限与沙箱</h1>
        <p>查看每项任务获得的权限及实际执行环境。</p>
      </div>
      <button @click="load">刷新</button>
    </div>
    <section class="environment-card">
      <div>
        <span class="eyebrow">当前命令后端</span>
        <h2>Docker 隔离执行</h2>
        <p>
          模型、扩展和命令分别在受限容器中执行，项目权限由运行模式决定。模型凭据仅由主服务持有。
        </p>
      </div>
      <RouterLink class="button-link" to="/settings"
        >配置执行环境 ↗</RouterLink
      >
    </section>
    <section class="settings-card">
      <h2>后端与实际运行资源</h2>
      <p>{{ runtime.capabilities }}</p>
      <details>
        <summary>进程池、挂载与清理状态</summary>
        <pre>{{ JSON.stringify(runtime, null, 2) }}</pre>
      </details>
    </section>
    <section v-if="editing" class="settings-card">
      <h2>收窄授权 · v{{ editing.version }}</h2>
      <label>项目范围<input v-model="project" /></label>
      <div class="button-row">
        <label v-for="action in editing.scope.actions" :key="action"
          ><input v-model="actions" :value="action" type="checkbox" />{{
            action
          }}</label
        >
      </div>
      <p class="muted small">
        保存后停止关联活跃运行，后续操作按新版本检查。已完成的外部操作保留核对记录。
      </p>
      <div class="button-row">
        <button @click="editing = undefined">取消</button
        ><button class="primary" @click="narrow">应用收窄</button>
      </div>
    </section>
    <p v-if="affected.length">已请求停止的运行：{{ affected.join("、") }}</p>
    <section class="table-card">
      <table v-if="grants.length">
        <thead>
          <tr>
            <th>任务授权</th>
            <th>模式</th>
            <th>项目范围</th>
            <th>状态</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="grant in grants" :key="grant.id">
            <td>
              <b class="mono">{{ grant.id.slice(0, 12) }}</b
              ><span class="subtext"
                >v{{ grant.version }} · {{ date(grant.created_at) }}</span
              ><span class="subtext"
                >来源运行 {{ grant.scope.sourceRunId }}</span
              >
              <details>
                <summary>有效能力</summary>
                {{ grant.scope.actions.join("、") }}
              </details>
            </td>
            <td>{{ labels[grant.scope.mode] }}</td>
            <td class="path-cell">{{ grant.scope.projectPath }}</td>
            <td>
              <button v-if="grant.status === 'active'" @click="edit(grant)">
                收窄范围
              </button>
              <span :class="['badge', grant.status]">{{
                grant.status === "active" ? "有效" : "已撤销"
              }}</span>
            </td>
            <td>
              <button
                v-if="grant.status === 'active'"
                class="danger-text"
                @click="revoke(grant)"
              >
                撤销
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty-state">
        <h3>权限随任务创建</h3>
        <p>选择会话模式与项目范围后，每次运行都会记录对应授权。</p>
      </div>
    </section>
  </main>
</template>
