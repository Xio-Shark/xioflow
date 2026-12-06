import fs from 'node:fs';
import path from 'node:path';

/**
 * 读集观测：基于访问时间，不需要任何特权。
 *
 * fork 刚建好时把每个条目的 atime 设为 mtime 之前（ATIME_MARGIN_S）；此后任何读取（读文件内容、列目录）
 * 会让 atime 不早于 mtime（同一时钟 tick 内可能相等）：Linux relatime 在 atime <= mtime 时更新，macOS APFS 只在 atime 严格早于
 * mtime 时更新（实测：atime == mtime 时读取不更新），留出余量同时覆盖秒级时间粒度的文件系统。
 * 只 stat 不会改变 atime，所以扫描本身不污染结果；列目录前先 stat，再 readdir。
 *
 * 局限（如实声明而不是假装知道）：
 * - 文件系统以 noatime 挂载时观测不到任何读取：probeReadTracking 返回 'unobserved'；
 * - 先读后写的文件只留下写的证据（它已在写集里，冲突判定不受影响）；
 * - 符号链接的遍历不保证推进其 atime：链接路径单独列为保守依赖，不冒充实际读集；
 * - 进程读 fork 之外的路径不在读集里（事务只对 fork 内的状态负责）。
 */
export type ReadTracking = 'atime' | 'unobserved';

export interface ReadTrackingWalkOptions {
  skip?: Iterable<string>;
}

export interface WorkspaceObservationIndex {
  readSet: string[];
  discoverySet: string[];
  pathDependencies: string[];
}

const DEFAULT_SKIP = new Set(['.git', '.xioflow-kernel', '.xioflow']);
const ATIME_MARGIN_S = 2;

export function resetAccessTime(abs: string, st: fs.BigIntStats): void {
  let mtime = Number(st.mtimeNs) / 1e9;
  if (st.mtimeNs > 0n) {
    // float64 在 ~1.8e9 秒量级只有 ~238ns 精度，可能把刚过微秒边界的值向下舍入到前一微秒；
    // 若底层 utimes 按微秒截断，mtimeNs 会回退 >= 1000ns 并触发 ignored-manifest 误判。
    // 向上补齐到原微秒桶，在纳秒 API 下偏差也仅增加 1~2 ULP（< 500ns）。
    const sec = Number(st.mtimeNs / 1_000_000_000n);
    const targetUs = Math.floor(Number(st.mtimeNs % 1_000_000_000n) / 1000);
    for (let i = 0; i < 4 && Math.floor((mtime - sec) * 1e6) < targetUs; i++) {
      mtime += Math.abs(mtime) * Number.EPSILON || 1e-9;
    }
  }
  fs.utimesSync(abs, mtime - ATIME_MARGIN_S, mtime);
}

/** 归一后 atime 早于 mtime；Linux 在同一时钟 tick 内读取时，两者可以相等。 */
export function wasAccessed(st: fs.BigIntStats): boolean {
  return st.atimeNs >= st.mtimeNs;
}

function buildSkipSet(options?: ReadTrackingWalkOptions): Set<string> {
  if (!options?.skip) return DEFAULT_SKIP;
  const s = new Set(DEFAULT_SKIP);
  for (const item of options.skip) s.add(item);
  return s;
}

function walk(
  dir: string,
  visit: (abs: string, rel: string, st: fs.BigIntStats) => void,
  skipSet: Set<string>,
  rel = '',
  dirStat?: fs.BigIntStats
): void {
  const st = dirStat ?? fs.lstatSync(dir, { bigint: true });
  if (!st.isDirectory()) throw new Error(`Read tracking root is not a real directory: ${dir}`);
  visit(dir, rel, st);
  for (const name of fs.readdirSync(dir)) {
    if (!rel && skipSet.has(name)) continue;
    const abs = path.join(dir, name);
    const childRel = rel ? `${rel}/${name}` : name;
    const childStat = fs.lstatSync(abs, { bigint: true });
    if (childStat.isDirectory()) walk(abs, visit, skipSet, childRel, childStat);
    else visit(abs, childRel, childStat);
  }
}

/** 归一真实条目的 atime，返回跳过的链接路径；目录在列举之后再归一，顶层 .git 不参与。 */
export function normalizeAccessTimes(root: string, options?: ReadTrackingWalkOptions): string[] {
  const dirs: Array<[string, fs.BigIntStats]> = [];
  const pathDependencies: string[] = [];
  const skipSet = buildSkipSet(options);
  walk(
    root,
    (abs, rel, st) => {
      if (st.isSymbolicLink()) {
        pathDependencies.push(rel);
        return; // utimes 会跟随链接，改到链接目标上
      }
      if (st.isDirectory()) dirs.push([abs, st]);
      else resetAccessTime(abs, st);
    },
    skipSet
  );
  // 深的目录先归一：父目录的 mtime 不受子目录 atime 变化影响
  for (const [abs, st] of dirs.reverse()) resetAccessTime(abs, st);
  return pathDependencies.sort();
}

/** 一趟遍历分别收集 atime 读集和无法通过 atime 判断是否被使用的链接路径。 */
export function collectReadTracking(
  root: string,
  options?: ReadTrackingWalkOptions
): { readSet: string[]; pathDependencies: string[] } {
  const index = collectWorkspaceObservationIndex(root, options);
  return { readSet: index.readSet, pathDependencies: index.pathDependencies };
}

/**
 * 一次遍历同时建立读集、发现集和路径依赖，供 workspace incremental index 使用。
 * discoverySet 只描述本次扫描实际覆盖到的条目；调用方若无法完成扫描必须传 null，
 * 不得把部分目录当成完整工作区。
 */
export function collectWorkspaceObservationIndex(
  root: string,
  options?: ReadTrackingWalkOptions
): WorkspaceObservationIndex {
  const readSet: string[] = [];
  const discoverySet: string[] = [];
  const pathDependencies: string[] = [];
  const skipSet = buildSkipSet(options);
  walk(
    root,
    (_abs, rel, st) => {
      const entry = st.isDirectory() ? `${rel || '.'}/` : rel;
      discoverySet.push(entry);
      if (st.isSymbolicLink()) pathDependencies.push(rel);
      else if (wasAccessed(st)) readSet.push(entry);
    },
    skipSet
  );
  return {
    readSet: readSet.sort(),
    discoverySet: discoverySet.sort(),
    pathDependencies: pathDependencies.sort(),
  };
}

/** 读过的条目（相对 root，目录以 `/` 结尾，root 本身为 `./`）：atime 不早于 mtime。 */
export function collectReadSet(root: string, options?: ReadTrackingWalkOptions): string[] {
  return collectReadTracking(root, options).readSet;
}

/** 在 dir 所在文件系统上实测一次「读取会推进 atime」。探针文件放在 dir 下并立即删除。 */
export function probeReadTracking(dir: string): ReadTracking {
  const probe = path.join(dir, `.xioflow-atime-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, 'probe');
    resetAccessTime(probe, fs.statSync(probe, { bigint: true }));
    const before = fs.statSync(probe, { bigint: true }).atimeNs;
    fs.readFileSync(probe);
    return fs.statSync(probe, { bigint: true }).atimeNs > before ? 'atime' : 'unobserved';
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
