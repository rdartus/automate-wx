import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_MEMORY_RECYCLE_RATIO,
  evaluateMemoryPressure,
  formatMemoryLogData,
  parseStatKeyBytes,
  readContainerMemorySnapshot,
} from "../src/memory.js";

function makeMockFs(files: Record<string, string>) {
  return async (filePath: string): Promise<string> => {
    if (filePath in files) {
      return files[filePath];
    }
    const err = new Error(`ENOENT: ${filePath}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  };
}

describe("container memory monitor", () => {
  it("parses memory.stat keys cleanly", () => {
    const stat = "anon 1000\ninactive_file 524288\nactive_file 1024\n";
    assert.equal(parseStatKeyBytes(stat, "inactive_file"), 524288);
    assert.equal(parseStatKeyBytes(stat, "missing_key"), 0);
  });

  it("reads cgroup v2 snapshot and subtracts inactive_file cache", async () => {
    const limit = 4 * 1024 * 1024 * 1024; // 4 GiB
    const used = 3 * 1024 * 1024 * 1024; // 3 GiB
    const inactive = 512 * 1024 * 1024; // 512 MiB
    const snap = await readContainerMemorySnapshot({
      readFileFn: makeMockFs({
        "/sys/fs/cgroup/memory.current": `${used}\n`,
        "/sys/fs/cgroup/memory.max": `${limit}\n`,
        "/sys/fs/cgroup/memory.stat": `anon 123\ninactive_file ${inactive}\n`,
      }),
    });

    assert.ok(snap);
    assert.equal(snap.source, "cgroup-v2");
    assert.equal(snap.usedBytes, used);
    assert.equal(snap.workingSetBytes, used - inactive);
    assert.equal(snap.limitBytes, limit);
    assert.equal(snap.ratio, (used - inactive) / limit);

    const logData = formatMemoryLogData(snap);
    assert.equal(logData.memory_used_mb, 3072);
    assert.equal(logData.memory_working_set_mb, 2560);
    assert.equal(logData.memory_limit_mb, 4096);
    assert.equal(logData.memory_ratio, 0.625);
    assert.deepEqual(formatMemoryLogData(null), {});
  });

  it("returns null for unlimited cgroup v2 ('max')", async () => {
    const snap = await readContainerMemorySnapshot({
      readFileFn: makeMockFs({
        "/sys/fs/cgroup/memory.current": "1048576\n",
        "/sys/fs/cgroup/memory.max": "max\n",
      }),
    });
    assert.equal(snap, null);
  });

  it("falls back to cgroup v1 and ignores huge sentinel limits", async () => {
    const limit = 2 * 1024 * 1024 * 1024;
    const used = 1600 * 1024 * 1024;
    const inactive = 100 * 1024 * 1024;
    const snap = await readContainerMemorySnapshot({
      readFileFn: makeMockFs({
        "/sys/fs/cgroup/memory/memory.usage_in_bytes": `${used}\n`,
        "/sys/fs/cgroup/memory/memory.limit_in_bytes": `${limit}\n`,
        "/sys/fs/cgroup/memory/memory.stat": `total_inactive_file ${inactive}\n`,
      }),
    });
    assert.ok(snap);
    assert.equal(snap.source, "cgroup-v1");
    assert.equal(snap.workingSetBytes, used - inactive);

    const unlimited = await readContainerMemorySnapshot({
      readFileFn: makeMockFs({
        "/sys/fs/cgroup/memory/memory.usage_in_bytes": "1048576\n",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
      }),
    });
    assert.equal(unlimited, null);
  });

  it("evaluates ratio and byte pressure thresholds cleanly", async () => {
    assert.equal(DEFAULT_MEMORY_RECYCLE_RATIO, 0.7);
    const snap = {
      usedBytes: 3000,
      workingSetBytes: 2800,
      limitBytes: 4000,
      ratio: 0.7,
      source: "cgroup-v2" as const,
    };

    const hitRatio = await evaluateMemoryPressure({}, snap);
    assert.equal(hitRatio.shouldRecycle, true);
    assert.equal(hitRatio.reason, "ratio");

    const belowRatio = await evaluateMemoryPressure({ maxRatio: 0.8 }, snap);
    assert.equal(belowRatio.shouldRecycle, false);

    const disabledRatio = await evaluateMemoryPressure({ maxRatio: 0 }, snap);
    assert.equal(disabledRatio.shouldRecycle, false);

    const hitBytes = await evaluateMemoryPressure(
      { maxRatio: 0, maxBytes: 2500 },
      snap,
    );
    assert.equal(hitBytes.shouldRecycle, true);
    assert.equal(hitBytes.reason, "bytes");

    const noSnap = await evaluateMemoryPressure({}, null);
    assert.equal(noSnap.shouldRecycle, false);
    assert.equal(noSnap.snapshot, null);
  });
});
