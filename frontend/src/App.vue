<script setup lang="ts">
import { ref, onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  state,
  connect,
  newConversation,
  selectConversation,
  report,
} from "./state";
import { post, api } from "./api";
const archived = ref<any[]>([]);
async function loadArchived() {
  try {
    archived.value = (
      await api("/api/conversations?archived=true")
    ).conversations;
  } catch (error) {
    report(error);
  }
}
async function restore(id: string) {
  try {
    await api("/api/conversations/" + id, {
      method: "PATCH",
      body: JSON.stringify({ archived: false }),
    });
    await connect();
    await select(id);
    await loadArchived();
  } catch (error) {
    report(error);
  }
}
const route = useRoute();
const router = useRouter();
const token = ref("");
const loading = ref(false);
const health = ref<any>();
async function refreshHealth() {
  if (!state.authenticated) return;
  try {
    health.value = await api("/api/health-diagnostics");
  } catch {
    /* Optional diagnostics */
  }
}
const navigation = [
  ["/", "对话"],
  ["/memory", "偏好与记忆"],
  ["/tasks", "任务"],
  ["/runs", "运行记录"],
  ["/permissions", "权限与沙箱"],
  ["/settings", "设置"],
];
async function create() {
  try {
    await newConversation();
    await router.push("/");
  } catch (error) {
    report(error);
  }
}
async function select(id: string) {
  try {
    await selectConversation(id);
    await router.push("/");
  } catch (error) {
    report(error);
  }
}
async function login() {
  loading.value = true;
  try {
    await post("/api/login", { token: token.value });
    await connect();
  } catch (error) {
    report(error);
  } finally {
    loading.value = false;
  }
}
async function switchModel(event: Event) {
  try {
    const data = await post("/api/models", {
      alias: (event.target as HTMLSelectElement).value,
    });
    state.status.model = data.current;
  } catch (error) {
    report(error);
  }
}
onMounted(async () => {
  await connect();
  await refreshHealth();
});
</script>

<template>
  <div class="app-shell">
    <aside class="sidebar">
      <a class="brand" href="#/"
        ><span class="brand-mark">pa</span><span>Personal Agent</span></a
      >
      <button class="new-chat" @click="create">＋ 新建对话</button>
      <nav>
        <RouterLink
          v-for="[path, label] in navigation"
          :key="path"
          :to="path"
          :class="{ active: route.path === path }"
          ><span class="nav-dot"></span>{{ label }}</RouterLink
        >
      </nav>
      <div class="sidebar-section">最近对话</div>
      <div class="conversation-list">
        <button
          v-for="item in state.conversations
            .filter((item) => !item.archived_at)
            .slice(0, 12)"
          :key="item.id"
          :class="{
            selected: state.activeId === item.id && route.path === '/',
          }"
          @click="select(item.id)"
        >
          {{ item.title }}
        </button>
      </div>
      <details class="archived-chats" @toggle="loadArchived">
        <summary>已归档会话</summary>
        <button
          v-for="item in archived"
          :key="item.id"
          @click="restore(item.id)"
        >
          {{ item.title }} ↗
        </button>
        <p v-if="!archived.length" class="muted small">暂无归档会话</p>
      </details>
      <div class="sidebar-footer">
        <span :class="['connection-dot', { connected: state.connected }]"></span
        ><span>{{ state.connected ? "本地服务已连接" : "正在连接服务" }}</span
        ><small>SQLite · Vue</small>
      </div>
    </aside>
    <div class="main-shell">
      <header class="topbar">
        <span>{{ route.meta.title }}</span>
        <div class="topbar-right">
          <RouterLink
            v-if="health"
            class="status-pill"
            to="/settings"
            :title="health.hints?.join('\n') || '系统自检正常'"
          >
            {{
              health.ok
                ? "🟢 系统就绪"
                : !health.checks?.docker?.ok
                  ? "🟡 轻量模式（Docker未开）"
                  : "🔴 代理/桥接异常"
            }}
          </RouterLink>
          <span class="status-pill">{{
            state.status.sandbox === "docker" ? "Docker 隔离" : "等待环境"
          }}</span
          ><select
            v-if="state.status.models?.length"
            class="model-label"
            aria-label="当前模型"
            :value="state.status.model"
            @change="switchModel"
          >
            <option
              v-for="model in state.status.models"
              :key="model"
              :value="model"
            >
              {{ model }}
            </option></select
          ><RouterLink v-else class="model-label" to="/settings"
            >配置模型</RouterLink
          >
        </div>
      </header>
      <div v-if="state.error" class="error-banner" role="alert">
        <span>{{ state.error }}</span
        ><button aria-label="关闭错误" @click="state.error = ''">×</button>
      </div>
      <RouterView v-if="state.authenticated" />
    </div>
    <div v-if="!state.authenticated" class="modal-backdrop">
      <form class="modal compact" @submit.prevent="login">
        <span class="eyebrow">PERSONAL AGENT</span>
        <h1>连接你的工作台</h1>
        <p class="muted">输入本地服务配置中的访问口令。</p>
        <label
          >访问口令<input
            v-model="token"
            type="password"
            autocomplete="current-password"
            required
            autofocus /></label
        ><button class="primary" :disabled="loading">
          {{ loading ? "连接中…" : "连接" }}
        </button>
      </form>
    </div>
  </div>
</template>
