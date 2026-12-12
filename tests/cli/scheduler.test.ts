import { expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  launchdPlist,
  localStartBoundary,
  schtasksCreate,
  schtasksDelete,
  schtasksScript,
  schtasksXml,
  systemdUnits,
  utf16le,
} from '../../src/cli/scheduler';

test('scheduled sync preserves multiple custom Grok roots on Linux and macOS', () => {
  const previous = process.env.GROK_HOME;
  process.env.GROK_HOME = '~/grok history,, ./grok-other,';
  try {
    const roots = `${join(homedir(), 'grok history')},${resolve('grok-other')}`;
    const units = systemdUnits(['/bin/forge'], '/tmp/forge', 5);
    expect(units.service).toContain(`Environment="GROK_HOME=${roots}"`);
    expect(units.service).toContain('Description=Forge usage sync');
    expect(units.timer).toContain('Unit=forge-sync.service');
    const plist = launchdPlist(['/bin/forge'], '/tmp/forge', 5);
    expect(plist).toContain(`<key>GROK_HOME</key><string>${roots}</string>`);
    expect(plist).toContain('<key>Label</key><string>com.lamarcreates.forge.sync</string>');
    expect(plist).not.toContain('sh.davis.token-tracker.sync');
  } finally {
    if (previous === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previous;
  }
});

test('Windows sync wrapper sets literal cmd.exe variables and appends to the sync log', () => {
  const env = {
    USERPROFILE: 'C:\\Users\\Ada Lovelace',
    HOME: '/ignored/on/windows',
    FORGE_DATA_DIR: 'D:\\forge-data',
    TOKEN_TRACKER_DATA_DIR: 'D:\\legacy-data',
    CODEX_HOME: 'D:\\codex,, E:\\100% codex',
  };
  const script = schtasksScript(
    ['C:\\Users\\Ada Lovelace\\AppData\\Roaming\\forge\\bin\\forge.exe'],
    'C:\\Users\\Ada Lovelace\\AppData\\Roaming\\forge',
    env,
  );
  expect(script.split('\r\n')).toEqual([
    '@echo off',
    'chcp 65001 >nul',
    'set "FORGE_CONFIG_DIR=C:\\Users\\Ada Lovelace\\AppData\\Roaming\\forge"',
    'set "USERPROFILE=C:\\Users\\Ada Lovelace"',
    'set "FORGE_DATA_DIR=D:\\forge-data"',
    'set "TOKEN_TRACKER_DATA_DIR=D:\\legacy-data"',
    'set "CODEX_HOME=D:\\codex,E:\\100%% codex"',
    '"C:\\Users\\Ada Lovelace\\AppData\\Roaming\\forge\\bin\\forge.exe" "sync" "--quiet" >> "C:\\Users\\Ada Lovelace\\AppData\\Roaming\\forge\\sync.log" 2>&1',
    '',
  ]);
});

test('Windows schedule imports the task from an XML file', () => {
  const task = 'C:\\Users\\Ada Lovelace\\AppData\\Roaming\\forge\\bin\\sync-task.xml';
  expect(schtasksCreate(task)).toEqual(['schtasks.exe', '/Create', '/XML', task, '/TN', 'Forge Sync', '/F']);
  expect(schtasksDelete).toEqual(['schtasks.exe', '/Delete', '/TN', 'Forge Sync', '/F']);
});

test('Windows task XML runs the wrapper headless on a repeating interval', () => {
  const script = 'C:\\Users\\Ada & Co\\AppData\\Roaming\\forge\\bin\\sync.cmd';
  const task = schtasksXml(script, 5, '2026-11-01T09:05:07');
  expect(task.startsWith('<?xml version="1.0" encoding="UTF-16"?>\r\n')).toBe(true);
  expect(task).toContain('<Description>Forge usage sync</Description>');
  expect(task).toContain('<Interval>PT5M</Interval>');
  expect(task).toContain('<StartBoundary>2026-11-01T09:05:07</StartBoundary>');
  expect(task).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
  expect(task).toContain('<ExecutionTimeLimit>PT11M</ExecutionTimeLimit>');
  expect(task).toContain(
    '<Exec><Command>conhost.exe</Command><Arguments>--headless cmd.exe /d /c &quot;C:\\Users\\Ada &amp; Co\\AppData\\Roaming\\forge\\bin\\sync.cmd&quot;</Arguments></Exec>',
  );
  expect(schtasksXml(script, 120, '2026-11-01T09:05:07')).toContain('<Interval>PT2H</Interval>');
  expect(schtasksXml(script, 1440, '2026-11-01T09:05:07')).toContain('<Interval>PT24H</Interval>');
});

test('Windows task XML is written as UTF-16LE with a BOM and a local start time', () => {
  expect([...utf16le('<é')]).toEqual([0xff, 0xfe, 0x3c, 0x00, 0xe9, 0x00]);
  expect(localStartBoundary(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02T03:04:05');
});
