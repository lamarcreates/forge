import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, type CpuInfo, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import {
  computeCpuPercentDelta,
  detectInstalledHarnesses,
  parseDfPosixOutput,
  parseProcMeminfo,
  parseProcMounts,
  parseProcessListForHarnesses,
  pickNonLoopbackIpv4,
  redactCommandSecrets,
} from '../../src/cli/system-metrics';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const cpu = (user: number, sys: number, idle: number, nice = 0, irq = 0): CpuInfo => ({
  model: 'Test CPU',
  speed: 3000,
  times: { user, nice, sys, idle, irq },
});

describe('computeCpuPercentDelta', () => {
  test('computes accurate multi-core utilization delta rounded to 1 decimal', () => {
    const before = [cpu(100, 50, 850), cpu(200, 50, 750)];
    const after = [cpu(160, 70, 970), cpu(250, 70, 880)];
    // Core 0: delta total = 200, idle = 120, busy = 80
    // Core 1: delta total = 200, idle = 130, busy = 70
    // Combined: busy = 150 / 400 = 37.5%
    expect(computeCpuPercentDelta(before, after)).toBe(37.5);
  });

  test('handles 0-delta, clock skew, 100% busy, and empty arrays safely', () => {
    const sample = [cpu(100, 20, 500)];
    expect(computeCpuPercentDelta(sample, sample)).toBe(0);
    expect(computeCpuPercentDelta([cpu(200, 20, 600)], [cpu(100, 10, 500)])).toBe(0);
    expect(computeCpuPercentDelta([cpu(100, 0, 500)], [cpu(200, 50, 500)])).toBe(100);
    expect(computeCpuPercentDelta([], sample)).toBe(0);
    expect(computeCpuPercentDelta(sample, [])).toBe(0);
  });
});

describe('parseProcMeminfo', () => {
  test('parses Linux MemTotal and MemAvailable into exact byte counts', () => {
    const text = [
      'MemTotal:        8149968 kB',
      'MemFree:         5100000 kB',
      'MemAvailable:    7444624 kB',
      'Buffers:          120000 kB',
      'Cached:          2100000 kB',
    ].join('\n');
    const result = parseProcMeminfo(text);
    expect(result).toEqual({
      totalBytes: 8149968 * 1024,
      availableBytes: 7444624 * 1024,
      usedBytes: (8149968 - 7444624) * 1024,
    });
  });

  test('falls back to MemFree + Buffers + Cached when MemAvailable is absent', () => {
    const text = [
      'MemTotal:        1000000 kB',
      'MemFree:          300000 kB',
      'Buffers:          100000 kB',
      'Cached:           200000 kB',
    ].join('\n');
    const result = parseProcMeminfo(text);
    expect(result).toEqual({
      totalBytes: 1_000_000 * 1024,
      availableBytes: 600_000 * 1024,
      usedBytes: 400_000 * 1024,
    });
  });

  test('clamps usedBytes <= totalBytes and returns null on malformed input', () => {
    const overAvail = 'MemTotal: 1000 kB\nMemAvailable: 2000 kB\n';
    expect(parseProcMeminfo(overAvail)).toEqual({
      totalBytes: 1000 * 1024,
      availableBytes: 1000 * 1024,
      usedBytes: 0,
    });
    expect(parseProcMeminfo('garbage')).toBeNull();
    expect(parseProcMeminfo('MemTotal: 0 kB\nMemAvailable: 0 kB\n')).toBeNull();
  });
});

describe('pickNonLoopbackIpv4', () => {
  const iface = (address: string, internal = false, family: 'IPv4' | 'IPv6' = 'IPv4'): NetworkInterfaceInfo =>
    ({
      address,
      netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff::',
      family,
      mac: '00:00:00:00:00:00',
      internal,
      cidr: null,
    }) as NetworkInterfaceInfo;

  test('prefers routable non-loopback IPv4 over link-local and ignores loopback/IPv6', () => {
    const result = pickNonLoopbackIpv4({
      lo: [iface('127.0.0.1', true, 'IPv4'), iface('::1', true, 'IPv6')],
      eth0: [iface('fe80::1', false, 'IPv6'), iface('169.254.10.5', false, 'IPv4')],
      wlan0: [iface('192.168.1.42', false, 'IPv4')],
    });
    expect(result).toBe('192.168.1.42');
  });

  test('falls back to link-local IPv4 or returns null when only loopback exists', () => {
    expect(
      pickNonLoopbackIpv4({
        lo: [iface('127.0.0.1', true)],
        eth0: [iface('169.254.1.2', false)],
      }),
    ).toBe('169.254.1.2');
    expect(
      pickNonLoopbackIpv4({
        lo: [iface('127.0.0.1', true)],
        eth0: [iface('fe80::1', false, 'IPv6')],
      }),
    ).toBeNull();
  });
});

describe('parseProcMounts & parseDfPosixOutput', () => {
  test('keeps overlay /, filters loop/tmpfs/pseudo/overlay duplicate, preserves spaces, and clamps usedBytes', () => {
    const mounts = parseProcMounts(
      [
        'overlay / overlay rw,relatime 0 0',
        '/dev/vda /overlay ext4 rw,relatime 0 0',
        'tmpfs /run tmpfs rw 0 0',
        '/dev/loop0 /mnt/disks/gcloud squashfs ro 0 0',
        '/dev/nvme0n1p1 /Volumes/My\\040External\\040Drive apfs rw 0 0',
        'tank/data /mnt/zfs zfs rw 0 0',
      ].join('\n'),
    );
    expect(mounts.get('/Volumes/My External Drive')).toBe('apfs');

    const dfOutput = [
      'Filesystem     1024-blocks     Used  Available Capacity Mounted on',
      'tmpfs              4074984      288    4074696       1% /run',
      '/dev/vda         102626232  9894012   87472956      11% /overlay',
      'overlay          102626232  9894012   87472956      11% /',
      'tmpfs              4074984     2596    4072388       1% /.vm',
      'julesfs         2109529484 39522588 2069990512       2% /.vm/virtiofs',
      '/dev/loop0          383976   383976          0     100% /mnt/disks/gcloud',
      'map auto_home            0        0          0     100% /System/Volumes/Data/home',
      '/dev/nvme0n1p1     1000000   400000     600000      40% /Volumes/My External Drive',
      '/dev/nvme0n1p1     1000000   400000     600000      40% /Volumes/My External Drive',
      'tank/data           500000   520000          0     104% /mnt/zfs',
    ].join('\n');

    const volumes = parseDfPosixOutput(dfOutput, mounts);
    expect(volumes.map((v) => v.mountPoint)).toEqual(['/', '/Volumes/My External Drive', '/mnt/zfs']);
    expect(volumes[0]).toEqual({
      mountPoint: '/',
      deviceName: 'overlay',
      filesystem: 'overlay',
      totalBytes: 102626232 * 1024,
      usedBytes: 9894012 * 1024,
      availableBytes: 87472956 * 1024,
    });
    expect(volumes[1]?.filesystem).toBe('apfs');
    // Thin-provisioned ZFS where used > total must clamp usedBytes <= totalBytes
    expect(volumes[2]?.usedBytes).toBe(500000 * 1024);
    expect(volumes[2]?.totalBytes).toBe(500000 * 1024);
  });

  test('clamps usedBytes to 0 when root mount reports totalBlocks === 0 and usedBlocks > 0', () => {
    const dfOutput = [
      'Filesystem     1024-blocks     Used  Available Capacity Mounted on',
      'overlay                  0     4096          0     100% /',
    ].join('\n');

    const volumes = parseDfPosixOutput(dfOutput);
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.mountPoint).toBe('/');
    expect(volumes[0]?.totalBytes).toBe(0);
    expect(volumes[0]?.usedBytes).toBe(0);
  });
});

describe('detectInstalledHarnesses', () => {
  test('detects binaries and config directories in canonical order without touching real host HOME', async () => {
    const home = await mkdtemp(join(tmpdir(), 'forge-harness-detect-'));
    tempDirs.push(home);
    await mkdir(join(home, '.claude'), { recursive: true });
    await mkdir(join(home, '.codex'), { recursive: true });
    const customAntigravity = join(home, 'custom-ag');
    await mkdir(customAntigravity, { recursive: true });
    await writeFile(join(home, '.claude', '.credentials.json'), 'SECRET_SHOULD_NEVER_BE_READ');

    const detected = detectInstalledHarnesses({
      home,
      platform: 'linux',
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        FORGE_CONFIG_DIR: join(home, 'forge-config'),
        ANTIGRAVITY_HOME: customAntigravity,
      },
      which: (bin) => (bin === 'cursor' || bin === 'pi' ? `/usr/local/bin/${bin}` : null),
    });

    expect(detected).toEqual(['claude', 'codex', 'pi', 'cursor', 'antigravity']);
  });
});

describe('parseProcessListForHarnesses & redactCommandSecrets', () => {
  test('matches real agent executables, avoids /home/antigravity and pi false positives, and redacts secrets', () => {
    const psOutput = [
      '    1 systemd      /sbin/init',
      '   42 kworker      [kworker/0:1-events]',
      '  100 bun          bun /home/antigravity/forge/src/cli/run.ts agent start --api-key frg_live_secret123',
      '  101 bun          bun /home/antigravity/my-app/server.ts',
      '  102 python3      python3 /home/antigravity/scripts/pipeline.py --pid 99',
      '  103 ps           ps -eo pid=,comm=,args=',
      '  201 claude       claude --model opus --api-key frg_live_topsecret999',
      '  202 node         node /usr/local/lib/node_modules/@openai/codex/bin/codex.js --token Bearer abcdef123',
      '  203 pi           /usr/local/bin/pi --session main',
      '  204 agy          agy run --workspace /tmp/demo',
      '  205 cursor-agent /opt/cursor/cursor-agent --workspace /tmp/demo',
      '  999 claude       claude --self-test',
    ].join('\n');

    const workloads = parseProcessListForHarnesses(psOutput, { selfPid: 999, machineId: 'box-1' });
    expect(workloads.map((w) => ({ id: w.id, harness: w.harness, pid: w.pid }))).toEqual([
      { id: 'agent-proc-box-1-claude-201', harness: 'claude', pid: 201 },
      { id: 'agent-proc-box-1-codex-202', harness: 'codex', pid: 202 },
      { id: 'agent-proc-box-1-pi-203', harness: 'pi', pid: 203 },
      { id: 'agent-proc-box-1-antigravity-204', harness: 'antigravity', pid: 204 },
      { id: 'agent-proc-box-1-cursor-205', harness: 'cursor', pid: 205 },
    ]);

    expect(workloads[0]?.command).not.toContain('frg_live_topsecret999');
    expect(workloads[0]?.command).toContain('[REDACTED]');
    expect(workloads[1]?.command).not.toContain('abcdef123');
  });

  test('redacts Bearer, --api-key, frg_live_*, and env secret tokens', () => {
    const redacted = redactCommandSecrets(
      'claude --api-key=frg_live_abc123 -k mykey FORGE_API_KEY=secretval Authorization: Bearer tok_98765',
    );
    expect(redacted).not.toContain('frg_live_abc123');
    expect(redacted).not.toContain('mykey');
    expect(redacted).not.toContain('secretval');
    expect(redacted).not.toContain('tok_98765');
  });
});
