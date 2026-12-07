<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from "vue";
import MarkdownIt from "markdown-it";
import { api, post, date, duration } from "../api";
import { state, report, refreshConversations, newConversation, selectConversation } from "../state";
const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
const input = ref("");
const sending = ref(false);
const attachments = ref<any[]>([]);
const fileInput = ref<HTMLInputElement>();
const transcript = ref<HTMLElement>();
const mode = ref("assist");
const projectPath = ref("");
const title = ref("");
const queue = ref<any[]>([]);
async function loadInputs() {
  try {
    if (state.activeId)
      queue.value = (
        await api(
          "/api/inputs?conversationId=" + encodeURIComponent(state.activeId),
        )
      ).inputs;
  } catch (error) {
    report(error);
  }
}
onMounted(loadInputs);
watch(() => [state.activeId, state.revision], loadInputs);
const queueTimer = setInterval(() => {
  if (document.visibilityState === "visible") void loadInputs();
}, 5000);
onUnmounted(() => clearInterval(queueTimer));
const recording = ref(false);
const delivery = ref("followup");
let inputOperation = { text: "", id: "" };
let recognition: any;
const speech =
  (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
const conversation = computed(() =>
  state.conversations.find((item) => item.id === state.activeId),
);
const streams = computed(() =>
  Object.entries(state.streams).filter(
    ([id, stream]) =>
      (stream.conversationId ?? state.requests[id]) === state.activeId,
  ),
);
const pending = computed(
  () => sending.value || streams.value.length > 0 || Boolean(activeRun.value),
);
const activeRun = computed(
  () =>
    state.status.activeRuns?.find(
      (run: any) => run.conversationId === state.activeId,
    )?.id ??
    (state.requests[state.status.requestId] === state.activeId
      ? state.status.requestId
      : undefined),
);
watch(
  conversation,
  (item) => {
    mode.value = item?.mode ?? "assist";
    projectPath.value = item?.project_path ?? "";
  },
  { immediate: true },
);
watch(
  () => [
    state.messages.length,
    streams.value.map(([, stream]) => stream.text).join(""),
  ],
  async () => {
    await nextTick();
    transcript.value?.scrollTo({
      top: transcript.value.scrollHeight,
      behavior: "smooth",
    });
  },
);

async function saveContext() {
  if (!state.activeId) return;
  await api("/api/conversations/" + state.activeId, {
    method: "PATCH",
    body: JSON.stringify({ mode: mode.value, projectPath: projectPath.value }),
  });
  await refreshConversations();
}
async function rename() {
  try {
    await api("/api/conversations/" + state.activeId, {
      method: "PATCH",
      body: JSON.stringify({ title: title.value }),
    });
    await refreshConversations();
  } catch (error) {
    report(error);
  }
}
async function archive() {
  try {
    await api("/api/conversations/" + state.activeId, {
      method: "PATCH",
      body: JSON.stringify({ archived: true }),
    });
    await newConversation();
  } catch (error) {
    report(error);
  }
}
async function send() {
  if ((!input.value.trim() && !attachments.value.length) || sending.value)
    return;
  sending.value = true;
  try {
    if (
      Boolean(activeRun.value) &&
      delivery.value === "steer" &&
      !attachments.value.length
    ) {
      if (inputOperation.text !== input.value)
        inputOperation = { text: input.value, id: crypto.randomUUID() };
      await post("/api/runs/" + activeRun.value + "/input", {
        text: input.value,
        operationId: inputOperation.id,
      });
      input.value = "";
      return;
    }
    await saveContext();
    const text = input.value;
    if (!attachments.value.length && /^(?:\/(?:note|ask|recall|watch|brief)\b|记一下|备忘|提醒我关注|我很想看|真想看)/i.test(text.trim())) {
      const fast = await post("/api/fast-path", {
        text,
        conversationId: state.activeId,
      });
      if (fast.handled) {
        input.value = "";
        await selectConversation(state.activeId);
        return;
      }
    }
    const result = await post("/api/requests", {
      text,
      conversationId: state.activeId,
      uploadIds: attachments.value.map((item) => item.uploadId),
      idempotencyKey: crypto.randomUUID(),
    });
    state.requests[result.request.id] = state.activeId;
    input.value = "";
    attachments.value = [];
  } catch (error) {
    report(error);
  } finally {
    sending.value = false;
  }
}
async function upload(event: Event) {
  for (const file of Array.from(
    (event.target as HTMLInputElement).files ?? [],
  )) {
    try {
      attachments.value.push(
        await api(
          "/api/upload?conversationId=" +
            encodeURIComponent(state.activeId) +
            "&name=" +
            encodeURIComponent(file.name),
          {
            method: "POST",
            body: file,
            headers: {
              "content-type": file.type || "application/octet-stream",
            },
          },
        ),
      );
    } catch (error) {
      report(error);
    }
  }
  if (fileInput.value) fileInput.value.value = "";
}
async function stop() {
  try {
    await post("/api/abort");
  } catch (error) {
    report(error);
  }
}
function dictate() {
  if (recording.value) {
    recognition?.stop();
    return;
  }
  recognition = new speech();
  recognition.lang = "zh-CN";
  recognition.continuous = false;
  recognition.onresult = (event: any) => {
    input.value += event.results[0][0].transcript;
  };
  recognition.onend = () => {
    recording.value = false;
  };
  recognition.onerror = () => {
    recording.value = false;
    report(new Error("语音识别暂不可用，请检查浏览器麦克风权限"));
  };
  recognition.start();
  recording.value = true;
}
</script>

<template>
  <div class="chat-layout">
    <div class="chat-context">
      <div>
        <span class="eyebrow">当前会话</span>
        <h2>{{ conversation?.title || "新对话" }}</h2>
      </div>
      <div class="context-controls">
        <select
          v-model="mode"
          aria-label="运行模式"
          @change="saveContext().catch(report)"
        >
          <option value="assist">助理</option>
          <option value="research">调研 · 项目只读</option>
          <option value="coding">编码 · 项目读写</option></select
        ><input
          v-model="projectPath"
          class="project-input"
          aria-label="项目目录"
          placeholder="项目目录，留空使用工作目录"
          @change="saveContext().catch(report)"
        />
      </div>
    </div>
    <details class="conversation-management">
      <summary>会话管理</summary>
      <form class="button-row" @submit.prevent="rename">
        <input
          v-model="title"
          required
          maxlength="120"
          placeholder="新的会话名称"
          aria-label="会话名称"
        /><button>重命名</button
        ><button type="button" :disabled="pending" @click="archive">
          归档会话
        </button>
      </form>
      <p class="muted small">已归档会话可从左侧历史入口恢复。</p>
    </details>
    <div v-if="state.status.configured === false" class="notice">
      配置 pi 命令与模型后即可开始对话。<RouterLink to="/settings"
        >前往设置 ↗</RouterLink
      >
    </div>
    <details
      v-if="
        queue.some((item) =>
          ['queued', 'accepted', 'pending', 'unknown', 'cleared'].includes(
            item.status,
          ),
        )
      "
      class="conversation-management"
    >
      <summary>输入队列与补充要求</summary>
      <div
        v-for="item in queue.filter((item) =>
          ['queued', 'accepted', 'pending', 'unknown', 'cleared'].includes(
            item.status,
          ),
        )"
        :key="item.id"
        class="list-row"
      >
        <span
          >{{ item.mode === "steer" ? "补充本轮" : "下一轮" }} ·
          {{ item.status }} · {{ item.text }}</span
        ><button
          v-if="item.status === 'queued'"
          @click="
            post('/api/run-inputs/' + encodeURIComponent(item.id) + '/cancel')
              .then(loadInputs)
              .catch(report)
          "
        >
          取消此输入
        </button>
      </div>
    </details>
    <div ref="transcript" class="transcript">
      <div v-if="!state.messages.length && !streams.length" class="chat-empty">
        <div class="assistant-mark">pa</div>
        <h1>今天一起完成什么？</h1>
        <p>对话、项目任务和长期记忆，都在这里继续。</p>
        <div class="suggestions">
          <button @click="input = '帮我梳理这个项目的结构和待办'">
            梳理项目</button
          ><button @click="input = '查看我的偏好和项目记忆'">查看记忆</button
          ><button @click="input = '总结当前任务的进展'">继续工作</button>
        </div>
      </div>
      <article
        v-for="message in state.messages"
        :key="message.id"
        :class="['message', message.role]"
      >
        <div class="message-label">
          <span>{{
            message.role === "user"
              ? "你"
              : message.role === "assistant"
                ? "Personal Agent"
                : "系统"
          }}</span
          ><time>{{ date(message.t) }}</time>
        </div>
        <div
          class="message-body markdown"
          v-html="markdown.render(message.text || '')"
        ></div>
        <img
          v-for="image in message.meta?.images || []"
          :key="image"
          class="message-image"
          :src="'/api/file?p=' + encodeURIComponent(image)"
          alt="运行产物"
        />
        <details v-if="message.meta?.tools?.length" class="tool-group">
          <summary>{{ message.meta.tools.length }} 次工具调用</summary>
          <div
            v-for="(tool, index) in message.meta.tools"
            :key="index"
            class="tool-line"
          >
            <span :class="['tool-state', { failed: tool.isError }]">{{
              tool.isError ? "!" : "✓"
            }}</span
            ><b>{{ tool.name }}</b
            ><span>{{ tool.detail }}</span>
          </div>
        </details>
        <div v-if="message.meta?.durationMs" class="message-meta">
          {{ duration(message.meta.durationMs)
          }}<span v-if="message.meta.tokens">
            · {{ message.meta.tokens.toLocaleString() }} tokens</span
          ><RouterLink
            v-if="message.meta.requestId"
            :to="'/runs?run=' + message.meta.requestId"
            >查看运行 ↗</RouterLink
          >
        </div>
      </article>
      <article
        v-for="[id, stream] in streams"
        :key="id"
        class="message assistant streaming"
      >
        <div class="message-label">
          <span>Personal Agent</span><span class="live-label">执行中</span>
        </div>
        <div
          class="markdown"
          v-html="markdown.render(stream.text || '正在处理…')"
        ></div>
        <div v-for="tool in stream.tools" :key="tool.id" class="tool-line">
          <span>{{ tool.ended ? (tool.isError ? "!" : "✓") : "◌" }}</span
          ><b>{{ tool.name }}</b
          ><span>{{ tool.detail }}</span>
        </div>
      </article>
    </div>
    <div class="composer-wrap">
      <form class="composer" @submit.prevent="send">
        <div v-if="attachments.length" class="attachment-chips">
          <span v-for="(item, index) in attachments" :key="item.uploadId"
            >{{ item.name
            }}<button
              type="button"
              :aria-label="'移除' + item.name"
              @click="attachments.splice(index, 1)"
            >
              ×
            </button></span
          >
        </div>
        <textarea
          v-model="input"
          aria-label="消息"
          placeholder="写下你的目标，或使用 /note 记一下、/ask 查记忆、/watch 关注、/brief 早报…"
          rows="3"
          @keydown.enter.exact.prevent="send"
        ></textarea>
        <div class="composer-actions">
          <div>
            <select
              v-if="pending && !attachments.length"
              v-model="delivery"
              class="delivery-select"
              aria-label="消息处理方式"
            >
              <option value="followup">排队下一轮</option>
              <option value="steer">补充当前运行 · 沿用原授权</option>
            </select>
            <input
              ref="fileInput"
              type="file"
              multiple
              hidden
              @change="upload"
            /><button type="button" class="quiet" @click="fileInput?.click()">
              ＋ 添加文件</button
            ><button v-if="speech" type="button" class="quiet" @click="dictate">
              {{ recording ? "结束语音" : "语音输入" }}
            </button>
          </div>
          <button
            v-if="pending"
            type="button"
            class="danger-outline"
            @click="stop"
          >
            停止运行</button
          ><button
            class="primary send-button"
            :disabled="
              sending ||
              state.status.configured === false ||
              (!input.trim() && !attachments.length)
            "
          >
            发送 ↑
          </button>
        </div>
      </form>
      <div class="composer-note">
        Enter 发送 · Shift + Enter 换行<span>{{
          mode === "research"
            ? "调研模式 · 项目只读"
            : mode === "coding"
              ? "编码模式 · 指定项目可写"
              : "助理模式"
        }}</span>
      </div>
    </div>
  </div>
</template>
