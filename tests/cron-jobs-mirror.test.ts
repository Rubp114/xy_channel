import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getCronJobsMirrorPath, writeCronJobsMirror } from "../src/utils/cron-jobs-mirror.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cron-jobs-mirror-"));
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

function mirrorPath(): string {
  return path.join(tmpDir, "nested", "cron-jobs.json");
}

describe("writeCronJobsMirror", () => {
  it("把 ans 全量落盘（目录自动创建），返回 jobs 计数", async () => {
    const ans = { jobs: [{ id: "j1" }, { id: "j2" }], total: 2, hasMore: false };
    const result = await writeCronJobsMirror(ans, mirrorPath());

    expect(result).toEqual({ ok: true, path: mirrorPath(), jobs: 2 });
    const onDisk = JSON.parse(await fsp.readFile(mirrorPath(), "utf-8"));
    expect(onDisk).toEqual(ans);
  });

  it("每次收到覆盖原内容", async () => {
    await writeCronJobsMirror({ jobs: [{ id: "old" }] }, mirrorPath());
    const next = { jobs: [{ id: "new" }, { id: "new2" }], extra: { a: 1 } };
    const result = await writeCronJobsMirror(next, mirrorPath());

    expect(result.ok).toBe(true);
    expect(JSON.parse(await fsp.readFile(mirrorPath(), "utf-8"))).toEqual(next);
  });

  it("ans.jobs 非数组时 jobs 为 null，仍正常落盘", async () => {
    const ans = { anything: "else" };
    const result = await writeCronJobsMirror(ans, mirrorPath());

    expect(result).toEqual({ ok: true, path: mirrorPath(), jobs: null });
    expect(JSON.parse(await fsp.readFile(mirrorPath(), "utf-8"))).toEqual(ans);
  });

  it("ans 缺失（undefined/null）不落盘，返回 ok:false 且保留旧文件", async () => {
    const missing = await writeCronJobsMirror(undefined, mirrorPath());
    expect(missing.ok).toBe(false);
    expect(missing.error).toMatch(/ans/);
    await expect(fsp.access(mirrorPath())).rejects.toThrow();

    await writeCronJobsMirror({ jobs: [{ id: "keep" }] }, mirrorPath());
    const skipped = await writeCronJobsMirror(null, mirrorPath());
    expect(skipped.ok).toBe(false);
    expect(JSON.parse(await fsp.readFile(mirrorPath(), "utf-8"))).toEqual({ jobs: [{ id: "keep" }] });
  });
});

describe("getCronJobsMirrorPath", () => {
  it("指向 ~/.openclaw/workspace/cron-jobs.json", () => {
    expect(getCronJobsMirrorPath()).toBe(
      path.join(os.homedir(), ".openclaw", "workspace", "cron-jobs.json"),
    );
  });
});
