#!/usr/bin/env bun
import { Cause, Effect, Logger, Runtime } from 'effect';
import { Command } from 'effect/cli';
import { BunRuntime, BunServices } from '@effect/platform-bun';
import { cli } from './app';
import { cliTeardown } from './runtime';
import { collectorVersion } from '../lib/shared/version';

Command.run(cli, { version: collectorVersion }).pipe(
  Effect.tapCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    return Runtime.getErrorReported(Cause.squash(cause)) ? Effect.logError(cause) : Effect.void;
  }),
  Effect.provide(BunServices.layer),
  Effect.provideService(Logger.LogToStderr, true),
  BunRuntime.runMain({ teardown: cliTeardown, disableErrorReporting: true }),
);
