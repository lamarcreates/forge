import { redirect } from '@sveltejs/kit';
import { getAuthStore } from '#lib/server/forge/auth-store';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  if (!locals.user || !locals.session) {
    redirect(303, '/login?next=%2Fsettings%2Faccount');
  }
  const store = getAuthStore();
  return {
    account: locals.user,
    currentSessionId: locals.session.id,
    sessions: store.listUserSessions(locals.user.id),
    users: locals.user.role === 'admin' ? store.listUsers() : [],
  };
};
