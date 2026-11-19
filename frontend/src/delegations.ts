import { api, post } from "./api.ts";
const activeDelegationStates = new Set([
  "queued",
  "starting",
  "running",
  "needs_attention",
]);
const terminalDelegationStates = new Set([
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "closed",
]);
const delegationLabels = new Map([
  ["queued", "排队中"],
  ["starting", "启动中"],
  ["running", "运行中"],
  ["needs_attention", "需要关注"],
  ["completed", "CA 执行结束"],
  ["failed", "执行失败"],
  ["timed_out", "已超时"],
  ["cancelled", "已取消"],
  ["closed", "资源已关闭"],
]);
const deliveryLabels = new Map([
  ["preparing", "准备交付环境中"],
  ["prepared", "交付环境已准备"],
  ["changes_ready", "变更已就绪，待验收/回写"],
  ["applying", "回写原项目中"],
  ["applied", "已回写，待原目标复验"],
  ["verified", "原目标复验通过，待清理"],
  ["cleaned", "原目标复验通过，已清理"],
  ["blocked", "交付受阻，需要处理"],
  ["rolled_back", "已回滚，未完成交付"],
  ["partial", "部分回写，未完成交付"],
  ["failed", "交付失败"],
]);
function delegationDelivery(job: any) {
  return job.delivery &&
    typeof job.delivery === "object" &&
    !Array.isArray(job.delivery)
    ? job.delivery
    : null;
}
function canIntegrateDelegation(job: any) {
  const delivery = delegationDelivery(job);
  return (
    job.status === "completed" &&
    !!job.notifiedAt &&
    !!delivery &&
    delivery.state !== "cleaned"
  );
}
function delegationNeedsAttention(job: any) {
  return (
    job.deliveryHold === true ||
    job.status === "needs_attention" ||
    canIntegrateDelegation(job) ||
    ["blocked", "rolled_back", "partial", "failed"].includes(
      delegationDelivery(job)?.state,
    )
  );
}
function delegationOutstanding(job: any) {
  return (
    delegationNeedsAttention(job) ||
    !terminalDelegationStates.has(job.status) ||
    (job.status === "completed" && !job.notifiedAt)
  );
}
function delegationState(job: any) {
  const delivery = delegationDelivery(job);
  let label =
    delegationLabels.get(job.status) ||
    "未知状态（" + String(job.status || "未提供") + "）";
  if (delegationNeedsAttention(job))
    return {
      label:
        label + " · 需处理" + (job.deliveryHold === true ? "（交付挂起）" : ""),
      tone: "attention",
    };
  if (job.status === "completed") {
    if (job.direct && job.reviewStatus === "passed")
      return { label: label + " · 原项目验收通过", tone: "finished" };
    if (delivery?.state === "cleaned")
      return { label: label + " · 已交付", tone: "finished" };
    if (delivery?.state === "verified")
      return { label: label + " · 原目标复验通过", tone: "finished" };
    return {
      label: label + (job.notifiedAt ? " · 交付未确认" : " · 验收/交付中"),
      tone: job.notifiedAt ? "" : "active",
    };
  }
  return {
    label,
    tone: activeDelegationStates.has(job.status)
      ? "active"
      : ["failed", "timed_out"].includes(job.status)
        ? "error"
        : "",
  };
}
function delegationDeliveryText(job: any) {
  const delivery = delegationDelivery(job);
  const identity = delivery?.identity || job.projectIdentity || {};
  const lines = [
    "目标路径：" +
      (identity.targetCwd || job.cwd || identity.targetRoot || "未提供"),
    "目标分支：" + (identity.targetBranch || "未提供 / 非 Git"),
    "执行路径：" + (job.executionCwd || delivery?.executionCwd || "未提供"),
  ];
  if (delivery) {
    const mode =
      delivery.mode === "git-worktree"
        ? "Git 隔离工作树"
        : delivery.mode === "in-place"
          ? "非 Git 备份后原地修改"
          : "模式未知";
    const updated =
      delivery.state === "rolled_back"
        ? "已回滚，不能确认交付"
        : delivery.state === "partial"
          ? "部分回写，需处理"
          : delivery.alreadyPresent === true
            ? "已包含本次变更"
            : delivery.targetUpdated === true
              ? "已回写"
              : "尚未确认回写/包含";
    const cleanup =
      delivery.mode === "in-place"
        ? (delivery.cleanupDone === true ? "清理已完成" : "清理未完成") +
          "（原地模式，无临时树）"
        : "临时树" + (delivery.cleanupDone === true ? "已清理" : "未清理");
    lines.push(
      "交付状态：" +
        (deliveryLabels.get(delivery.state) || "阶段未知，不能确认交付") +
        " · " +
        mode,
    );
    lines.push(
      "原项目：" +
        updated +
        " · 变更文件：" +
        (Array.isArray(delivery.changes) ? delivery.changes.length : "未知") +
        " · " +
        cleanup,
    );
    lines.push(
      ["committed", "pushed", "deployed"]
        .map((key, index) => {
          const label = ["提交", "推送", "部署"][index];
          return delivery[key] === false
            ? "未" + label
            : delivery[key] === true
              ? "已" + label + "（需核实授权）"
              : label + "未确认";
        })
        .join(" / "),
    );
    if (delivery.error)
      lines.push(
        "交付错误：" + String(delivery.error.message || delivery.error),
      );
    if (Array.isArray(delivery.conflicts) && delivery.conflicts.length)
      lines.push(
        "冲突项：" + delivery.conflicts.length + "；保留现场，不覆盖冲突",
      );
  } else if (job.direct) {
    lines.push("执行方式：直接在原项目执行");
    lines.push(
      "验收状态：" +
        (job.reviewStatus === "passed"
          ? "原项目验收通过"
          : "原项目验收尚未通过"),
    );
  } else {
    lines.push("交付状态：旧任务无交付记录，不能确认原项目已更新");
    lines.push("清理未确认 / 提交未确认 / 推送未确认 / 部署未确认");
  }
  if (job.status === "completed")
    lines.push("completed 仅表示 CA 执行结束；只有原目标复验通过才算已交付。");
  if (job.deliveryHold === true)
    lines.push("需处理：交付挂起；取消/关闭任务不会解除原项目占用。");
  return lines.join("\n");
}
export {
  delegationState,
  delegationDeliveryText,
  canIntegrateDelegation,
  delegationNeedsAttention,
  delegationOutstanding,
};

export async function retryDelivery(
  id: string,
  request = post,
  getStatus = api,
) {
  const status = await getStatus("/api/status");
  if (status.projectDelivery !== true)
    throw new Error("服务未加载自动交付版本");
  const receipt = await request(
    "/api/delegations/" + encodeURIComponent(id) + "/integrate",
    { manual: true },
    202,
  );
  if (receipt.ok !== true || !receipt.job)
    throw new Error("重试交付未收到有效回执");
  return receipt.job;
}
