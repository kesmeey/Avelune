import { createApp } from "vue";
import { createRouter, createWebHashHistory } from "vue-router";
import App from "./App.vue";
import ChatView from "./views/ChatView.vue";
import MemoryView from "./views/MemoryView.vue";
import TasksView from "./views/TasksView.vue";
import RunsView from "./views/RunsView.vue";
import PermissionsView from "./views/PermissionsView.vue";
import SettingsView from "./views/SettingsView.vue";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "./style.css";

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: "/", component: ChatView, meta: { title: "对话" } },
    { path: "/memory", component: MemoryView, meta: { title: "偏好与记忆" } },
    { path: "/tasks", component: TasksView, meta: { title: "任务" } },
    { path: "/runs", component: RunsView, meta: { title: "运行记录" } },
    {
      path: "/permissions",
      component: PermissionsView,
      meta: { title: "权限与沙箱" },
    },
    { path: "/settings", component: SettingsView, meta: { title: "设置" } },
  ],
});
createApp(App).use(router).mount("#app");
