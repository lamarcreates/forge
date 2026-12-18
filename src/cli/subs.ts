import { Effect, Option } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import {
  SUBSCRIPTION_BILLING_CYCLES,
  SUBSCRIPTION_QUOTA_UNITS,
  type SubscriptionCreateInput,
  type SubscriptionListResponse,
  type SubscriptionQuotaUnit,
  type SubscriptionSnapshotInput,
  type SubscriptionSnapshotUpsertResponse,
  type SubscriptionView,
  type SubscriptionWindowView,
} from '../lib/shared/forge';
import {
  forgeConnectionFlags,
  forgeRequest,
  optionalString,
  resolveForgeApiKey,
  resolveForgeUrl,
  resolvePositionalOrFlagId,
  truth,
  writeStdout,
} from './api-client';
import { CliFailure } from './state';

const formatUsd = (value: number): string => {
  if (!Number.isFinite(value)) return '$0.00';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1000) return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return `${sign}$${abs.toFixed(2)}`;
};

const formatCompactNumber = (value: number): string => {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
};

export const formatQuotaValue = (value: number, unit: SubscriptionQuotaUnit): string => {
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
  switch (unit) {
    case 'usd':
      return formatUsd(safe);
    case 'tokens':
      return `${formatCompactNumber(safe)} tok`;
    case 'requests':
      return `${formatCompactNumber(Math.round(safe))} req`;
    case 'percent':
      return `${safe.toFixed(1).replace(/\.0$/, '')}%`;
  }
};

export const formatResetCountdown = (resetAtIso: string, nowMs = Date.now()): string => {
  const targetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(targetMs)) return '—';
  const remainingSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (remainingSec === 0) return 'resetting…';
  const days = Math.floor(remainingSec / 86_400);
  const hours = Math.floor((remainingSec % 86_400) / 3_600);
  const mins = Math.floor((remainingSec % 3_600) / 60);
  const secs = remainingSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
};

export const renderProgressBar = (percentUsed: number, width = 10): string => {
  const safeWidth = Math.max(1, Math.trunc(width));
  const clamped = Number.isFinite(percentUsed) ? Math.min(100, Math.max(0, percentUsed)) : 0;
  const filled = Math.round((clamped / 100) * safeWidth);
  return `[${'█'.repeat(filled)}${'░'.repeat(safeWidth - filled)}]`;
};

const formatWindowLine = (win: SubscriptionWindowView, unit: SubscriptionQuotaUnit, nowMs: number): string => {
  const pctUsed = Number.isFinite(win.percentUsed) ? Math.round(win.percentUsed) : 0;
  const pctLeft = Number.isFinite(win.percentRemaining) ? Math.round(win.percentRemaining) : 0;
  const bar = renderProgressBar(win.percentUsed, 10);
  const usedStr = formatQuotaValue(win.used, unit);
  const limitStr = formatQuotaValue(win.limit, unit);
  const countdown = formatResetCountdown(win.resetAt, nowMs);
  return `  ${win.label.padEnd(12)} ${bar}  ${String(pctUsed).padStart(3)}% used · ${String(pctLeft).padStart(3)}% left  (${usedStr} / ${limitStr})  resets in ${countdown}  [${win.source}]`;
};

const statusSeverity = (status: SubscriptionWindowView['status']): number => {
  switch (status) {
    case 'exhausted':
      return 3;
    case 'critical':
      return 2;
    case 'warning':
      return 1;
    case 'healthy':
      return 0;
  }
};

export const worstSubscriptionStatus = (sub: SubscriptionView): SubscriptionWindowView['status'] =>
  sub.secondaryWindow && statusSeverity(sub.secondaryWindow.status) > statusSeverity(sub.primaryWindow.status)
    ? sub.secondaryWindow.status
    : sub.primaryWindow.status;

export const formatSubscriptionBlock = (sub: SubscriptionView, nowMs = Date.now()): string => {
  const acct = sub.accountLabel ? ` [${sub.accountLabel}]` : '';
  const disabledTag = sub.enabled ? '' : ' [disabled]';
  const costBits: string[] = [];
  if (sub.monthlyPriceUsd > 0) costBits.push(`${formatUsd(sub.monthlyPriceUsd)}/mo`);
  if (sub.apiEquivalentUsd > 0) {
    const ratio = sub.valueRatio !== null ? ` (${sub.valueRatio.toFixed(2)}x value)` : '';
    costBits.push(`API equiv ${formatUsd(sub.apiEquivalentUsd)}${ratio}`);
  }
  const titleLine = `${sub.planName}${acct} (${sub.provider} · ${sub.harness}) [${worstSubscriptionStatus(sub)}]${disabledTag}${costBits.length > 0 ? `  ${costBits.join(' · ')}` : ''}`;
  const lines = [titleLine, formatWindowLine(sub.primaryWindow, sub.quotaUnit, nowMs)];
  if (sub.secondaryWindow) {
    lines.push(formatWindowLine(sub.secondaryWindow, sub.quotaUnit, nowMs));
  }
  return lines.join('\n');
};

export const formatSubscriptionsReport = (response: SubscriptionListResponse, nowMs = Date.now()): string => {
  if (response.subscriptions.length === 0) {
    return [
      'No active subscriptions configured.',
      'Add one with: forge subs add --provider anthropic --plan "Claude Max" --harness claude --cycle rolling_5h --unit usd --limit 45 --price 200',
    ].join('\n');
  }

  const s = response.summary;
  const headerParts = [
    'Forge Subscriptions',
    `${s.totalActive} active ${s.totalActive === 1 ? 'plan' : 'plans'}`,
    `${formatUsd(s.totalMonthlyCostUsd)}/mo`,
    `API equiv ${formatUsd(s.totalApiEquivalentUsd)}`,
  ];
  if (s.warningCount > 0) headerParts.push(`${s.warningCount} warning`);
  if (s.criticalCount > 0) headerParts.push(`${s.criticalCount} critical`);
  if (s.exhaustedCount > 0) headerParts.push(`${s.exhaustedCount} exhausted`);

  const blocks = response.subscriptions.map((sub) => formatSubscriptionBlock(sub, nowMs));
  return [headerParts.join(' · '), '', blocks.join('\n\n')].join('\n');
};

const list = Command.make(
  'list',
  {
    ...forgeConnectionFlags(),
    provider: optionalString('provider').pipe(Flag.withDescription('Filter by provider (e.g. anthropic, openai).')),
    harness: optionalString('harness').pipe(Flag.withDescription('Filter by harness (e.g. claude, codex, cursor).')),
    includeDisabled: truth('include-disabled', false).pipe(
      Flag.withDescription('Include disabled subscriptions in results.'),
    ),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.subs.list')(function* (options) {
    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const params = new URLSearchParams();
    if (Option.isSome(options.provider)) params.set('provider', options.provider.value.trim());
    if (Option.isSome(options.harness)) params.set('harness', options.harness.value.trim());
    if (options.includeDisabled) params.set('includeDisabled', 'true');
    const query = params.toString();

    const response = yield* forgeRequest<SubscriptionListResponse>({
      baseUrl,
      apiKey,
      path: query ? `/api/subscriptions?${query}` : '/api/subscriptions',
      method: 'GET',
    });

    const text = options.json ? `${JSON.stringify(response, null, 2)}\n` : `${formatSubscriptionsReport(response)}\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Display current subscription usage, quota progress bars, and reset countdowns.'));

const add = Command.make(
  'add',
  {
    ...forgeConnectionFlags(),
    provider: Flag.String('provider').pipe(
      Flag.withDescription('Provider name (e.g. anthropic, openai, cursor, google).'),
    ),
    plan: Flag.String('plan').pipe(Flag.withDescription('Subscription plan name (e.g. "Claude Max").')),
    account: optionalString('account').pipe(Flag.withDescription('Optional account label (e.g. Work, Personal).')),
    harness: Flag.String('harness').pipe(Flag.withDescription('Harness ID (e.g. claude, codex, cursor, antigravity).')),
    cycle: Flag.Literals('cycle', SUBSCRIPTION_BILLING_CYCLES).pipe(
      Flag.withDefault('monthly'),
      Flag.withDescription('Primary billing/rolling window cycle.'),
    ),
    windowSeconds: Flag.Int('window-seconds').pipe(
      Flag.optional,
      Flag.withDescription('Primary window length in seconds (required when --cycle custom).'),
    ),
    unit: Flag.Literals('unit', SUBSCRIPTION_QUOTA_UNITS).pipe(
      Flag.withDefault('usd'),
      Flag.withDescription('Quota measurement unit (usd, tokens, requests, percent).'),
    ),
    limit: Flag.Finite('limit').pipe(Flag.withDescription('Primary quota limit (> 0).')),
    price: Flag.Finite('price').pipe(
      Flag.withDefault(0),
      Flag.withDescription('Monthly subscription price in USD (>= 0).'),
    ),
    resetAt: optionalString('reset-at').pipe(Flag.withDescription('Optional ISO-8601 primary reset timestamp.')),
    secondaryLabel: optionalString('secondary-label').pipe(
      Flag.withDescription('Optional secondary window label (e.g. Weekly).'),
    ),
    secondaryWindowSeconds: Flag.Int('secondary-window-seconds').pipe(
      Flag.optional,
      Flag.withDescription('Secondary window duration in seconds (must be paired with --secondary-limit).'),
    ),
    secondaryLimit: Flag.Finite('secondary-limit').pipe(
      Flag.optional,
      Flag.withDescription('Secondary window quota limit > 0 (must be paired with --secondary-window-seconds).'),
    ),
    secondaryResetAt: optionalString('secondary-reset-at').pipe(
      Flag.withDescription('Optional ISO-8601 secondary reset timestamp.'),
    ),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.subs.add')(function* (options) {
    if (!Number.isFinite(options.limit) || options.limit <= 0) {
      return yield* Effect.fail(new CliFailure({ message: '--limit must be a positive number.' }));
    }
    if (!Number.isFinite(options.price) || options.price < 0) {
      return yield* Effect.fail(new CliFailure({ message: '--price must be >= 0.' }));
    }
    if (options.cycle === 'custom' && Option.isNone(options.windowSeconds)) {
      return yield* Effect.fail(new CliFailure({ message: '--window-seconds is required when --cycle is "custom".' }));
    }
    if (
      Option.isSome(options.windowSeconds) &&
      (options.windowSeconds.value < 1 || options.windowSeconds.value > 31_622_400)
    ) {
      return yield* Effect.fail(new CliFailure({ message: '--window-seconds must be between 1 and 31622400.' }));
    }
    const hasSecWin = Option.isSome(options.secondaryWindowSeconds);
    const hasSecLimit = Option.isSome(options.secondaryLimit);
    if (hasSecWin !== hasSecLimit) {
      return yield* Effect.fail(
        new CliFailure({ message: '--secondary-window-seconds and --secondary-limit must be provided together.' }),
      );
    }
    if (
      Option.isSome(options.secondaryWindowSeconds) &&
      (options.secondaryWindowSeconds.value < 1 || options.secondaryWindowSeconds.value > 31_622_400)
    ) {
      return yield* Effect.fail(
        new CliFailure({ message: '--secondary-window-seconds must be between 1 and 31622400.' }),
      );
    }
    if (Option.isSome(options.secondaryLimit) && options.secondaryLimit.value <= 0) {
      return yield* Effect.fail(new CliFailure({ message: '--secondary-limit must be a positive number.' }));
    }

    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const body: SubscriptionCreateInput = {
      provider: options.provider.trim(),
      planName: options.plan.trim(),
      harness: options.harness.trim(),
      billingCycle: options.cycle,
      quotaUnit: options.unit,
      quotaLimit: options.limit,
      monthlyPriceUsd: options.price,
      ...(Option.isSome(options.account) ? { accountLabel: options.account.value.trim() } : {}),
      ...(Option.isSome(options.windowSeconds) ? { windowSeconds: options.windowSeconds.value } : {}),
      ...(Option.isSome(options.resetAt) ? { resetAt: options.resetAt.value.trim() } : {}),
      ...(Option.isSome(options.secondaryLabel) ? { secondaryWindowLabel: options.secondaryLabel.value.trim() } : {}),
      ...(Option.isSome(options.secondaryWindowSeconds)
        ? { secondaryWindowSeconds: options.secondaryWindowSeconds.value }
        : {}),
      ...(Option.isSome(options.secondaryLimit) ? { secondaryQuotaLimit: options.secondaryLimit.value } : {}),
      ...(Option.isSome(options.secondaryResetAt) ? { secondaryResetAt: options.secondaryResetAt.value.trim() } : {}),
    };

    const response = yield* forgeRequest<{ subscription: SubscriptionView }>({
      baseUrl,
      apiKey,
      path: '/api/subscriptions',
      method: 'POST',
      body,
    });

    const text = options.json
      ? `${JSON.stringify(response, null, 2)}\n`
      : `Created subscription ${response.subscription.id}\n${formatSubscriptionBlock(response.subscription)}\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Create a new subscription plan and quota window in Forge.'));

const report = Command.make(
  'report',
  {
    ...forgeConnectionFlags(),
    id: optionalString('id').pipe(Flag.withDescription('Optional existing subscription ID to update.')),
    provider: Flag.String('provider').pipe(
      Flag.withDescription('Provider name (e.g. anthropic, openai, cursor, google).'),
    ),
    harness: Flag.String('harness').pipe(Flag.withDescription('Harness ID (e.g. claude, codex, cursor, antigravity).')),
    plan: optionalString('plan').pipe(Flag.withDescription('Optional plan name to set/create.')),
    account: optionalString('account').pipe(Flag.withDescription('Optional account label to match.')),
    primaryUsed: Flag.Finite('primary-used').pipe(
      Flag.withAlias('used'),
      Flag.withDescription('Current primary window usage >= 0 (alias: --used).'),
    ),
    primaryLimit: Flag.Finite('primary-limit').pipe(
      Flag.optional,
      Flag.withAlias('limit'),
      Flag.withDescription('Optional primary window quota limit > 0 (alias: --limit).'),
    ),
    primaryResetAt: optionalString('primary-reset-at').pipe(
      Flag.withAlias('reset-at'),
      Flag.withDescription('Optional ISO-8601 primary window reset timestamp (alias: --reset-at).'),
    ),
    secondaryUsed: Flag.Finite('secondary-used').pipe(
      Flag.optional,
      Flag.withDescription('Optional secondary window usage (>= 0).'),
    ),
    secondaryLimit: Flag.Finite('secondary-limit').pipe(
      Flag.optional,
      Flag.withDescription('Optional secondary window quota limit (> 0).'),
    ),
    secondaryResetAt: optionalString('secondary-reset-at').pipe(
      Flag.withDescription('Optional ISO-8601 secondary window reset timestamp.'),
    ),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.subs.report')(function* (options) {
    if (!Number.isFinite(options.primaryUsed) || options.primaryUsed < 0) {
      return yield* Effect.fail(new CliFailure({ message: '--primary-used must be >= 0.' }));
    }
    if (Option.isSome(options.primaryLimit) && options.primaryLimit.value <= 0) {
      return yield* Effect.fail(new CliFailure({ message: '--primary-limit must be > 0.' }));
    }
    if (Option.isSome(options.secondaryUsed) && options.secondaryUsed.value < 0) {
      return yield* Effect.fail(new CliFailure({ message: '--secondary-used must be >= 0.' }));
    }
    if (Option.isSome(options.secondaryLimit) && options.secondaryLimit.value <= 0) {
      return yield* Effect.fail(new CliFailure({ message: '--secondary-limit must be > 0.' }));
    }

    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const snapshot: SubscriptionSnapshotInput = {
      provider: options.provider.trim(),
      harness: options.harness.trim(),
      primaryUsed: options.primaryUsed,
      ...(Option.isSome(options.id) ? { id: options.id.value.trim() } : {}),
      ...(Option.isSome(options.plan) ? { planName: options.plan.value.trim() } : {}),
      ...(Option.isSome(options.account) ? { accountLabel: options.account.value.trim() } : {}),
      ...(Option.isSome(options.primaryLimit) ? { primaryLimit: options.primaryLimit.value } : {}),
      ...(Option.isSome(options.primaryResetAt) ? { primaryResetAt: options.primaryResetAt.value.trim() } : {}),
      ...(Option.isSome(options.secondaryUsed) ? { secondaryUsed: options.secondaryUsed.value } : {}),
      ...(Option.isSome(options.secondaryLimit) ? { secondaryLimit: options.secondaryLimit.value } : {}),
      ...(Option.isSome(options.secondaryResetAt) ? { secondaryResetAt: options.secondaryResetAt.value.trim() } : {}),
    };

    const response = yield* forgeRequest<SubscriptionSnapshotUpsertResponse>({
      baseUrl,
      apiKey,
      path: '/api/agent/subscriptions',
      method: 'POST',
      body: { snapshots: [snapshot] },
    });

    const text = options.json
      ? `${JSON.stringify(response, null, 2)}\n`
      : [
          `Reported ${response.updatedCount} subscription snapshot(s).`,
          ...response.subscriptions.map((sub) => formatSubscriptionBlock(sub)),
        ].join('\n') + '\n';
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Push a live provider quota snapshot to Forge (/api/agent/subscriptions).'));

const deleteCommand = Command.make(
  'delete',
  {
    id: Argument.String('id').pipe(Argument.optional, Argument.withDescription('Subscription ID to delete.')),
    idFlag: optionalString('id').pipe(
      Flag.withDescription('Subscription ID to delete (alternative to positional <id>).'),
    ),
    ...forgeConnectionFlags(),
    json: truth('json', false).pipe(Flag.withDescription('Output raw JSON response.')),
  },
  Effect.fn('cli.subs.delete')(function* (options) {
    const subId = yield* Effect.try({
      try: () => resolvePositionalOrFlagId(options.id, options.idFlag, 'subscription'),
      catch: (error) => (error instanceof CliFailure ? error : new CliFailure({ message: 'Missing subscription ID.' })),
    });
    const baseUrl = yield* resolveForgeUrl(options.url);
    const apiKey = yield* resolveForgeApiKey(options.apiKey);

    const response = yield* forgeRequest<{ deleted: true }>({
      baseUrl,
      apiKey,
      path: `/api/subscriptions/${encodeURIComponent(subId)}`,
      method: 'DELETE',
    });

    const text = options.json ? `${JSON.stringify(response, null, 2)}\n` : `Deleted subscription ${subId}.\n`;
    yield* writeStdout(text);
  }),
).pipe(Command.withDescription('Delete a configured subscription from Forge.'));

export const subs = Command.make('subs').pipe(
  Command.withDescription('Inspect and manage Forge subscription usage and quota windows.'),
  Command.withSubcommands([list, add, report, deleteCommand]),
);
