import { existsSync, readFileSync } from 'node:fs';
import {
  arch,
  cpus,
  freemem,
  homedir,
  hostname,
  loadavg,
  networkInterfaces,
  platform,
  totalmem,
  uptime,
  type CpuInfo,
  type NetworkInterfaceInfo,
} from 'node:os';
import { basename, join, posix, win32 } from 'node:path';
import { configDirectory as resolveConfigDirectory } from '../lib/server/rpc/identity';
import {
  FORGE_HARNESSES,
  type ForgeHarness,
  type MachineHeartbeatInput,
  type StorageVolumeInput,
  type WorkloadInput,
} from '../lib/shared/forge';
import { releaseVersion } from '../lib/shared/version';

export const HARNESS_DISPLAY_NAMES: Record<ForgeHarness, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  grok: 'Grok Build',
  muse: 'Muse',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
};

const PSEUDO_FS_NAMES = new Set([
  'tmpfs',
  'devtmpfs',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'devfs',
  'fdescfs',
  'squashfs',
  'erofs',
  'overlay',
  'autofs',
  'devpts',
  'mqueue',
  'hugetlbfs',
  'securityfs',
  'debugfs',
  'tracefs',
  'fusectl',
  'configfs',
  'pstore',
  'efivarfs',
  'bpf',
  'binfmt_misc',
  'ramfs',
  'nsfs',
  'rpc_pipefs',
  'none',
  'udev',
  'shm',
]);

const EXCLUDED_MOUNT_PREFIXES = [
  '/dev',
  '/proc',
  '/sys',
  '/run',
  '/snap',
  '/.vm',
  '/var/lib/systemd',
  '/var/lib/docker',
  '/var/lib/containerd',
  '/private/var/vm',
  '/System/Volumes/VM',
  '/System/Volumes/Preboot',
  '/System/Volumes/Update',
  '/System/Volumes/xarts',
  '/System/Volumes/iSCPreboot',
  '/System/Volumes/Hardware',
  '/System/Volumes/Recovery',
];

const DIAGNOSTIC_COMMS = new Set([
  'ps',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'awk',
  'gawk',
  'mawk',
  'sed',
  'pgrep',
  'pkill',
]);

const RUNTIME_WRAPPERS = new Set(['node', 'bun', 'deno', 'npx', 'bunx', 'tsx', 'ts-node', 'env', 'python', 'python3']);

const matchesMountPrefix = (mountPoint: string, prefix: string): boolean =>
  mountPoint === prefix || mountPoint.startsWith(`${prefix}/`);

const sanitizeSingleLine = (value: string, maxLength: number): string => {
  let out = '';
  for (let i = 0; i < value.length && out.length < maxLength; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += ' ';
    } else {
      out += value[i];
    }
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, maxLength);
};

export const computeCpuPercentDelta = (before: readonly CpuInfo[], after: readonly CpuInfo[]): number => {
  if (before.length === 0 || after.length === 0) return 0;

  let beforeIdle = 0;
  let beforeTotal = 0;
  for (const cpu of before) {
    const t = cpu.times;
    beforeIdle += t.idle;
    beforeTotal += t.user + t.nice + t.sys + t.idle + t.irq;
  }

  let afterIdle = 0;
  let afterTotal = 0;
  for (const cpu of after) {
    const t = cpu.times;
    afterIdle += t.idle;
    afterTotal += t.user + t.nice + t.sys + t.idle + t.irq;
  }

  const totalDelta = afterTotal - beforeTotal;
  const idleDelta = afterIdle - beforeIdle;
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return 0;

  const busyDelta = totalDelta - Math.max(0, idleDelta);
  const rawPercent = (busyDelta / totalDelta) * 100;
  if (!Number.isFinite(rawPercent)) return 0;
  const clamped = Math.min(100, Math.max(0, rawPercent));
  return Math.round(clamped * 10) / 10;
};

export const sampleCpuPercent = async (sampleMs = 200): Promise<number> => {
  const clampedMs = Math.min(5000, Math.max(50, Math.trunc(sampleMs)));
  const before = cpus();
  await Bun.sleep(clampedMs);
  const after = cpus();
  return computeCpuPercentDelta(before, after);
};

export interface MemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
}

export const parseProcMeminfo = (text: string): MemoryMetrics | null => {
  const matchKb = (key: string): number | null => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB\\b`, 'm').exec(text);
    if (!match) return null;
    const parsed = Number(match[1]);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };

  const totalKb = matchKb('MemTotal');
  if (totalKb === null || totalKb <= 0) return null;

  let availKb = matchKb('MemAvailable');
  if (availKb === null) {
    const freeKb = matchKb('MemFree');
    if (freeKb === null) return null;
    const buffersKb = matchKb('Buffers') ?? 0;
    const cachedKb = matchKb('Cached') ?? 0;
    availKb = freeKb + buffersKb + cachedKb;
  }

  const totalBytes = totalKb * 1024;
  const availableBytes = Math.max(0, Math.min(totalBytes, availKb * 1024));
  const usedBytes = Math.max(0, Math.min(totalBytes, totalBytes - availableBytes));
  return { totalBytes, usedBytes, availableBytes };
};

export const readMemoryMetrics = (): MemoryMetrics => {
  if (platform() === 'linux') {
    try {
      const parsed = parseProcMeminfo(readFileSync('/proc/meminfo', 'utf8'));
      if (parsed) return parsed;
    } catch {
      // Fall back to Node/Bun OS memory helpers.
    }
  }
  const totalBytes = Math.max(0, Math.trunc(totalmem()));
  const freeBytes = Math.max(0, Math.min(totalBytes, Math.trunc(freemem())));
  const usedBytes = Math.max(0, Math.min(totalBytes, totalBytes - freeBytes));
  return { totalBytes, usedBytes, availableBytes: freeBytes };
};

export const pickNonLoopbackIpv4 = (interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string | null => {
  let linkLocalFallback: string | null = null;
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      const family = entry.family as string | number;
      if (family !== 'IPv4' && family !== 4) continue;
      const address = entry.address?.trim();
      if (!address || address.startsWith('127.')) continue;
      if (!address.startsWith('169.254.')) return address;
      if (linkLocalFallback === null) linkLocalFallback = address;
    }
  }
  return linkLocalFallback;
};

const unescapeProcMountPath = (raw: string): string =>
  raw.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));

export const parseProcMounts = (text: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const mountPoint = unescapeProcMountPath(parts[1]);
    const fsType = parts[2].trim();
    if (mountPoint && fsType) map.set(mountPoint, fsType);
  }
  return map;
};

interface ParsedDfRow {
  deviceName: string;
  totalBlocks: number;
  usedBlocks: number;
  availBlocks: number;
  mountPoint: string;
  fsType: string;
}

const toStorageVolumeInput = (row: ParsedDfRow): StorageVolumeInput => {
  const totalBytes = Math.max(0, Math.trunc(row.totalBlocks) * 1024);
  const rawUsed = Math.max(0, Math.trunc(row.usedBlocks) * 1024);
  const usedBytes = totalBytes > 0 ? Math.min(rawUsed, totalBytes) : rawUsed;
  const availableBytes = Math.max(0, Math.trunc(row.availBlocks) * 1024);
  const fallbackFs = row.deviceName.startsWith('/') ? '' : row.deviceName;
  return {
    mountPoint: sanitizeSingleLine(row.mountPoint, 512),
    deviceName: sanitizeSingleLine(row.deviceName, 256),
    filesystem: sanitizeSingleLine(row.fsType || fallbackFs, 128),
    totalBytes,
    usedBytes,
    availableBytes,
  };
};

export const parseDfPosixOutput = (
  output: string,
  mountFsTypes?: ReadonlyMap<string, string>,
): StorageVolumeInput[] => {
  const rows: ParsedDfRow[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Filesystem\s+/i.test(line)) continue;
    const match = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+%|-)\s+(\/.*)$/.exec(line);
    if (!match) continue;
    const deviceName = match[1].trim();
    const totalBlocks = Number(match[2]);
    const usedBlocks = Number(match[3]);
    const availBlocks = Number(match[4]);
    const mountPoint = match[6].trim();
    if (!Number.isSafeInteger(totalBlocks) || !Number.isSafeInteger(usedBlocks) || !Number.isSafeInteger(availBlocks)) {
      continue;
    }
    const fsType = mountFsTypes?.get(mountPoint) ?? '';
    rows.push({ deviceName, totalBlocks, usedBlocks, availBlocks, mountPoint, fsType });
  }

  const rootRow = rows.find((row) => row.mountPoint === '/');
  const rootIsOverlay =
    rootRow !== undefined &&
    (rootRow.deviceName.toLowerCase() === 'overlay' || rootRow.fsType.toLowerCase() === 'overlay');

  const seenMounts = new Set<string>();
  const volumes: StorageVolumeInput[] = [];

  for (const row of rows) {
    if (seenMounts.has(row.mountPoint)) continue;

    const isRoot = row.mountPoint === '/';
    if (!isRoot) {
      if (row.totalBlocks <= 0) continue;
      const devLower = row.deviceName.toLowerCase();
      const fsLower = row.fsType.toLowerCase();
      if (PSEUDO_FS_NAMES.has(devLower) || PSEUDO_FS_NAMES.has(fsLower)) continue;
      if (/^map\s+/i.test(row.deviceName)) continue;
      if (/^\/dev\/loop\d+$/.test(row.deviceName)) continue;
      if (EXCLUDED_MOUNT_PREFIXES.some((prefix) => matchesMountPrefix(row.mountPoint, prefix))) continue;
      if (
        rootIsOverlay &&
        rootRow &&
        matchesMountPrefix(row.mountPoint, '/overlay') &&
        row.totalBlocks === rootRow.totalBlocks
      ) {
        continue;
      }
    }

    seenMounts.add(row.mountPoint);
    volumes.push(toStorageVolumeInput(row));
    if (volumes.length >= 256) break;
  }

  if (volumes.length === 0 && rootRow) {
    volumes.push(toStorageVolumeInput(rootRow));
  }

  return volumes;
};

export const collectStorageVolumes = (): StorageVolumeInput[] => {
  if (platform() === 'win32') return [];
  let mountFsTypes: Map<string, string> | undefined;
  if (platform() === 'linux') {
    try {
      mountFsTypes = parseProcMounts(readFileSync('/proc/mounts', 'utf8'));
    } catch {
      mountFsTypes = undefined;
    }
  }
  try {
    const proc = Bun.spawnSync(['df', '-kP'], { stdout: 'pipe', stderr: 'pipe' });
    if (proc.exitCode !== 0) return [];
    const output = new TextDecoder().decode(proc.stdout);
    return parseDfPosixOutput(output, mountFsTypes);
  } catch {
    return [];
  }
};

export interface HarnessDetectionOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  which?: (bin: string) => string | null;
  exists?: (targetPath: string) => boolean;
}

const splitEnvPaths = (value: string | undefined): string[] =>
  value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

export const detectInstalledHarnesses = (options: HarnessDetectionOptions = {}): ForgeHarness[] => {
  const plat = options.platform ?? platform();
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const which = options.which ?? ((bin: string) => Bun.which(bin));
  const exists =
    options.exists ??
    ((targetPath: string) => {
      try {
        return existsSync(targetPath);
      } catch {
        return false;
      }
    });

  const pathImpl = plat === 'win32' ? win32 : posix;
  const xdgConfig = env.XDG_CONFIG_HOME || pathImpl.join(home, '.config');
  const xdgData = env.XDG_DATA_HOME || pathImpl.join(home, '.local', 'share');
  const forgeConfigDir = resolveConfigDirectory(plat, env, home);
  const t3Root = env.FORGE_T3_DATA_DIR || env.T3_DATA_DIR || pathImpl.join(home, '.t3', 'userdata');

  const rules: Record<ForgeHarness, { bins: readonly string[]; paths: readonly string[] }> = {
    claude: {
      bins: ['claude'],
      paths: [
        ...splitEnvPaths(env.CLAUDE_CONFIG_DIR),
        pathImpl.join(home, '.claude'),
        pathImpl.join(xdgConfig, 'claude'),
      ],
    },
    codex: {
      bins: ['codex'],
      paths: [...splitEnvPaths(env.CODEX_HOME), pathImpl.join(home, '.codex')],
    },
    pi: {
      bins: ['pi'],
      paths: [...splitEnvPaths(env.PI_CODING_AGENT_DIR), pathImpl.join(home, '.pi', 'agent')],
    },
    grok: {
      bins: ['grok'],
      paths: [...splitEnvPaths(env.GROK_HOME), pathImpl.join(home, '.grok')],
    },
    muse: {
      bins: ['muse'],
      paths: [
        ...splitEnvPaths(env.MUSE_HOME),
        pathImpl.join(xdgData, 'muse'),
        ...(plat === 'win32'
          ? [
              ...(env.LOCALAPPDATA ? [pathImpl.join(env.LOCALAPPDATA, 'muse')] : []),
              ...(env.APPDATA ? [pathImpl.join(env.APPDATA, 'muse')] : []),
            ]
          : []),
      ],
    },
    cursor: {
      bins: ['cursor', 'cursor-agent'],
      paths: [
        pathImpl.join(home, '.cursor'),
        pathImpl.join(xdgConfig, 'Cursor'),
        pathImpl.join(home, 'Library', 'Application Support', 'Cursor'),
        pathImpl.join(forgeConfigDir, 'cursor-snapshot.json'),
      ],
    },
    antigravity: {
      bins: ['antigravity', 'agy'],
      paths: [
        ...splitEnvPaths(env.ANTIGRAVITY_HOME),
        pathImpl.join(home, '.gemini', 'antigravity'),
        pathImpl.join(home, '.gemini', 'antigravity-cli'),
        pathImpl.join(t3Root, 'providers', 'antigravity'),
      ],
    },
  };

  const detected: ForgeHarness[] = [];
  for (const harness of FORGE_HARNESSES) {
    const rule = rules[harness];
    const hasBin = rule.bins.some((bin) => {
      try {
        return Boolean(which(bin));
      } catch {
        return false;
      }
    });
    if (hasBin || rule.paths.some((candidate) => Boolean(candidate) && exists(candidate))) {
      detected.push(harness);
    }
  }
  return detected;
};

export const redactCommandSecrets = (command: string): string => {
  let clean = sanitizeSingleLine(command, 2048);
  clean = clean.replace(/frg_live_[A-Za-z0-9._-]+/g, 'frg_live_[REDACTED]');
  clean = clean.replace(/(Bearer\s+)(\S+)/gi, '$1[REDACTED]');
  clean = clean.replace(/(--(?:api-key|token|pairing-secret|password)|-k)(\s+|=)(\S+)/gi, '$1$2[REDACTED]');
  clean = clean.replace(/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)=)(\S+)/g, '$1[REDACTED]');
  return clean.slice(0, 1024);
};

const tokenizeCommandLine = (input: string): string[] => {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
};

const normalizedBaseName = (token: string): string => {
  const unslashed = token.replace(/\\/g, '/');
  return basename(unslashed)
    .toLowerCase()
    .replace(/\.exe$/, '');
};

const matchExactHarnessExecutable = (baseName: string): ForgeHarness | null => {
  switch (baseName) {
    case 'claude':
    case 'claude-code':
      return 'claude';
    case 'codex':
    case 'codex-cli':
      return 'codex';
    case 'pi':
    case 'pi-coding-agent':
      return 'pi';
    case 'grok':
    case 'grok-build':
      return 'grok';
    case 'muse':
    case 'muse-cli':
      return 'muse';
    case 'cursor':
    case 'cursor-agent':
      return 'cursor';
    case 'antigravity':
    case 'agy':
    case 'antigravity-acp':
      return 'antigravity';
    default:
      return null;
  }
};

const matchWrapperScriptToken = (scriptToken: string): ForgeHarness | null => {
  const lower = scriptToken.replace(/\\/g, '/').toLowerCase();
  const base = normalizedBaseName(scriptToken);
  const direct = matchExactHarnessExecutable(base);
  if (direct) return direct;
  if (
    lower.includes('@anthropic-ai/claude-code') ||
    lower.endsWith('/claude-code') ||
    lower.includes('/claude-code/')
  ) {
    return 'claude';
  }
  if (lower.includes('@openai/codex') || lower.endsWith('/codex-cli') || lower.includes('/codex-cli/')) {
    return 'codex';
  }
  if (lower.includes('@xai/grok') || lower.endsWith('/grok-build')) {
    return 'grok';
  }
  if (lower.includes('cursor.app/contents/macos/cursor')) {
    return 'cursor';
  }
  if (lower.endsWith('/pi-coding-agent') || lower.includes('/pi-coding-agent/')) {
    return 'pi';
  }
  return null;
};

const isForgeOwnProcess = (args: string): boolean => {
  if (
    /\b(?:forge|token-tracker)\s+(?:agent|worker|queue|subs|seed|serve|sync|check|connect|status|disconnect|cursor)\b/i.test(
      args,
    )
  ) {
    return true;
  }
  if (/(?:^|[\s/])src\/cli\/run\.ts(?:\s|$)/.test(args)) return true;
  if (/(?:^|[\s/])dist\/forge(?:-[\w-]+)?(?:\s|$)/.test(args)) return true;
  if (/(?:^|[\s/])build\/index\.js(?:\s|$)/.test(args)) return true;
  return false;
};

export const parseProcessListForHarnesses = (
  psOutput: string,
  options: { selfPid?: number; machineId?: string } = {},
): WorkloadInput[] => {
  const selfPid = options.selfPid ?? process.pid;
  const machineId = (options.machineId ?? 'local').replace(/[^a-zA-Z0-9._-]/g, '-');
  const workloads: WorkloadInput[] = [];
  const seenIds = new Set<string>();

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const comm = match[2].trim();
    const args = match[3].trim();

    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === selfPid) continue;
    if (args.startsWith('[') && args.endsWith(']')) continue;
    const commBase = normalizedBaseName(comm);
    if (DIAGNOSTIC_COMMS.has(commBase)) continue;
    if (args && isForgeOwnProcess(args)) continue;

    const tokens = tokenizeCommandLine(args);
    const argv0 = tokens[0] ?? '';
    const argv0Base = argv0 ? normalizedBaseName(argv0) : '';

    let harness = matchExactHarnessExecutable(commBase) ?? matchExactHarnessExecutable(argv0Base);
    if (!harness && argv0.replace(/\\/g, '/').toLowerCase().includes('cursor.app/contents/macos/cursor')) {
      harness = 'cursor';
    }

    if (!harness && (RUNTIME_WRAPPERS.has(commBase) || RUNTIME_WRAPPERS.has(argv0Base))) {
      for (let i = 1; i < Math.min(tokens.length, 6); i++) {
        const tok = tokens[i];
        if (!tok || tok.startsWith('-')) continue;
        if (tok.includes('=') && !tok.includes('/')) continue;
        const matched = matchWrapperScriptToken(tok);
        if (matched) {
          harness = matched;
          break;
        }
        // Stop at the first non-flag script argument for node/bun/python so user args don't trigger false positives.
        if (commBase !== 'env' && argv0Base !== 'env') break;
      }
    }

    if (!harness) continue;

    const id = `agent-proc-${machineId}-${harness}-${pid}`.slice(0, 128);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    workloads.push({
      id,
      title: `${HARNESS_DISPLAY_NAMES[harness]} session (PID ${pid})`,
      kind: 'agent',
      harness,
      status: 'running',
      pid,
      command: redactCommandSecrets(args || comm),
      metadata: {
        source: 'forge-agent',
        comm: sanitizeSingleLine(comm, 128),
      },
    });

    if (workloads.length >= 200) break;
  }

  return workloads;
};

export const collectActiveAgentWorkloads = (machineId: string): WorkloadInput[] => {
  if (platform() === 'win32') return [];
  try {
    const proc = Bun.spawnSync(['ps', '-eo', 'pid=,comm=,args='], { stdout: 'pipe', stderr: 'pipe' });
    if (proc.exitCode !== 0) return [];
    const output = new TextDecoder().decode(proc.stdout);
    return parseProcessListForHarnesses(output, { selfPid: process.pid, machineId });
  } catch {
    return [];
  }
};

export interface CollectTelemetryOptions {
  machineId: string;
  displayName?: string;
  tags?: string[];
  maxConcurrency?: number;
  sampleMs?: number;
  includeStorage?: boolean;
  includeWorkloads?: boolean;
}

export interface CollectedTelemetry {
  heartbeat: MachineHeartbeatInput;
  storageVolumes: StorageVolumeInput[];
  activeWorkloads: WorkloadInput[];
}

export const collectSystemTelemetry = async (options: CollectTelemetryOptions): Promise<CollectedTelemetry> => {
  const cpuPercent = await sampleCpuPercent(options.sampleMs ?? 200);
  const cpuList = cpus();
  const cpuCores = Math.min(4096, Math.max(0, cpuList.length));
  const rawCpuModel = cpuList[0]?.model ? sanitizeSingleLine(cpuList[0].model, 256) : '';
  const mem = readMemoryMetrics();
  const rawLoad = loadavg();
  const loadTuple: [number, number, number] = [
    Math.round(Math.max(0, Number.isFinite(rawLoad[0]) ? rawLoad[0] : 0) * 100) / 100,
    Math.round(Math.max(0, Number.isFinite(rawLoad[1]) ? rawLoad[1] : 0) * 100) / 100,
    Math.round(Math.max(0, Number.isFinite(rawLoad[2]) ? rawLoad[2] : 0) * 100) / 100,
  ];
  const ipAddress = pickNonLoopbackIpv4(networkInterfaces());
  const host = sanitizeSingleLine(hostname() || 'unknown', 256) || 'unknown';
  const harnesses = detectInstalledHarnesses();
  const storageVolumes = options.includeStorage === false ? [] : collectStorageVolumes();
  const activeWorkloads = options.includeWorkloads === false ? [] : collectActiveAgentWorkloads(options.machineId);

  const heartbeat: MachineHeartbeatInput = {
    machineId: options.machineId,
    hostname: host,
    ...(options.displayName ? { displayName: sanitizeSingleLine(options.displayName, 128) } : {}),
    os: sanitizeSingleLine(platform(), 64) || 'unknown',
    arch: sanitizeSingleLine(arch(), 64) || 'unknown',
    ...(ipAddress ? { ipAddress } : {}),
    ...(options.tags && options.tags.length > 0 ? { tags: options.tags } : {}),
    cpuCores,
    ...(rawCpuModel ? { cpuModel: rawCpuModel } : {}),
    cpuPercent,
    memoryUsedBytes: mem.usedBytes,
    memoryTotalBytes: mem.totalBytes,
    loadAvg: loadTuple,
    uptimeSeconds: Math.max(0, Math.floor(uptime())),
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
    harnesses,
    agentVersion: releaseVersion,
    status: 'online',
  };

  return { heartbeat, storageVolumes, activeWorkloads };
};

export const formatSystemBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals).replace(/\.0+$/, '')} ${units[idx]}`;
};

export const joinDisplayPath = join;
