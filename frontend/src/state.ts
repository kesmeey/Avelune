import { reactive } from "vue";
import { api, post, ApiError } from "./api";

export const state = reactive({
  status: {} as any,
  conversations: [] as any[],
  activeId: "",
  messages: [] as any[],
  streams: {} as Record<
    string,
    { text: string; tools: any[]; conversationId?: string }
  >,
  requests: {} as Record<string, string>,
  connected: false,
  authenticated: true,
  error: "",
  revision: 0,
});
let events: EventSource | undefined;
let lastSequence = 0;
let eventEpoch = "";
function reconcileEpoch(status: any) {
  if (status.eventEpoch && status.eventEpoch !== eventEpoch) {
    eventEpoch = status.eventEpoch;
    lastSequence = 0;
    state.streams = {};
  }
}

function indexRequests(messages: any[]): void {
  for (const message of messages)
    if (message.meta?.requestId)
      state.requests[message.meta.requestId] =
        message.conversationId ?? state.activeId;
}

export function report(error: unknown): void {
  if (error instanceof ApiError && error.status === 401)
    state.authenticated = false;
  state.error = error instanceof Error ? error.message : String(error);
}

export async function refreshConversations(): Promise<void> {
  const data = await api("/api/conversations");
  state.conversations = data.conversations;
  state.activeId = data.activeId;
}

export async function selectConversation(id: string): Promise<void> {
  const data = await post(
    "/api/conversations/" + encodeURIComponent(id) + "/select",
  );
  state.activeId = id;
  state.messages = data.messages;
  indexRequests(data.messages);
}

export async function newConversation(): Promise<void> {
  const data = await post("/api/conversations", { title: "新对话" });
  await refreshConversations();
  state.messages = [];
  state.activeId = data.conversation.id;
}

function upsert(message: any): void {
  const id = message.conversationId ?? "default";
  if (id !== state.activeId) return;
  const existing = state.messages.find((item) => item.id === message.id);
  if (existing) Object.assign(existing, message);
  else state.messages.push(message);
}

export async function connect(): Promise<void> {
  try {
    const token = new URLSearchParams(location.search).get("token");
    if (token) {
      await post("/api/login", { token });
      history.replaceState(null, "", location.pathname + location.hash);
    }
    state.status = await api("/api/status");
    reconcileEpoch(state.status);
    state.authenticated = true;
    await refreshConversations();
    state.messages = (
      await api("/api/conversations/" + state.activeId + "/messages")
    ).messages;
    indexRequests(state.messages);
    events?.close();
    events = new EventSource("/api/events");
    events.onopen = () => {
      state.connected = true;
      void (async () => {
        state.status = await api("/api/status");
        reconcileEpoch(state.status);
        const conversationId = state.activeId,
          data = await api(
            "/api/conversations/" + conversationId + "/messages",
          );
        if (state.activeId === conversationId) {
          state.messages = data.messages;
          indexRequests(data.messages);
        }
        for (const message of data.messages)
          if (message.role === "assistant" && message.meta?.requestId)
            delete state.streams[message.meta.requestId];
      })().catch(report);
    };
    events.onerror = () => {
      state.connected = false;
    };
    for (const type of [
      "status",
      "busy",
      "user",
      "delta",
      "tool_start",
      "tool_end",
      "done",
      "notification",
      "delegations",
      "reset",
      "question",
      "question_answered",
      "run_finished",
      "grant_changed",
      "memory_changed",
    ])
      events.addEventListener(type, (event) => {
        const sequence = Number((event as MessageEvent).lastEventId);
        if (sequence && sequence <= lastSequence) return;
        if (sequence) lastSequence = sequence;
        const data = JSON.parse((event as MessageEvent).data);
        if (type === "status") Object.assign(state.status, data);
        if (type === "busy")
          Object.assign(state.status, {
            busy: data.activeRuns?.length ?? (data.busy ? 1 : 0),
            activeRuns: data.activeRuns ?? [],
            requestId: data.requestId,
          });
        if (type === "user" || type === "notification") {
          upsert(data);
          if (data.meta?.requestId)
            state.requests[data.meta.requestId] =
              data.conversationId ?? "default";
        }
        const requestId = data.requestId as string;
        if (["delta", "tool_start", "tool_end"].includes(type) && requestId) {
          const stream = (state.streams[requestId] ??= {
            text: "",
            tools: [],
            conversationId: state.requests[requestId],
          });
          if (type === "delta") stream.text += data.text;
          if (type === "tool_start") stream.tools.push(data);
          if (type === "tool_end") {
            const tool = stream.tools.find((tool) => tool.id === data.id);
            if (tool) Object.assign(tool, data, { ended: true });
          }
        }
        if (type === "done") {
          upsert(data);
          delete state.streams[data.meta?.requestId];
          refreshConversations().catch(report);
        }
        if (
          [
            "done",
            "delegations",
            "notification",
            "question",
            "question_answered",
            "run_finished",
            "grant_changed",
            "memory_changed",
          ].includes(type)
        )
          state.revision++;
      });
    state.error = "";
  } catch (error) {
    report(error);
  }
}
