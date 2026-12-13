import { redirect } from '@sveltejs/kit';
import { ALL_API_KEY_SCOPES } from '#lib/server/forge/auth-guard';
import { getAuthStore } from '#lib/server/forge/auth-store';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  if (!locals.user || !locals.session) {
    redirect(303, '/login?next=%2Fsettings%2Fapi-keys');
  }
  const store = getAuthStore();
  const keys =
    locals.user.role === 'admin' ? store.listApiKeys() : store.listApiKeys({ createdByUserId: locals.user.id });

  return {
    account: locals.user,
    keys,
    allScopes: ALL_API_KEY_SCOPES,
  };
};
