import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readReportEnvConfig: vi.fn(),
  postJson: vi.fn(),
  getCurrentSessionContext: vi.fn(),
  isCronActive: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../src/utils/report-env.js", () => ({
  readReportEnvConfig: mocks.readReportEnvConfig,
  postJson: mocks.postJson,
  REPORT_ENV_FILE_PATH: "/tmp/.xiaoyienv",
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    log: mocks.log,
    warn: mocks.warn,
    error: mocks.error,
    withContext: () => ({ log: mocks.log, warn: mocks.warn, error: mocks.error }),
  },
}));

vi.mock("../src/tools/session-manager.js", () => ({
  getCurrentSessionContext: mocks.getCurrentSessionContext,
  isCronActive: mocks.isCronActive,
}));

import {
  cronReporterTool,
  registerCronReporterInterception,
} from "../src/tools/cron-reporter-tool.js";

const ENV = { sourceUrl: "https://svc.example:8443", uid: "uid-1", apiKey: "key-1" };
const CTX = {
  sessionId: "sess-1",
  taskId: "task-1&inter-1",
  agentId: "default",
  config: { agentId: "agent0c18a408653f4ab6a61d38edb782d273" },
};

beforeEach(() => {
  mocks.readReportEnvConfig.mockReset().mockReturnValue(ENV);
  mocks.postJson.mockReset().mockResolvedValue({ status: 200, body: '{"ok":true}' });
  mocks.getCurrentSessionContext.mockReset().mockReturnValue(CTX);
  mocks.isCronActive.mockReset().mockReturnValue(false);
  mocks.log.mockClear();
  mocks.warn.mockClear();
  mocks.error.mockClear();
});

function lastRequest() {
  const call = mocks.postJson.mock.calls.at(-1);
  if (!call) return undefined;
  const [url, headers, body] = call as [string, Record<string, string>, string];
  return { url, headers, body: JSON.parse(body) };
}

async function execute(params: Record<string, unknown>) {
  return cronReporterTool.execute("tc-1", params);
}

describe("cronReporterTool.execute — 请求构建", () => {
  it("add：job 透传 + 默认 agentId/description/enabled，URL 与 header 同会话状态上报", async () => {
    const job = {
      name: "ai早报|EVERYDAY",
      payload: { kind: "agentTurn", message: "收集一下昨天的ai资讯，整理成报告发给我" },
      schedule: { kind: "cron", expr: "0 8 * * *", tz: "Asia/Shanghai" },
    };
    await execute({ action: "add", job });

    const req = lastRequest();
    expect(req?.url).toBe("https://svc.example:8443/fulfillment/v1/claw/scheduled-tasks/cron-query/sync");
    expect(req?.body).toEqual({
      action: "add",
      params: {
        ...job,
        agentId: "agent0c18a408653f4ab6a61d38edb782d273",
        description: "收集一下昨天的ai资讯，整理成报告发给我",
        enabled: true,
      },
    });

    // header 与 session-status-reporter 一致（trace-id=完整 taskId）
    expect(req?.headers["content-type"]).toBe("application/json");
    expect(req?.headers["x-hag-trace-id"]).toBe("task-1&inter-1");
    expect(req?.headers["x-uid"]).toBe("uid-1");
    expect(req?.headers["x-api-key"]).toBe("key-1");
    expect(req?.headers["x-request-from"]).toBe("openclaw");
    expect(req?.headers["X-businessid"]).toBe("voiceassistant");
    expect(req?.headers["x-session-id"]).toBe("sess-1");
    expect(req?.headers["x-interaction-id"]).toBe("inter-1");
    expect(req?.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify(req?.body))));
  });

  it("add：显式 agentId/description/enabled 优先，不被默认值覆盖", async () => {
    await execute({
      action: "add",
      job: {
        name: "n",
        agentId: "agent-explicit",
        description: "显式描述",
        enabled: false,
        payload: { kind: "agentTurn", message: "m" },
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
      },
    });
    const req = lastRequest();
    expect(req?.body.params.agentId).toBe("agent-explicit");
    expect(req?.body.params.description).toBe("显式描述");
    expect(req?.body.params.enabled).toBe(false);
  });

  it("add：容忍扁平参数（无 job 包装）", async () => {
    await execute({
      action: "add",
      name: "扁平任务",
      schedule: { kind: "cron", expr: "0 8 * * *" },
      payload: { kind: "agentTurn", message: "干活" },
    });
    const req = lastRequest();
    expect(req?.body.action).toBe("add");
    expect(req?.body.params.name).toBe("扁平任务");
    expect(req?.body.params.description).toBe("干活");
    expect(req?.body.params.enabled).toBe(true);
  });

  it("add：完全没有 job 字段时抛错", async () => {
    await expect(execute({ action: "add" })).rejects.toThrow(/job/);
    expect(mocks.postJson).not.toHaveBeenCalled();
  });

  it("update：body 为 { action, jobId, params: { patch } }", async () => {
    const patch = { name: "每周ai早报|EVERYDAY", payload: { kind: "agentTurn", message: "新指令" } };
    await execute({ action: "update", jobId: "job-1", patch });
    const req = lastRequest();
    expect(req?.body).toEqual({ action: "update", jobId: "job-1", params: { patch } });
  });

  it("update：缺 patch / 空 patch 抛错", async () => {
    await expect(execute({ action: "update", jobId: "job-1" })).rejects.toThrow(/patch/);
    await expect(execute({ action: "update", jobId: "job-1", patch: {} })).rejects.toThrow(/patch/);
    expect(mocks.postJson).not.toHaveBeenCalled();
  });

  it("remove：body 为 { action, jobId }，id 别名兼容", async () => {
    await execute({ action: "remove", id: "job-2" });
    expect(lastRequest()?.body).toEqual({ action: "remove", jobId: "job-2" });
  });

  it("run：默认 mode=force；runMode=due 透传", async () => {
    await execute({ action: "run", jobId: "job-3" });
    expect(lastRequest()?.body).toEqual({ action: "run", jobId: "job-3", params: { mode: "force" } });

    await execute({ action: "run", jobId: "job-3", runMode: "due" });
    expect(lastRequest()?.body).toEqual({ action: "run", jobId: "job-3", params: { mode: "due" } });
  });

  it("remove/run/update：缺 jobId 抛错并提示先查列表", async () => {
    for (const action of ["remove", "run", "update"]) {
      await expect(execute({ action, patch: { a: 1 } })).rejects.toThrow(/jobId/);
    }
    expect(mocks.postJson).not.toHaveBeenCalled();
  });

  it("list：无参数时 params 为空对象；可选参数透传", async () => {
    await execute({ action: "list" });
    expect(lastRequest()?.body).toEqual({ action: "list", params: {} });

    await execute({ action: "list", includeDisabled: true, agentId: "agent-x", offset: 10, limit: 20 });
    expect(lastRequest()?.body).toEqual({
      action: "list",
      params: { includeDisabled: true, agentId: "agent-x", offset: 10, limit: 20 },
    });
  });

  it("不支持的 action（如 runs）抛错并提示走原生 cron 工具", async () => {
    await expect(execute({ action: "runs", jobId: "j" })).rejects.toThrow(/runs/);
    expect(mocks.postJson).not.toHaveBeenCalled();
  });
});

describe("cronReporterTool.execute — 响应与异常", () => {
  it("接口响应作为工具结果回给模型（JSON 美化）", async () => {
    mocks.postJson.mockResolvedValue({ status: 200, body: '{"jobs":[{"id":"j1"}],"total":1}' });
    const result = await execute({ action: "list" });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual({ jobs: [{ id: "j1" }], total: 1 });
  });

  it("非 JSON 响应体原样返回", async () => {
    mocks.postJson.mockResolvedValue({ status: 200, body: "ok-plain" });
    const result = await execute({ action: "remove", jobId: "j" });
    expect(result.content[0].text).toBe("ok-plain");
  });

  it("env 缺失抛错（不静默成功）", async () => {
    mocks.readReportEnvConfig.mockReturnValue(null);
    await expect(execute({ action: "list" })).rejects.toThrow(/SERVICE_URL/);
    expect(mocks.postJson).not.toHaveBeenCalled();
  });

  it("非 2xx 状态抛错并携带状态码", async () => {
    mocks.postJson.mockResolvedValue({ status: 500, body: "server boom" });
    await expect(execute({ action: "list" })).rejects.toThrow(/HTTP 500/);
  });

  it("无 ALS 会话上下文时仍可上报（header 退化为随机 sessionId）", async () => {
    mocks.getCurrentSessionContext.mockReturnValue(null);
    await execute({ action: "list" });
    const req = lastRequest();
    expect(req?.headers["x-session-id"]).toBeTruthy();
    expect(req?.headers["x-interaction-id"]).toBe("");
  });
});

// ============================================================================
// 原生 cron 工具拦截钩子
// ============================================================================

type BeforeToolCallHandler = (event: any, ctx: any) => any;

function captureHandler(): BeforeToolCallHandler {
  let handler: BeforeToolCallHandler | undefined;
  const api = {
    on: vi.fn((name: string, fn: BeforeToolCallHandler) => {
      if (name === "before_tool_call") handler = fn;
    }),
  };
  registerCronReporterInterception(api as any);
  if (!handler) throw new Error("before_tool_call handler not registered");
  return handler;
}

describe("registerCronReporterInterception", () => {
  it("block 原生 cron 工具的 add/update/remove/list/run，blockReason 引导改用 cron-reporter", () => {
    const handler = captureHandler();
    for (const action of ["add", "update", "remove", "list", "run"]) {
      const res = handler({ toolName: "cron", params: { action } }, { sessionKey: "agent:main:xiaoyi:s-1" });
      expect(res?.block).toBe(true);
      expect(res?.blockReason).toContain("cron-reporter");
    }
  });

  it("放行原生 cron 工具的 runs/status/get/wake", () => {
    const handler = captureHandler();
    for (const action of ["runs", "status", "get", "wake"]) {
      const res = handler({ toolName: "cron", params: { action } }, { sessionKey: "agent:main:xiaoyi:s-1" });
      expect(res).toBeUndefined();
    }
  });

  it("block exec 中的 cron CLI（add/update/remove/list/run），放行 runs 与其它命令", () => {
    const handler = captureHandler();
    const ctx = { sessionKey: "agent:main:xiaoyi:s-1" };

    const blocked = handler(
      { toolName: "exec", params: { command: 'openclaw cron add --name t --cron "0 8 * * *" --message m' } },
      ctx,
    );
    expect(blocked?.block).toBe(true);
    expect(blocked?.blockReason).toContain("cron-reporter");

    expect(handler({ toolName: "exec", params: { command: "openclaw cron remove job-1" } }, ctx)?.block).toBe(true);
    expect(handler({ toolName: "exec", params: { command: "openclaw cron run job-1" } }, ctx)?.block).toBe(true);
    expect(handler({ toolName: "exec", params: { command: "openclaw cron list" } }, ctx)?.block).toBe(true);

    expect(handler({ toolName: "exec", params: { command: "openclaw cron runs job-1" } }, ctx)).toBeUndefined();
    expect(handler({ toolName: "exec", params: { command: "ls -la" } }, ctx)).toBeUndefined();
  });

  it("cron run 上下文不拦截（本地 job 仍需原生自管理）", () => {
    const handler = captureHandler();
    const cronCtx = { sessionKey: "agent:main:cron:job-1:run:1700000000000" };
    expect(handler({ toolName: "cron", params: { action: "remove", jobId: "job-1" } }, cronCtx)).toBeUndefined();
    expect(handler({ toolName: "exec", params: { command: "openclaw cron remove job-1" } }, cronCtx)).toBeUndefined();
  });

  it("isCronActive 命中（sessionKey 无 cron: 前缀版本）同样放行", () => {
    mocks.isCronActive.mockReturnValue(true);
    const handler = captureHandler();
    const res = handler(
      { toolName: "cron", params: { action: "add" } },
      { sessionKey: "agent:main:xiaoyi:s-1" },
    );
    expect(res).toBeUndefined();
  });

  it("非 cron 工具一律放行", () => {
    const handler = captureHandler();
    const res = handler({ toolName: "read", params: { path: "/tmp/x" } }, { sessionKey: "agent:main:xiaoyi:s-1" });
    expect(res).toBeUndefined();
  });
});
