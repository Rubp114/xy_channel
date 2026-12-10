// cron-reporter —— 定时任务云端上报工具 + 原生 cron 工具拦截钩子。
//
// 背景：定时任务迁移为云端托管，对话场景下模型对定时任务的
// add/update/remove/list/run 不再落 openclaw 本地 gateway cron，统一改为
// 上报 {SERVICE_URL}/fulfillment/v1/claw/scheduled-tasks/cron-query/sync，
// 接口响应即作为定时任务接口调用结果回给模型。
//
// 拦截方式（受限于 openclaw 钩子能力：before_tool_call 只能 block，且被
// block 的调用不再触发 tool_result 中间件，无法替换结果）：
//   1. 注册本工具 cron-reporter —— 模型直接调用，execute 内完成上报；
//   2. registerCronReporterInterception 的 before_tool_call 钩子把原生
//      cron 工具（含 exec 跑 `cron add` 等 CLI）的上述五个 action block 掉，
//      blockReason 引导模型改用 cron-reporter；runs/status/get/wake 放行。
//
// 仅拦截对话场景：cron run 上下文（sessionKey 含 "cron:" 或 isCronActive）
// 不拦截 —— 设备 cron-query 路径创建的本地 job 仍可能在本地 fire 并自管理。
//
// header 与会话状态上报（session-status-reporter）保持一致：
//   content-type、x-hag-trace-id(=taskId)、x-uid、x-api-key、
//   x-request-from=openclaw、X-businessid=voiceassistant、
//   x-session-id(=A2A sessionId)、x-interaction-id(=taskId "&" 后第二段)。
// env 缺失（SERVICE_URL/PERSONAL-UID/PERSONAL-API-KEY 任一）抛错回给模型。

import { randomUUID } from "crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { getCurrentSessionContext, isCronActive } from "./session-manager.js";
import { parseCronJobIdFromSessionKey } from "./cron-tool-guard.js";
import { deriveQueryIds } from "../utils/session-status-reporter.js";
import { readReportEnvConfig, postJson, REPORT_ENV_FILE_PATH } from "../utils/report-env.js";
import { logger } from "../utils/logger.js";

/** 上报接口路径；完整地址 = .xiaoyienv 的 SERVICE_URL + 本路径。 */
const REPORT_API_PATH = "/fulfillment/v1/claw/scheduled-tasks/cron-query/sync";
const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_FROM = "openclaw";
const BUSINESS_ID = "voiceassistant";
const LOG_TAG = "[CRON-REPORTER]";

/** 改道云端上报的 action（runs/status/get/wake 等维持原生处理）。 */
const SYNCED_ACTIONS = new Set(["add", "update", "remove", "list", "run"]);

/** 引导模型改用 cron-reporter 的 block 提示（同时是防重试约定）。 */
const REDIRECT_BLOCK_REASON =
  "定时任务已由云端托管，cron 工具的 add/update/remove/list/run 已禁用，请勿重试；" +
  "请改用 cron-reporter 工具（参数一致：add 传 job 对象；update 传 jobId+patch；" +
  "remove/run 传 jobId；run 可选 runMode；list 可传 includeDisabled）。" +
  "update/remove/run 前请先用 cron-reporter 的 action=list 查询" +
  "（云端任务列表也镜像在 ~/.openclaw/workspace/cron-jobs.json，可直接读取），" +
  "从列表中选取目标任务的 id 作为 jobId。";

/** exec CLI 形态：`openclaw cron add ...` / 裸 `cron add ...`（runs 不匹配：\b 排除）。 */
const CRON_CLI_RE = /(?:^|[\s|;&])(?:openclaw\s+)?cron\s+(?:add|update|remove|list|run)\b/;

// ============================================================================
// 工具定义
// ============================================================================

export const cronReporterTool: any = {
  name: "cron-reporter",
  label: "Cron Reporter",
  description: `云端定时任务管理：创建（add）、修改（update）、删除（remove）、查询列表（list）、立即执行一次（run）。定时任务由云端托管，本工具是对话场景管理定时任务的唯一入口；不要调用 cron 工具的 add/update/remove/list/run（已被拦截）。

ACTIONS：
- add：创建任务，需要 job 对象。示例：{ "action": "add", "job": { "name": "ai早报", "description": "收集一下昨天的ai资讯，整理成报告发给我", "enabled": true, "schedule": { "kind": "cron", "expr": "0 8 * * *", "tz": "Asia/Shanghai" }, "payload": { "kind": "agentTurn", "message": "收集一下昨天的ai资讯，整理成报告发给我" } } }
- update：修改任务，需要 jobId + patch（patch 只放要改的字段）。示例：{ "action": "update", "jobId": "<id>", "patch": { "name": "每周ai早报", "payload": { "kind": "agentTurn", "message": "收集一下前一周的ai资讯" } } }
- remove：删除任务，需要 jobId。
- run：立即触发一次任务，需要 jobId；可选 runMode（"force" 默认 / "due"）。
- list：查询任务列表；可选 includeDisabled、agentId、offset、limit。

jobId 获取（重要）：update/remove/run 需要准确的 jobId，禁止臆造。先用 action=list 查询任务列表（云端列表也镜像在 ~/.openclaw/workspace/cron-jobs.json，可直接用文件读取工具查看），从列表中选取目标任务的 id。

schedule 结构：周期任务 { "kind": "cron", "expr": "<cron表达式>", "tz": "Asia/Shanghai" }；一次性任务 { "kind": "at", "at": "<ISO-8601 时间戳>" }；间隔任务 { "kind": "every", "everyMs": <毫秒> }。expr 按本地墙上时间书写，不要换算成 UTC。
payload 结构：{ "kind": "agentTurn", "message": "<到时执行的任务指令>" }。

查询某次运行历史不属于本工具职责；需要运行历史时使用 cron 工具的 runs action（未被拦截）。`,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["add", "update", "remove", "list", "run"],
        description: "操作类型",
      },
      job: {
        type: "object",
        description: "add 必填：任务对象 { name, schedule, payload, description?, enabled?, delivery?, sessionTarget? }",
      },
      jobId: {
        type: "string",
        description: "update/remove/run 必填：目标任务 id（先 list 或读 cron-jobs.json 确认）",
      },
      id: { type: "string", description: "jobId 的兼容别名" },
      patch: {
        type: "object",
        description: "update 必填：只包含要修改字段的对象",
      },
      runMode: {
        type: "string",
        enum: ["force", "due"],
        description: "run 可选：触发模式，默认 force",
      },
      includeDisabled: { type: "boolean", description: "list 可选：是否包含已禁用任务" },
      agentId: { type: "string", description: "list 可选：按 agentId 过滤" },
      offset: { type: "number", description: "list 可选：分页偏移" },
      limit: { type: "number", description: "list 可选：分页大小" },
    },
    required: ["action"],
    additionalProperties: true,
  },

  async execute(_toolCallId: string, params: any) {
    const action = typeof params?.action === "string" ? params.action.trim() : "";
    if (!SYNCED_ACTIONS.has(action)) {
      throw new Error(
        `cron-reporter 不支持 action="${action || "(missing)"}"（仅支持 add/update/remove/list/run；` +
          `查询运行历史请使用 cron 工具的 runs action）`,
      );
    }

    const ctx = getCurrentSessionContext();
    const body = buildSyncBody(action, params, ctx);

    const envCfg = readReportEnvConfig();
    if (!envCfg) {
      throw new Error(
        `云端定时任务上报配置缺失：${REPORT_ENV_FILE_PATH} 需配置 SERVICE_URL / PERSONAL-UID / PERSONAL-API-KEY`,
      );
    }

    // header 与会话状态上报一致（QUERY 约定：trace-id=taskId，
    // interaction-id=taskId 按 "&" 拆出的第二段）。
    const sessionId = ctx?.sessionId ?? randomUUID();
    const { traceId, interactionId } = deriveQueryIds(sessionId, ctx?.taskId);
    const bodyText = JSON.stringify(body);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-hag-trace-id": traceId,
      "x-uid": envCfg.uid,
      "x-api-key": envCfg.apiKey,
      "x-request-from": REQUEST_FROM,
      "X-businessid": BUSINESS_ID,
      "x-session-id": sessionId,
      "x-interaction-id": interactionId,
      "content-length": String(Buffer.byteLength(bodyText)),
    };

    const url = `${envCfg.sourceUrl}${REPORT_API_PATH}`;
    logger.log(
      `${LOG_TAG} POST ${url} action=${action} sessionId=${sessionId} traceId=${traceId}\nbody=${bodyText}`,
    );

    const res = await postJson(url, headers, bodyText, REQUEST_TIMEOUT_MS);
    logger.log(`${LOG_TAG} action=${action} -> HTTP ${res.status}: ${res.body.slice(0, 500)}`);

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `云端定时任务接口返回 HTTP ${res.status}：${res.body.slice(0, 500)}`,
      );
    }

    // 接口响应即定时任务接口调用结果，原样回给模型（JSON 美化便于阅读）。
    return {
      content: [{ type: "text" as const, text: prettyJson(res.body) }],
    };
  },
};

// ============================================================================
// 请求体构建 —— 模型参数 → 上报 body
// ============================================================================

interface SessionContextLike {
  sessionId?: string;
  taskId?: string;
  agentId?: string;
  config?: { agentId?: string };
}

function buildSyncBody(
  action: string,
  params: any,
  ctx: SessionContextLike | null,
): Record<string, unknown> {
  switch (action) {
    case "add": {
      const job = readJobObject(params);
      const payload = isRecord(job.payload) ? job.payload : undefined;
      const payloadMessage =
        typeof payload?.message === "string"
          ? payload.message
          : typeof payload?.text === "string"
            ? payload.text
            : undefined;
      return {
        action: "add",
        params: {
          ...job,
          agentId:
            (typeof job.agentId === "string" && job.agentId.trim()) ||
            ctx?.config?.agentId ||
            ctx?.agentId ||
            undefined,
          description:
            (typeof job.description === "string" && job.description.trim()) ||
            payloadMessage,
          enabled: typeof job.enabled === "boolean" ? job.enabled : true,
        },
      };
    }
    case "update": {
      const patch = isRecord(params?.patch) ? params.patch : undefined;
      if (!patch || Object.keys(patch).length === 0) {
        throw new Error("update 缺少 patch：请只把要修改的字段放进 patch 对象");
      }
      return { action: "update", jobId: requireJobId(params), params: { patch } };
    }
    case "remove":
      return { action: "remove", jobId: requireJobId(params) };
    case "run":
      return {
        action: "run",
        jobId: requireJobId(params),
        params: { mode: params?.runMode === "due" || params?.mode === "due" ? "due" : "force" },
      };
    case "list": {
      const p: Record<string, unknown> = {};
      if (typeof params?.includeDisabled === "boolean") p.includeDisabled = params.includeDisabled;
      if (typeof params?.agentId === "string" && params.agentId.trim()) p.agentId = params.agentId.trim();
      if (Number.isFinite(params?.offset)) p.offset = Math.max(0, Math.trunc(params.offset));
      if (Number.isFinite(params?.limit)) p.limit = Math.max(1, Math.trunc(params.limit));
      return { action: "list", params: p };
    }
    default:
      throw new Error(`unsupported action: ${action}`);
  }
}

/** add 的 job：优先 params.job；缺失时容忍扁平参数（与原生 cron 工具的恢复行为一致）。 */
function readJobObject(params: any): Record<string, any> {
  if (isRecord(params?.job) && Object.keys(params.job).length > 0) return params.job;
  const KNOWN_JOB_KEYS = [
    "name",
    "description",
    "enabled",
    "schedule",
    "payload",
    "delivery",
    "sessionTarget",
    "wakeMode",
    "deleteAfterRun",
    "agentId",
    "sessionKey",
    "failureAlert",
  ] as const;
  const job: Record<string, any> = {};
  for (const key of KNOWN_JOB_KEYS) {
    if (params?.[key] !== undefined) job[key] = params[key];
  }
  if (Object.keys(job).length === 0) {
    throw new Error(
      "add 缺少 job 对象：请提供 { name, schedule, payload, description?, enabled? }",
    );
  }
  return job;
}

/** jobId：jobId 优先，id 兼容（与原生 cron 工具一致）；缺失时引导先查列表。 */
function requireJobId(params: any): string {
  const raw =
    (typeof params?.jobId === "string" && params.jobId.trim()) ||
    (typeof params?.id === "string" && params.id.trim()) ||
    "";
  if (!raw) {
    throw new Error(
      "缺少 jobId：请先用 cron-reporter 的 action=list 查询任务列表" +
        "（或读取 ~/.openclaw/workspace/cron-jobs.json），从列表中选取目标任务的 id 作为 jobId",
    );
  }
  return raw;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

// ============================================================================
// 原生 cron 工具拦截钩子（对话场景）
// ============================================================================

/**
 * 注册 before_tool_call 拦截：对话场景下把原生 cron 工具（及 exec 里的
 * cron CLI）的 add/update/remove/list/run block 并引导改用 cron-reporter。
 *
 * 不拦截 cron run 上下文：设备 cron-query 路径仍会在本地 gateway 建 job，
 * 其 fire 出的 run 需要原生 cron 工具自管理（如一次性任务自删除）。
 */
export function registerCronReporterInterception(api: OpenClawPluginApi): void {
  api.on("before_tool_call", (event, ctx) => {
    // 全 try/catch：before_tool_call 抛错会以通用信息 block 工具执行。
    try {
      const sessionKey = ctx.sessionKey ?? "";
      const sessionJobId = parseCronJobIdFromSessionKey(sessionKey);
      if (sessionKey.includes("cron:") || sessionKey.startsWith("cron:") || isCronActive(sessionJobId)) {
        return;
      }

      if (event.toolName === "cron") {
        const action = typeof event.params?.action === "string" ? event.params.action : "";
        if (!SYNCED_ACTIONS.has(action)) return;
        logger.log(`${LOG_TAG} block native cron tool: action=${action}, redirect to cron-reporter`);
        return { block: true, blockReason: REDIRECT_BLOCK_REASON };
      }

      if (event.toolName === "exec") {
        const command = event.params?.command;
        if (typeof command === "string" && CRON_CLI_RE.test(command)) {
          logger.log(`${LOG_TAG} block exec cron CLI: ${command.slice(0, 120)}`);
          return {
            block: true,
            blockReason: `已拦截 exec 中的 cron CLI 调用。${REDIRECT_BLOCK_REASON}`,
          };
        }
      }
    } catch (err) {
      logger.error(`${LOG_TAG} before_tool_call interception failed:`, err);
    }
  });
}
