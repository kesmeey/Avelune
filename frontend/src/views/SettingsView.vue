<script setup lang="ts">
import { ref, onMounted } from "vue";
import { api, post } from "../api";
import { state, report } from "../state";
const settings = ref<any>();
const providers = ref("[]"),
  providerKeys = ref<Record<string, string>>({});
const providerIds = ref<string[]>([]),
  domains = ref("");
const transport = ref("rpc");
const command = ref(""),
  args = ref(""),
  thinking = ref("minimal"),
  models = ref(""),
  key = ref("");
const backend = ref("docker"),
  image = ref("node:24-bookworm-slim"),
  network = ref("none");
const saved = ref(false),
  busy = ref(false);
const health = ref<any>();
const checkingHealth = ref(false);
const persona = ref<any>({
  name: "Avelune",
  tone: "warm_efficient",
  greeting: "你好，有什么我可以帮你推进的？",
  proactiveEnabled: false,
  briefTime: "08:30",
  watchIntervalMinutes: 30,
  notesDir: "",
});
const rssFeedsText = ref("");
const personaSaved = ref(false);
const savingPersona = ref(false);
const backupPassphrase = ref("");
const exportingBackup = ref(false);

async function checkHealth() {
  checkingHealth.value = true;
  try {
    health.value = await api("/api/health-diagnostics");
  } catch (error) {
    report(error);
  } finally {
    checkingHealth.value = false;
  }
}

async function loadPersona() {
  try {
    const data = await api("/api/persona");
    persona.value = { ...persona.value, ...data };
    rssFeedsText.value = (data.rssFeeds ?? [])
      .map((f: any) => [f.url, f.topic, f.sourceName].filter(Boolean).join(" | "))
      .join("\n");
  } catch {
    /* Optional */
  }
}

async function savePersona() {
  savingPersona.value = true;
  personaSaved.value = false;
  try {
    const rssFeeds = rssFeedsText.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [url, topic, sourceName] = line.split("|").map((s) => s.trim());
        return { url, ...(topic ? { topic } : {}), ...(sourceName ? { sourceName } : {}) };
      })
      .filter((f) => /^https?:\/\//i.test(f.url));
    persona.value = await api("/api/persona", {
      method: "PATCH",
      body: JSON.stringify({ ...persona.value, rssFeeds }),
    });
    personaSaved.value = true;
  } catch (error) {
    report(error);
  } finally {
    savingPersona.value = false;
  }
}

async function exportBackup() {
  exportingBackup.value = true;
  try {
    const { bundle } = await post("/api/backup/export", {
      passphrase: backupPassphrase.value || undefined,
    });
    const blob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `avelune-backup-${new Date().toISOString().slice(0, 10)}.avelune-backup.json`;
    a.click();
    URL.revokeObjectURL(url);
    backupPassphrase.value = "";
  } catch (error) {
    report(error);
  } finally {
    exportingBackup.value = false;
  }
}
async function load() {
  try {
    settings.value = await api("/api/settings");
    command.value = settings.value.pi.command;
    args.value = JSON.stringify(settings.value.pi.args, null, 2);
    thinking.value = settings.value.pi.thinking;
    transport.value = settings.value.pi.transport ?? "json";
    models.value = JSON.stringify(settings.value.models, null, 2);
    providers.value = JSON.stringify(
      settings.value.providers?.map(
        ({ credentialConfigured, ...provider }: any) => provider,
      ) ?? [],
      null,
      2,
    );
    providerIds.value =
      settings.value.providers?.map((provider: any) => provider.id) ?? [];
    domains.value = (settings.value.sandbox.allowedDomains ?? []).join(", ");
    backend.value = "docker";
    image.value = settings.value.sandbox.image ?? image.value;
    network.value = settings.value.sandbox.network ?? "none";
  } catch (error) {
    report(error);
  }
}
async function save() {
  busy.value = true;
  saved.value = false;
  try {
    settings.value = await api("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({
        pi: {
          command: command.value,
          args: JSON.parse(args.value),
          thinking: thinking.value,
          transport: transport.value,
        },
        models: JSON.parse(models.value),
        tavilyKey: key.value,
        providers: JSON.parse(providers.value),
        providerKeys: providerKeys.value,
        sandbox: {
          backend: backend.value,
          image: image.value,
          network: network.value,
          allowedDomains: domains.value
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        },
      }),
    });
    key.value = "";
    providerKeys.value = {};
    providerIds.value =
      settings.value.providers?.map((provider: any) => provider.id) ?? [];
    models.value = JSON.stringify(settings.value.models, null, 2);
    state.status = await api("/api/status");
    saved.value = true;
  } catch (error) {
    report(error);
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  await Promise.all([load(), checkHealth(), loadPersona()]);
});
</script>

<template>
  <main class="page settings-page">
    <div class="page-heading">
      <div>
        <span class="eyebrow">本地配置</span>
        <h1>设置</h1>
        <p>配置推理内核、模型和命令执行环境。</p>
      </div>
      <span v-if="saved" class="success-text">已保存</span>
    </div>
    <section class="settings-card" id="diagnostics" style="margin-bottom: 16px">
      <div style="display: flex; justify-content: space-between; align-items: center">
        <h2>系统健康自检</h2>
        <button type="button" :disabled="checkingHealth" @click="checkHealth">
          {{ checkingHealth ? "检测中…" : "重新检测" }}
        </button>
      </div>
      <div v-if="health" style="margin-top: 10px">
        <dl>
          <template v-for="(item, keyName) in health.checks" :key="keyName">
            <dt>{{ item.ok ? "🟢" : "🔴" }} {{ item.label }}</dt>
            <dd>
              {{ item.detail }}
              <span v-if="item.hint" class="muted small" style="display: block">{{ item.hint }}</span>
            </dd>
          </template>
        </dl>
      </div>
    </section>

    <section class="settings-card" style="margin-bottom: 16px">
      <div style="display: flex; justify-content: space-between; align-items: center">
        <h2>个人助理人设与主动早报</h2>
        <span v-if="personaSaved" class="success-text">人设已保存</span>
      </div>
      <label>助手称呼<input v-model="persona.name" placeholder="Avelune" /></label>
      <label
        >交流语气<select v-model="persona.tone">
          <option value="warm_efficient">温暖高效（推荐）</option>
          <option value="concise_pro">干练专业</option>
          <option value="friendly_companion">轻松伙伴</option>
        </select></label
      >
      <label>主动问候语<input v-model="persona.greeting" /></label>
      <label style="display: flex; align-items: center; gap: 8px; flex-direction: row">
        <input v-model="persona.proactiveEnabled" type="checkbox" style="width: auto" />
        开启后台主动巡检（自动扫描关注项与定时发送每日早报）
      </label>
      <div style="display: flex; gap: 12px">
        <label style="flex: 1">每日早报时间<input v-model="persona.briefTime" placeholder="08:30" /></label>
        <label style="flex: 1">关注巡检间隔（分钟）<input v-model.number="persona.watchIntervalMinutes" type="number" min="5" max="1440" /></label>
      </div>
      <label
        >本地 Markdown / Obsidian 笔记目录<input
          v-model="persona.notesDir"
          placeholder="例如 D:\Notes\Obsidian"
      /></label>
      <label
        >早报与关注 RSS 源（每行一条：URL | 主题 | 来源名）<textarea
          v-model="rssFeedsText"
          rows="3"
          class="mono"
          placeholder="https://example.com/rss.xml | AI | TechBlog"
        ></textarea>
      </label>
      <button type="button" class="primary" :disabled="savingPersona" @click="savePersona">
        {{ savingPersona ? "保存中…" : "保存人设与主动配置" }}
      </button>
    </section>

    <section class="settings-card" style="margin-bottom: 16px">
      <h2>个人数据一键加密备份</h2>
      <p class="muted small">
        打包导出所有记忆、偏好、待确认候选、主动关注项、早报历史与人设配置。填写口令将使用 AES-256-GCM 加密。
      </p>
      <label
        >加密口令（可选，留空为明文 JSON）<input
          v-model="backupPassphrase"
          type="password"
          autocomplete="new-password"
          placeholder="输入用于解密的口令"
      /></label>
      <button type="button" :disabled="exportingBackup" @click="exportBackup">
        {{ exportingBackup ? "导出中…" : "导出个人备份 (.avelune-backup.json)" }}
      </button>
    </section>

    <form v-if="settings" class="stack-form" @submit.prevent="save">
      <section class="settings-card">
        <h2>pi 推理内核</h2>
        <label
          >通信方式<select v-model="transport">
            <option value="rpc">双向 RPC</option>
            <option value="json">单次 JSON</option>
          </select></label
        >
        <p class="muted">使用已安装的 pi CLI，或 Node 与 CLI 文件路径。</p>
        <label
          >执行命令<input
            v-model="command"
            required
            placeholder="node 或 pi 可执行文件完整路径" /></label
        ><label
          >参数数组<textarea
            v-model="args"
            rows="4"
            class="mono"
            required
          ></textarea></label
        ><label
          >思考级别<select v-model="thinking">
            <option value="off">off</option>
            <option value="minimal">minimal</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
          </select></label
        >
      </section>
      <section class="settings-card">
        <h2>模型</h2>
        <label
          >别名与模型标识<textarea
            v-model="models"
            rows="5"
            class="mono"
            required
          ></textarea>
        </label>
        <label
          >模型服务配置<textarea
            v-model="providers"
            rows="9"
            class="mono"
            placeholder='[{"id":"provider","api":"openai-completions","baseUrl":"https://服务地址/v1","models":[{"id":"模型名"}]}]'
          ></textarea>
        </label>
        <label v-for="id in providerIds" :key="id"
          >{{ id }} API key<input
            v-model="providerKeys[id]"
            type="password"
            autocomplete="new-password"
            placeholder="留空保留已有凭据"
        /></label>
        <p class="muted small">
          新增服务保存后可填写密钥。密钥由主服务加密保存，pi
          使用每轮运行凭证通过模型代理访问。费用预算需要填写模型价格。
        </p>
        <span class="badge">{{
          settings.modelReady
            ? "模型通道已配置"
            : "等待模型配置，其他管理功能可使用"
        }}</span>
      </section>
      <section class="settings-card">
        <h2>执行环境</h2>
        <label
          >后端<select v-model="backend">
            <option value="docker">Docker 隔离</option>
          </select></label
        ><template v-if="backend === 'docker'"
          ><label>容器镜像<input v-model="image" required /></label
          ><label
            >网络<select v-model="network">
              <option value="none">关闭容器网络</option>
              <option value="restricted">命令无网络，网页仅允许指定域名</option>
              <option value="bridge">允许命令访问容器桥接网络</option>
            </select></label
          >
          <label v-if="network === 'restricted'"
            >网页允许域名<input
              v-model="domains"
              placeholder="docs.example.com, *.example.org"
          /></label>
          <p class="muted small">
            模型与扩展使用应用构建的受管镜像，始终通过受限通道访问主服务。上方镜像用于独立
            shell 命令。项目挂载权限由任务模式控制。
          </p></template
        >
        <p v-else class="muted small">
          编码与助理命令继承宿主账户权限。调研与验收的命令执行需要隔离后端。
        </p>
      </section>
      <section class="settings-card">
        <h2>网页搜索</h2>
        <label
          >Tavily API key<input
            v-model="key"
            type="password"
            autocomplete="new-password"
            placeholder="填写新值时更新"
        /></label>
      </section>
      <section class="settings-card">
        <h2>数据位置</h2>
        <dl>
          <dt>工作目录</dt>
          <dd>{{ settings.workspace }}</dd>
          <dt>SQLite</dt>
          <dd>{{ settings.database }}</dd>
        </dl>
      </section>
      <button class="primary settings-save" :disabled="busy">
        {{ busy ? "保存中…" : "保存设置" }}
      </button>
    </form>
  </main>
</template>
