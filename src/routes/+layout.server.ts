import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ locals }) => ({
  passcodeEnabled: locals.passcodeEnabled,
  dashboardAuthenticated: locals.dashboardAuthenticated,
  user: locals.user
    ? {
        id: locals.user.id,
        username: locals.user.username,
        email: locals.user.email,
        displayName: locals.user.displayName,
        role: locals.user.role,
      }
    : null,
});
