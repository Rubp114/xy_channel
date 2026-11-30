import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HeartbeatManager } from "../src/transport/heartbeat.js";

vi.mock("../src/utils/logger.js", () => ({
  logger: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

function mockWs() {
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    ping: vi.fn(),
    on: vi.fn(),
    terminate: vi.fn(),
  } as unknown as WebSocket;
}

const config = { interval: 30_000, timeout: 10_000, message: "hb" };

describe("时钟跳变探测（快照冻结/恢复）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("长冻结（525s,gap>40s):判定死链,立即 onTimeout 重连", async () => {
    const ws = mockWs();
    const onTimeout = vi.fn();
    const mgr = new HeartbeatManager(ws, config, onTimeout, "test");
    mgr.start();

    // 模拟快照冻结:墙钟前跳 525s,单调时钟不跳 → 探测器 1s tick 内发现
    vi.setSystemTime(Date.now() + 525_000);
    await vi.advanceTimersByTimeAsync(1_100);

    expect(onTimeout).toHaveBeenCalledTimes(1);
    mgr.stop();
  });

  it("微冻结（~12s,gap<40s):探测分支 —— 不杀连接,立即发心跳探测", async () => {
    const ws = mockWs();
    const onTimeout = vi.fn();
    const mgr = new HeartbeatManager(ws, config, onTimeout, "test");
    mgr.start();

    // 跳变 ~12s(> 5s 阈值),但距上次 pong 仅 ~13s(< interval+timeout=40s 容忍度)
    vi.setSystemTime(Date.now() + 12_000);
    await vi.advanceTimersByTimeAsync(1_100);

    expect(onTimeout).not.toHaveBeenCalled();
    // 探测分支立即发一次心跳(应用层消息 + 协议 ping),并重新武装 timeout 兜底
    expect(ws.send).toHaveBeenCalledWith("hb");
    expect(ws.ping).toHaveBeenCalledTimes(1);
    mgr.stop();
  });

  it("墙钟波动低于 5s 阈值:不判定为快照恢复,无任何动作", async () => {
    const ws = mockWs();
    const onTimeout = vi.fn();
    const mgr = new HeartbeatManager(ws, config, onTimeout, "test");
    mgr.start();

    vi.setSystemTime(Date.now() + 2_000);
    await vi.advanceTimersByTimeAsync(1_100);

    expect(onTimeout).not.toHaveBeenCalled();
    expect(ws.ping).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
    mgr.stop();
  });
});
