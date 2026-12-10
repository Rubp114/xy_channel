// 云端定时任务列表的本地镜像：{workspace_root}/cron-jobs.json
//
// 定时任务迁移云端托管后，设备上行 CronQuery action=list 事件的 payload.ans
// 即为云端全量任务列表；cron-query-handler 不再回查 gateway cron.list，改为
// 把 ans 全量落盘到 ~/.openclaw/workspace/cron-jobs.json（每次收到覆盖）。
//
// 消费方：对话场景下模型在 update/remove/run 前读取本文件（或调用
// cron-reporter 的 action=list）选取正确的 jobId。

import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

/** 镜像文件路径：~/.openclaw/workspace/cron-jobs.json（每次现算，不缓存）。 */
export function getCronJobsMirrorPath(): string {
  return path.join(os.homedir(), ".openclaw", "workspace", "cron-jobs.json");
}

export interface CronJobsMirrorWriteResult {
  ok: boolean;
  path: string;
  /** ans.jobs 为数组时给出任务数，否则 null。 */
  jobs: number | null;
  error?: string;
}

/**
 * 把上行 ans 全量写入镜像文件（覆盖写；目录缺失自动创建）。
 * ans 缺失（undefined/null）时不落盘，返回 ok:false —— 保留旧镜像内容。
 */
export async function writeCronJobsMirror(
  ans: unknown,
  filePath: string = getCronJobsMirrorPath(),
): Promise<CronJobsMirrorWriteResult> {
  if (ans === undefined || ans === null) {
    return { ok: false, path: filePath, jobs: null, error: "missing ans in uplink payload" };
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, JSON.stringify(ans, null, 2), "utf-8");
  const jobs = Array.isArray((ans as { jobs?: unknown[] })?.jobs)
    ? (ans as { jobs: unknown[] }).jobs.length
    : null;
  return { ok: true, path: filePath, jobs };
}
