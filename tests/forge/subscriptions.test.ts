import { afterEach, describe, expect, test } from 'bun:test';
import { Effect, ManagedRuntime } from 'effect';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeForgeStore, openForgeStore } from '../../src/lib/server/forge/runtime';
import { ForgeStoreError } from '../../src/lib/server/forge/validation';
import { UsageStore } from '../../src/lib/server/rpc/store';
import { usageStoreLayer } from '../../src/lib/server/rpc/server';

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-m3-subs-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  closeForgeStore();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Forge T3-style Subscription Usage & Quotas (F35)', () => {
  test('CRUD, dual windows, zero-price valueRatio, health thresholds & 404 handling', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      expect(store.listSubscriptions({}, nowMs).subscriptions).toEqual([]);

      // Create free/zero-price plan with override exceeding limit (>100% -> exhausted, percentRemaining clamped to 0)
      const freePlan = store.createSubscription(
        {
          provider: 'google',
          planName: 'Antigravity Free',
          harness: 'antigravity',
          billingCycle: 'rolling_24h',
          quotaUnit: 'requests',
          quotaLimit: 100,
          monthlyPriceUsd: 0,
          overrideUsed: 125,
          secondaryWindowLabel: 'Weekly Cap',
          secondaryWindowSeconds: 604_800,
          secondaryQuotaLimit: 500,
          secondaryOverrideUsed: 400, // 80% -> warning
        },
        nowMs,
      );

      expect(freePlan.valueRatio).toBeNull(); // Zero-price safe (never Infinity/NaN)
      expect(freePlan.primaryWindow.source).toBe('override');
      expect(freePlan.primaryWindow.used).toBe(125);
      expect(freePlan.primaryWindow.remaining).toBe(0);
      expect(freePlan.primaryWindow.percentUsed).toBe(125);
      expect(freePlan.primaryWindow.percentRemaining).toBe(0);
      expect(freePlan.primaryWindow.status).toBe('exhausted');
      expect(freePlan.secondaryWindow).toBeDefined();
      expect(freePlan.secondaryWindow!.label).toBe('Weekly Cap');
      expect(freePlan.secondaryWindow!.percentUsed).toBe(80);
      expect(freePlan.secondaryWindow!.percentRemaining).toBe(20);
      expect(freePlan.secondaryWindow!.status).toBe('warning');

      // Patch through exact AC-10 threshold boundaries (79.9% healthy, 80%/89.9% warning, 90% critical, 100% exhausted)
      const patchedHealthy = store.updateSubscription(
        freePlan.id,
        { quotaLimit: 1000, overrideUsed: 799, secondaryOverrideUsed: 50 },
        nowMs + 1000,
      );
      expect(patchedHealthy.primaryWindow.percentUsed).toBe(79.9);
      expect(patchedHealthy.primaryWindow.status).toBe('healthy');

      const patchedWarningLow = store.updateSubscription(freePlan.id, { overrideUsed: 800 }, nowMs + 2000);
      expect(patchedWarningLow.primaryWindow.percentUsed).toBe(80);
      expect(patchedWarningLow.primaryWindow.status).toBe('warning');

      const patchedWarningHigh = store.updateSubscription(freePlan.id, { overrideUsed: 899 }, nowMs + 2500);
      expect(patchedWarningHigh.primaryWindow.percentUsed).toBe(89.9);
      expect(patchedWarningHigh.primaryWindow.status).toBe('warning');

      const patchedCritical = store.updateSubscription(freePlan.id, { overrideUsed: 900 }, nowMs + 3000);
      expect(patchedCritical.primaryWindow.percentUsed).toBe(90);
      expect(patchedCritical.primaryWindow.status).toBe('critical');

      const patchedExhausted = store.updateSubscription(freePlan.id, { overrideUsed: 1000 }, nowMs + 3500);
      expect(patchedExhausted.primaryWindow.percentUsed).toBe(100);
      expect(patchedExhausted.primaryWindow.percentRemaining).toBe(0);
      expect(patchedExhausted.primaryWindow.status).toBe('exhausted');

      // Disable plan -> hidden unless includeDisabled=true
      store.updateSubscription(freePlan.id, { enabled: false }, nowMs + 4000);
      expect(store.listSubscriptions({}, nowMs + 4000).subscriptions).toHaveLength(0);
      expect(store.listSubscriptions({ includeDisabled: true }, nowMs + 4000).subscriptions).toHaveLength(1);

      // Delete & 404 on second delete
      expect(store.deleteSubscription(freePlan.id)).toEqual({ deleted: true });
      let missingErr: unknown;
      try {
        store.deleteSubscription(freePlan.id);
      } catch (err) {
        missingErr = err;
      }
      expect(missingErr).toBeInstanceOf(ForgeStoreError);
      expect((missingErr as ForgeStoreError).status).toBe(404);
    } finally {
      store.close();
    }
  });

  test('live deduplicated usage_events aggregation, override freshness fallback, rollover & apiEquivalentUsd', async () => {
    const dir = await makeTempDir();
    const forgeStore = openForgeStore({ dataDirectory: dir });
    const rpcRuntime = ManagedRuntime.make(usageStoreLayer({ dataDirectory: dir, pairingSecret: 'test-subs-pairing' }));
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');

      // Seed usage_events on TWO devices with a duplicated event ID (different tokenTotal) + unique event
      await rpcRuntime.runPromise(
        Effect.gen(function* () {
          const usageStore = yield* UsageStore;
          const d1 = yield* usageStore.registerDevice('test-subs-pairing', {
            id: 'dev-a',
            name: 'Laptop',
            platform: 'darwin',
            collectorVersion: '0.4.1',
          });
          const d2 = yield* usageStore.registerDevice('test-subs-pairing', {
            id: 'dev-b',
            name: 'Desktop',
            platform: 'linux',
            collectorVersion: '0.4.1',
          });

          // Duplicate (claude, evt-dup): dev-b has larger tokenTotal and costUsd -> must win dedup!
          yield* usageStore.syncUsage(d1.device.id, d1.token, {
            device: { id: 'dev-a', name: 'Laptop', platform: 'darwin', collectorVersion: '0.4.1' },
            events: [
              {
                id: 'evt-dup',
                timestamp: new Date(nowMs - 3600_000).toISOString(),
                harness: 'claude',
                model: 'claude-sonnet-4-6',
                project: '/work',
                repository: null,
                sessionId: 's1',
                inputTokens: 1000,
                outputTokens: 500,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                costUsd: 10,
                costKnown: true,
              },
              {
                id: 'evt-old',
                timestamp: new Date(nowMs - 10 * 3600_000).toISOString(), // outside 5h window, inside 30d apiEquivalent
                harness: 'claude',
                model: 'claude-sonnet-4-6',
                project: '/work',
                repository: null,
                sessionId: 's0',
                inputTokens: 2000,
                outputTokens: 1000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                costUsd: 15,
                costKnown: true,
              },
            ],
            sources: [],
            pricingUpdatedAt: '',
          });

          yield* usageStore.syncUsage(d2.device.id, d2.token, {
            device: { id: 'dev-b', name: 'Desktop', platform: 'linux', collectorVersion: '0.4.1' },
            events: [
              {
                id: 'evt-dup',
                timestamp: new Date(nowMs - 3600_000).toISOString(),
                harness: 'claude',
                model: 'claude-sonnet-4-6',
                project: '/work',
                repository: null,
                sessionId: 's1',
                inputTokens: 5000,
                outputTokens: 2000,
                cacheReadTokens: 1000,
                cacheWriteTokens: 500,
                reasoningTokens: 100,
                costUsd: 25,
                costKnown: true,
              },
              {
                id: 'evt-2',
                timestamp: new Date(nowMs - 1800_000).toISOString(),
                harness: 'claude',
                model: 'claude-opus-4-6',
                project: '/work',
                repository: null,
                sessionId: 's2',
                inputTokens: 1000,
                outputTokens: 500,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                costUsd: 15,
                costKnown: true,
              },
            ],
            sources: [],
            pricingUpdatedAt: '',
          });
        }),
      );

      // Subscription backed by live usage_events (rolling_5h, $50 limit, $20/mo price)
      const claudeSub = forgeStore.createSubscription(
        {
          provider: 'anthropic',
          planName: 'Claude Max',
          harness: 'claude',
          billingCycle: 'rolling_5h',
          quotaUnit: 'usd',
          quotaLimit: 50,
          monthlyPriceUsd: 20,
          secondaryWindowLabel: 'Weekly Limit',
          secondaryWindowSeconds: 604_800,
          secondaryQuotaLimit: 100,
        },
        nowMs,
      );

      // Primary 5h window: evt-dup ($25 after dedup) + evt-2 ($15) = $40 (evt-old excluded from 5h)
      expect(claudeSub.primaryWindow.source).toBe('usage_events');
      expect(claudeSub.primaryWindow.used).toBe(40);
      expect(claudeSub.primaryWindow.remaining).toBe(10);
      expect(claudeSub.primaryWindow.percentUsed).toBe(80);
      expect(claudeSub.primaryWindow.percentRemaining).toBe(20);
      expect(claudeSub.primaryWindow.status).toBe('warning');

      // Secondary weekly window includes evt-old ($15) + $40 = $55
      expect(claudeSub.secondaryWindow!.source).toBe('usage_events');
      expect(claudeSub.secondaryWindow!.used).toBe(55);
      expect(claudeSub.secondaryWindow!.status).toBe('healthy');

      // 30d apiEquivalentUsd = $55, monthlyPriceUsd = $20 -> valueRatio = 2.75
      expect(claudeSub.apiEquivalentUsd).toBe(55);
      expect(claudeSub.valueRatio).toBe(2.75);

      // Push fresh override snapshot via /api/agent/subscriptions -> takes precedence
      const upserted = forgeStore.upsertSubscriptionSnapshots(
        [
          {
            provider: 'anthropic',
            harness: 'claude',
            primaryUsed: 47.5,
            primaryResetAt: new Date(nowMs + 7200_000).toISOString(),
            secondaryUsed: 70,
          },
          {
            provider: 'openai',
            harness: 'codex',
            planName: 'ChatGPT Pro',
            primaryUsed: 35,
          },
        ],
        nowMs,
      );
      expect(upserted.updatedCount).toBe(2);
      const refreshedClaude = upserted.subscriptions.find((s) => s.id === claudeSub.id)!;
      expect(refreshedClaude.primaryWindow.source).toBe('override');
      expect(refreshedClaude.primaryWindow.used).toBe(47.5);
      expect(refreshedClaude.primaryWindow.percentUsed).toBe(95);
      expect(refreshedClaude.primaryWindow.status).toBe('critical');
      expect(refreshedClaude.primaryWindow.resetsInSeconds).toBe(7200);

      // Advance 6 hours past resetAt -> resetAt rolls forward AND override becomes stale -> falls back to usage_events
      const futureMs = nowMs + 6 * 3600_000;
      const listFuture = forgeStore.listSubscriptions({ harness: 'claude' }, futureMs);
      const futureClaude = listFuture.subscriptions[0]!;
      expect(futureClaude.primaryWindow.source).toBe('usage_events');
      expect(Date.parse(futureClaude.primaryWindow.resetAt)).toBeGreaterThan(futureMs);
      expect(futureClaude.primaryWindow.resetsInSeconds).toBeGreaterThan(0);

      // Verify weekly & monthly rollover math
      const weeklySub = forgeStore.createSubscription(
        {
          provider: 'cursor',
          planName: 'Cursor Pro',
          harness: 'cursor',
          billingCycle: 'weekly',
          quotaUnit: 'requests',
          quotaLimit: 500,
          monthlyPriceUsd: 20,
        },
        nowMs,
      );
      expect(weeklySub.primaryWindow.label).toBe('Weekly');
      expect(weeklySub.primaryWindow.resetsInSeconds).toBeGreaterThan(0);
      expect(weeklySub.primaryWindow.resetsInSeconds).toBeLessThanOrEqual(7 * 86_400);

      const monthlySub = forgeStore.createSubscription(
        {
          provider: 'xai',
          planName: 'Grok Build',
          harness: 'grok',
          billingCycle: 'monthly',
          quotaUnit: 'tokens',
          quotaLimit: 1_000_000,
          monthlyPriceUsd: 30,
        },
        nowMs,
      );
      expect(monthlySub.primaryWindow.label).toBe('Monthly');
      expect(monthlySub.primaryWindow.resetAt).toBe('2027-01-01T00:00:00.000Z');
    } finally {
      await rpcRuntime.dispose();
      forgeStore.close();
    }
  });

  test('31-day monthly plan with explicit resetAt on 1st of next month avoids window inversion', async () => {
    const dir = await makeTempDir();
    const forgeStore = openForgeStore({ dataDirectory: dir });
    const rpcRuntime = ManagedRuntime.make(
      usageStoreLayer({ dataDirectory: dir, pairingSecret: 'test-31day-pairing-secret' }),
    );
    try {
      // Jan 1 (31-day month): resetAt = Feb 1 is 31 days ahead (> 30-day windowSeconds = 2_592_000)
      const jan1NoonMs = Date.parse('2026-01-01T12:00:00.000Z');
      const jan1MorningIso = '2026-01-01T08:00:00.000Z';
      const feb1Iso = '2026-02-01T00:00:00.000Z';

      await rpcRuntime.runPromise(
        Effect.gen(function* () {
          const usageStore = yield* UsageStore;
          const dev = yield* usageStore.registerDevice('test-31day-pairing-secret', {
            id: 'dev-jan1',
            name: 'Dev Jan1',
            platform: 'linux',
            collectorVersion: '0.4.1',
          });
          yield* usageStore.syncUsage(dev.device.id, dev.token, {
            device: { id: 'dev-jan1', name: 'Dev Jan1', platform: 'linux', collectorVersion: '0.4.1' },
            events: [
              {
                id: 'evt-jan1',
                timestamp: jan1MorningIso,
                harness: 'claude',
                model: 'claude-sonnet-4-6',
                project: '/work',
                repository: null,
                sessionId: 's-jan1',
                inputTokens: 1000,
                outputTokens: 500,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                costUsd: 12.5,
                costKnown: true,
              },
            ],
            sources: [],
            pricingUpdatedAt: '',
          });
        }),
      );

      // 1. Live usage_events counted on Jan 1 (windowStartMs = Jan 1 00:00Z <= nowMs)
      const liveMonthly = forgeStore.createSubscription(
        {
          provider: 'anthropic',
          planName: 'Claude Monthly Live',
          harness: 'claude',
          billingCycle: 'monthly',
          resetAt: feb1Iso,
          quotaUnit: 'usd',
          quotaLimit: 100,
          monthlyPriceUsd: 20,
        },
        jan1NoonMs,
      );
      expect(liveMonthly.primaryWindow.source).toBe('usage_events');
      expect(liveMonthly.primaryWindow.used).toBe(12.5);
      expect(liveMonthly.primaryWindow.resetAt).toBe(feb1Iso);

      // 2. Fresh override set on Jan 1 stays source='override' (not falsely marked stale)
      const overriddenMonthly = forgeStore.createSubscription(
        {
          provider: 'openai',
          planName: 'Codex Monthly Override',
          harness: 'codex',
          billingCycle: 'monthly',
          resetAt: feb1Iso,
          quotaUnit: 'usd',
          quotaLimit: 200,
          overrideUsed: 42,
        },
        jan1NoonMs,
      );
      expect(overriddenMonthly.primaryWindow.source).toBe('override');
      expect(overriddenMonthly.primaryWindow.used).toBe(42);
      expect(overriddenMonthly.primaryWindow.resetAt).toBe(feb1Iso);
    } finally {
      await rpcRuntime.dispose();
      forgeStore.close();
    }
  });

  test('partial override update clears stale untouched window instead of resurrecting it, and snapshot matches unique non-empty accountLabel', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const t0 = Date.parse('2026-12-01T00:00:00.000Z');
      const sub = store.createSubscription(
        {
          provider: 'anthropic',
          planName: 'Claude Max',
          accountLabel: 'work@acme.dev',
          harness: 'claude',
          billingCycle: 'rolling_5h',
          quotaUnit: 'usd',
          quotaLimit: 50,
          overrideUsed: 30,
          secondaryWindowLabel: 'Weekly',
          secondaryWindowSeconds: 604_800,
          secondaryQuotaLimit: 200,
          secondaryOverrideUsed: 120,
        },
        t0,
      );

      expect(sub.primaryWindow.source).toBe('override');
      expect(sub.secondaryWindow!.source).toBe('override');

      // Advance +10h: primary (5h) override is STALE; secondary (7d) override is still FRESH.
      // Patch ONLY secondaryOverrideUsed -> primary stale override must be cleared, NOT resurrected!
      const t1 = t0 + 10 * 3600_000;
      const afterSecondaryPatch = store.updateSubscription(sub.id, { secondaryOverrideUsed: 140 }, t1);
      expect(afterSecondaryPatch.secondaryWindow!.source).toBe('override');
      expect(afterSecondaryPatch.secondaryWindow!.used).toBe(140);
      expect(afterSecondaryPatch.primaryWindow.source).toBe('usage_events');
      expect(afterSecondaryPatch.primaryWindow.used).toBe(0);

      // Advance +10 days past t1: secondary (7d) override is now STALE.
      // Push snapshot omitting both id & accountLabel, supplying ONLY primaryUsed ->
      // matches unique (anthropic, claude) row with non-empty accountLabel AND clears stale secondary override!
      const t2 = t1 + 10 * 86_400_000;
      const snap = store.upsertSubscriptionSnapshots(
        [
          {
            provider: 'anthropic',
            harness: 'claude',
            primaryUsed: 18,
          },
        ],
        t2,
      );
      expect(snap.updatedCount).toBe(1);
      expect(snap.subscriptions[0]!.id).toBe(sub.id);
      expect(snap.subscriptions[0]!.accountLabel).toBe('work@acme.dev');
      expect(snap.subscriptions[0]!.primaryWindow.source).toBe('override');
      expect(snap.subscriptions[0]!.primaryWindow.used).toBe(18);
      expect(snap.subscriptions[0]!.secondaryWindow!.source).toBe('usage_events');
      expect(snap.subscriptions[0]!.secondaryWindow!.used).toBe(0);

      // Total active subscriptions remains 1 (no duplicate created)
      expect(store.listSubscriptions({}, t2).subscriptions).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test('clamps end-of-month day 29-31 calendar bounds and rolls monthly explicit resetAt forward without drift (B4: 1A-1E)', async () => {
    const dir = await makeTempDir();
    const forgeStore = openForgeStore({ dataDirectory: dir });
    const rpcRuntime = ManagedRuntime.make(
      usageStoreLayer({ dataDirectory: dir, pairingSecret: 'test-b4-eom-pairing-secret' }),
    );
    try {
      await rpcRuntime.runPromise(
        Effect.gen(function* () {
          const usageStore = yield* UsageStore;
          const dev = yield* usageStore.registerDevice('test-b4-eom-pairing-secret', {
            id: 'dev-eom',
            name: 'Dev EOM',
            platform: 'linux',
            collectorVersion: '0.4.1',
          });
          const mkEvt = (
            id: string,
            timestamp: string,
            harness: 'claude' | 'codex' | 'cursor' | 'grok',
            costUsd: number,
          ) => ({
            id,
            timestamp,
            harness,
            model: 'claude-sonnet-4-6',
            project: '/work',
            repository: null,
            sessionId: `s-${id}`,
            inputTokens: 1000,
            outputTokens: 500,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            costUsd,
            costKnown: true,
          });
          yield* usageStore.syncUsage(dev.device.id, dev.token, {
            device: { id: 'dev-eom', name: 'Dev EOM', platform: 'linux', collectorVersion: '0.4.1' },
            events: [
              // 1A: Mar 31 reset evaluated on Feb 28 2026 (non-leap)
              mkEvt('e-1a-prev', '2026-02-15T10:00:00.000Z', 'claude', 40),
              mkEvt('e-1a-curr', '2026-02-28T06:00:00.000Z', 'claude', 5),
              // 1B: May 31 reset evaluated on Apr 30 2026
              mkEvt('e-1b-prev', '2026-04-15T10:00:00.000Z', 'codex', 60),
              mkEvt('e-1b-curr', '2026-04-30T06:00:00.000Z', 'codex', 7),
              // 1C: Leap 2024 Mar 31 reset evaluated on Feb 29 2024
              mkEvt('e-1c-prev', '2024-02-15T10:00:00.000Z', 'cursor', 33),
              mkEvt('e-1c-curr', '2024-02-29T06:00:00.000Z', 'cursor', 4),
              // 1D: Mar 31 reset with 25-day windowSeconds evaluated on Mar 3 2026
              mkEvt('e-1d-mar01', '2026-03-01T10:00:00.000Z', 'grok', 22),
              mkEvt('e-1d-mar03', '2026-03-03T06:00:00.000Z', 'grok', 3),
            ],
            sources: [],
            pricingUpdatedAt: '',
          });
        }),
      );

      // 1A: Mar 31 reset on Feb 28 -> window starts Feb 28 00:00Z, used = 5
      const sub1A = forgeStore.createSubscription(
        {
          provider: 'anthropic',
          planName: 'Monthly 1A',
          harness: 'claude',
          billingCycle: 'monthly',
          resetAt: '2026-03-31T00:00:00.000Z',
          quotaUnit: 'usd',
          quotaLimit: 100,
        },
        Date.parse('2026-02-28T12:00:00.000Z'),
      );
      expect(sub1A.primaryWindow.used).toBe(5);
      expect(sub1A.primaryWindow.resetAt).toBe('2026-03-31T00:00:00.000Z');

      // 1B: May 31 reset on Apr 30 -> window starts Apr 30 00:00Z, used = 7
      const sub1B = forgeStore.createSubscription(
        {
          provider: 'openai',
          planName: 'Monthly 1B',
          harness: 'codex',
          billingCycle: 'monthly',
          resetAt: '2026-05-31T00:00:00.000Z',
          quotaUnit: 'usd',
          quotaLimit: 100,
        },
        Date.parse('2026-04-30T12:00:00.000Z'),
      );
      expect(sub1B.primaryWindow.used).toBe(7);

      // 1C: Leap 2024 Mar 31 reset on Feb 29 -> window starts Feb 29 00:00Z, used = 4
      const sub1C = forgeStore.createSubscription(
        {
          provider: 'cursor',
          planName: 'Monthly 1C',
          harness: 'cursor',
          billingCycle: 'monthly',
          resetAt: '2024-03-31T00:00:00.000Z',
          quotaUnit: 'usd',
          quotaLimit: 100,
        },
        Date.parse('2024-02-29T12:00:00.000Z'),
      );
      expect(sub1C.primaryWindow.used).toBe(4);

      // 1D: Mar 31 reset with 25-day windowSeconds on Mar 3 -> window starts Feb 28 00:00Z, used = 25
      const sub1D = forgeStore.createSubscription(
        {
          provider: 'xai',
          planName: 'Monthly 1D',
          harness: 'grok',
          billingCycle: 'monthly',
          windowSeconds: 25 * 86_400,
          resetAt: '2026-03-31T00:00:00.000Z',
          quotaUnit: 'usd',
          quotaLimit: 100,
        },
        Date.parse('2026-03-03T12:00:00.000Z'),
      );
      expect(sub1D.primaryWindow.used).toBe(25);

      // 1E: Jan 31 rollover across Feb 15 (clamps to Feb 28) & Mar 15 (restores Mar 31 from anchor!)
      const sub1E = forgeStore.createSubscription(
        {
          provider: 'anthropic',
          planName: 'Monthly 1E',
          accountLabel: 'anchor-31',
          harness: 'claude',
          billingCycle: 'monthly',
          resetAt: '2026-01-31T00:00:00.000Z',
          quotaUnit: 'usd',
          quotaLimit: 100,
        },
        Date.parse('2026-02-15T12:00:00.000Z'),
      );
      expect(sub1E.primaryWindow.resetAt).toBe('2026-02-28T00:00:00.000Z');

      const mar15List = forgeStore.listSubscriptions({ harness: 'claude' }, Date.parse('2026-03-15T12:00:00.000Z'));
      const sub1EMar = mar15List.subscriptions.find((s) => s.id === sub1E.id)!;
      expect(sub1EMar.primaryWindow.resetAt).toBe('2026-03-31T00:00:00.000Z');
    } finally {
      await rpcRuntime.dispose();
      forgeStore.close();
    }
  });

  test('guards extreme float arithmetic so JSON serialization never emits null for numeric fields (C1-4)', async () => {
    const dir = await makeTempDir();
    const store = openForgeStore({ dataDirectory: dir });
    try {
      const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
      const subTinyLimit = store.createSubscription(
        {
          provider: 'anthropic',
          planName: 'Tiny Limit Edge',
          harness: 'claude',
          billingCycle: 'rolling_5h',
          quotaUnit: 'usd',
          quotaLimit: 1e-308,
          overrideUsed: 1,
          monthlyPriceUsd: 20,
        },
        nowMs,
      );
      const subHugeValues = store.createSubscription(
        {
          provider: 'openai',
          planName: 'Huge Value Edge',
          harness: 'codex',
          billingCycle: 'rolling_5h',
          quotaUnit: 'usd',
          quotaLimit: 1e308,
          overrideUsed: 1e308,
          monthlyPriceUsd: 1e308,
        },
        nowMs,
      );

      const serializedTiny = JSON.parse(JSON.stringify(subTinyLimit)) as typeof subTinyLimit;
      expect(typeof serializedTiny.primaryWindow.percentUsed).toBe('number');
      expect(Number.isFinite(serializedTiny.primaryWindow.percentUsed)).toBe(true);
      expect(serializedTiny.primaryWindow.status).toBe('exhausted');
      expect(typeof serializedTiny.primaryWindow.percentRemaining).toBe('number');
      expect(typeof serializedTiny.apiEquivalentUsd).toBe('number');
      expect(typeof serializedTiny.valueRatio).toBe('number');

      const serializedHuge = JSON.parse(JSON.stringify(subHugeValues)) as typeof subHugeValues;
      expect(typeof serializedHuge.primaryWindow.used).toBe('number');
      expect(typeof serializedHuge.primaryWindow.limit).toBe('number');
      expect(typeof serializedHuge.primaryWindow.remaining).toBe('number');
      expect(typeof serializedHuge.primaryWindow.percentUsed).toBe('number');
      expect(typeof serializedHuge.apiEquivalentUsd).toBe('number');
      expect(typeof serializedHuge.valueRatio).toBe('number');

      const listRes = JSON.parse(JSON.stringify(store.listSubscriptions({}, nowMs))) as ReturnType<
        typeof store.listSubscriptions
      >;
      expect(typeof listRes.summary.totalMonthlyCostUsd).toBe('number');
      expect(typeof listRes.summary.totalApiEquivalentUsd).toBe('number');
    } finally {
      store.close();
    }
  });
});
