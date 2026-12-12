import type { Handle, ServerInit } from '@sveltejs/kit/hooks';
import { dashboardPasscode, startHub } from '#hub';
import { createDashboardHandle } from '#lib/server/dashboard-handle';

export const init: ServerInit = () =>
  startHub().catch((error: unknown) => console.error('Could not start the Forge hub:', error));

export const handle: Handle = createDashboardHandle(dashboardPasscode);
