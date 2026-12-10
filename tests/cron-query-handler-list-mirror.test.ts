import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  sendCommand: vi.fn(),
  writeCronJobsMirror: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  callGatewayTool: mocks.callGatewayTool,
}));

vi.mock("../src/formatter.js", () => ({
  sendCommand: mocks.sendCommand,
}));

vi.mock("../src/config.js", () => ({
  resolveXYConfig: vi.fn(() => ({ wsUrl: "ws://localhost:1" })),
}));

vi.mock("../src/utils/config-manager.js", () => ({
  configManager: { getPushId: vi.fn(() => undefined) },
}));

vi.mock("../src/utils/cron-push-map.js", () => ({
  setJobPushId: vi.fn(),
}));

vi.mock("../src/utils/cron-jobs-mirror.js", () => ({
  writeCronJobsMirror: mocks.writeCronJobsMirror,
  getCronJobsMirrorPath: () => "/tmp/workspace/cron-jobs.json",
}));

vi.mock("../src/utils/work-activity-reporter.js", () => ({
  reportWorkActivity: vi.fn(),
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    log: mocks.log,
    warn: mocks.warn,
    error: mocks.error,
    withContext: () => ({ log: mocks.log, warn: mocks.warn, error: mocks.error }),
  },
}));

import { handleCronQueryEvent } from "../src/cron-query-handler.js";

const CTX_BASE = { sessionId: "s-cronquery", taskId: "t-1", messageId: "m-1" };

beforeEach(() => {
  mocks.callGatewayTool.mockReset();
  mocks.sendCommand.mockReset().mockResolvedValue(undefined);
  mocks.writeCronJobsMirror.mockReset().mockResolvedValue({
    ok: true,
    path: "/tmp/workspace/cron-jobs.json",
    jobs: 2,
  });
  mocks.log.mockClear();
  mocks.warn.mockClear();
  mocks.error.mockClear();
});

describe("handleCronQueryEvent — action=list（云端镜像落盘，无回执）", () => {
  it("取上行 ans 全量落盘，不回查 gateway cron.list，也不回执", async () => {
    const ans = { jobs: [{ id: "j1" }, { id: "j2" }], total: 2, hasMore: false };
    await handleCronQueryEvent({ ...CTX_BASE, action: "list", ans }, {});

    expect(mocks.writeCronJobsMirror).toHaveBeenCalledTimes(1);
    expect(mocks.writeCronJobsMirror).toHaveBeenCalledWith(ans);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
    expect(mocks.sendCommand).not.toHaveBeenCalled();
  });

  it("上行缺 ans：镜像返回 ok:false 只记告警，仍不回查 gateway、不回执", async () => {
    mocks.writeCronJobsMirror.mockResolvedValue({
      ok: false,
      path: "/tmp/workspace/cron-jobs.json",
      jobs: null,
      error: "missing ans in uplink payload",
    });
    await handleCronQueryEvent({ ...CTX_BASE, action: "list" }, {});

    expect(mocks.writeCronJobsMirror).toHaveBeenCalledWith(undefined);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
    expect(mocks.sendCommand).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalled();
  });

  it("镜像写入抛异常：只记日志，不向上抛出、不回执", async () => {
    mocks.writeCronJobsMirror.mockRejectedValue(new Error("disk full"));
    await expect(
      handleCronQueryEvent({ ...CTX_BASE, action: "list", ans: { jobs: [] } }, {}),
    ).resolves.toBeUndefined();

    expect(mocks.sendCommand).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalled();
  });
});

describe("handleCronQueryEvent — 其余 action 维持原链路（仍有回执）", () => {
  it("runs 仍走本地日志 + gateway 合并并回执", async () => {
    mocks.callGatewayTool.mockResolvedValue({ entries: [] });
    await handleCronQueryEvent({ ...CTX_BASE, action: "runs", jobId: "j1", params: {} }, {});

    expect(mocks.callGatewayTool).toHaveBeenCalledWith(
      "cron.runs",
      expect.anything(),
      expect.objectContaining({ jobId: "j1", scope: "job" }),
    );
    const sent = mocks.sendCommand.mock.calls[0][0] as any;
    expect(sent.command.payload.action).toBe("runs");
    expect(sent.command.payload.status).toBe(true);
  });
});
