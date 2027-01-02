import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Default Kubernetes working-set ratio at which Chrome should be recycled
 * before risking a container OOMKill (e.g. ~2.8 GiB inside a 4 GiB pod).
 */
export const DEFAULT_MEMORY_RECYCLE_RATIO = 0.7;

const CGROUP_V1_UNLIMITED_BYTES = 2 ** 50; // ~1 PiB sentinel

export interface ContainerMemorySnapshot {
  usedBytes: number;
  workingSetBytes: number;
  limitBytes: number;
  ratio: number;
  source: "cgroup-v2" | "cgroup-v1";
}

export interface MemoryRecyclePolicy {
  /** Working-set / limit ratio in (0, 1] triggering a recycle (0 disables). Defaults to 0.7. */
  maxRatio?: number;
  /** Optional absolute working-set byte threshold triggering a recycle. */
  maxBytes?: number;
}

export interface MemoryRecycleDecision {
  shouldRecycle: boolean;
  reason?: "ratio" | "bytes";
  snapshot: ContainerMemorySnapshot | null;
}

export interface ReadMemorySnapshotOptions {
  cgroupRoot?: string;
  readFileFn?: (filePath: string) => Promise<string>;
}

/**
 * Extracts a numeric byte value for `key` from a Linux cgroup `memory.stat` file.
 */
export function parseStatKeyBytes(statContent: string, key: string): number {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}\\s+(\\d+)\\s*$`, "m").exec(statContent);
  if (!match?.[1]) {
    return 0;
  }
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Reads container memory usage from Linux cgroup v2 or v1, approximating
 * Kubernetes `working_set_bytes` by subtracting reclaimable inactive file cache.
 * Returns `null` when running without a cgroup memory limit or off Linux.
 */
export async function readContainerMemorySnapshot(
  options: ReadMemorySnapshotOptions = {},
): Promise<ContainerMemorySnapshot | null> {
  const cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
  const readFn = options.readFileFn ?? ((p: string) => readFile(p, "utf8"));

  // Try cgroup v2 first (modern Linux / Kubernetes)
  try {
    const [currentRaw, maxRaw] = await Promise.all([
      readFn(path.posix.join(cgroupRoot, "memory.current")),
      readFn(path.posix.join(cgroupRoot, "memory.max")),
    ]);
    const trimmedMax = maxRaw.trim();
    if (!trimmedMax || trimmedMax === "max") {
      return null;
    }
    const usedBytes = Number.parseInt(currentRaw.trim(), 10);
    const limitBytes = Number.parseInt(trimmedMax, 10);
    if (
      !Number.isFinite(usedBytes) ||
      usedBytes < 0 ||
      !Number.isFinite(limitBytes) ||
      limitBytes <= 0
    ) {
      return null;
    }

    const statRaw = await readFn(
      path.posix.join(cgroupRoot, "memory.stat"),
    ).catch(() => "");
    const inactiveFile = parseStatKeyBytes(statRaw, "inactive_file");
    const workingSetBytes = Math.max(0, usedBytes - inactiveFile);
    return {
      usedBytes,
      workingSetBytes,
      limitBytes,
      ratio: workingSetBytes / limitBytes,
      source: "cgroup-v2",
    };
  } catch {
    // Fall through to cgroup v1
  }

  // Fallback: cgroup v1
  try {
    const [usageRaw, limitRaw] = await Promise.all([
      readFn(path.posix.join(cgroupRoot, "memory/memory.usage_in_bytes")),
      readFn(path.posix.join(cgroupRoot, "memory/memory.limit_in_bytes")),
    ]);
    const usedBytes = Number.parseInt(usageRaw.trim(), 10);
    const limitBytes = Number.parseInt(limitRaw.trim(), 10);
    if (
      !Number.isFinite(usedBytes) ||
      usedBytes < 0 ||
      !Number.isFinite(limitBytes) ||
      limitBytes <= 0 ||
      limitBytes >= CGROUP_V1_UNLIMITED_BYTES
    ) {
      return null;
    }

    const statRaw = await readFn(
      path.posix.join(cgroupRoot, "memory/memory.stat"),
    ).catch(() => "");
    const inactiveFile = parseStatKeyBytes(statRaw, "total_inactive_file");
    const workingSetBytes = Math.max(0, usedBytes - inactiveFile);
    return {
      usedBytes,
      workingSetBytes,
      limitBytes,
      ratio: workingSetBytes / limitBytes,
      source: "cgroup-v1",
    };
  } catch {
    return null;
  }
}

/**
 * Evaluates whether Chrome should be recycled based on container memory pressure.
 */
export async function evaluateMemoryPressure(
  policy: MemoryRecyclePolicy = {},
  snapshotOrReader?:
    | ContainerMemorySnapshot
    | null
    | (() => Promise<ContainerMemorySnapshot | null>),
): Promise<MemoryRecycleDecision> {
  const snapshot =
    typeof snapshotOrReader === "function"
      ? await snapshotOrReader()
      : snapshotOrReader !== undefined
        ? snapshotOrReader
        : await readContainerMemorySnapshot();

  if (!snapshot) {
    return { shouldRecycle: false, snapshot: null };
  }

  if (
    policy.maxBytes !== undefined &&
    policy.maxBytes > 0 &&
    snapshot.workingSetBytes >= policy.maxBytes
  ) {
    return { shouldRecycle: true, reason: "bytes", snapshot };
  }

  const maxRatio = policy.maxRatio ?? DEFAULT_MEMORY_RECYCLE_RATIO;
  if (maxRatio > 0 && snapshot.ratio >= maxRatio) {
    return { shouldRecycle: true, reason: "ratio", snapshot };
  }

  return { shouldRecycle: false, snapshot };
}

/**
 * Formats a memory snapshot as structured log fields (MiB rounded to 1 decimal).
 */
export function formatMemoryLogData(
  snapshot: ContainerMemorySnapshot | null,
): Record<string, number> {
  if (!snapshot) {
    return {};
  }
  const toMb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
  return {
    memory_used_mb: toMb(snapshot.usedBytes),
    memory_working_set_mb: toMb(snapshot.workingSetBytes),
    memory_limit_mb: toMb(snapshot.limitBytes),
    memory_ratio: Math.round(snapshot.ratio * 1000) / 1000,
  };
}
