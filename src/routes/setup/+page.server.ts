import { fail, redirect, type Actions, type ServerLoad } from '@sveltejs/kit';
import { sessionCookie, sessionCookieOptions } from '#lib/server/auth';
import { sessionMaxAgeSeconds } from '#lib/server/forge/auth-guard';
import { AuthStoreError, getAuthStore } from '#lib/server/forge/auth-store';
import { extractClientIp } from '#lib/server/forge/rate-limit';

export const load: ServerLoad = async ({ locals }) => {
  const store = getAuthStore();
  await store.ensureEnvAdmin();
  if (store.hasUsers()) {
    redirect(303, locals.dashboardAuthenticated ? '/' : '/login');
  }
  return {};
};

const readFormField = (data: FormData, name: string): string => {
  const entry = data.get(name);
  return typeof entry === 'string' ? entry : '';
};

export const actions: Actions = {
  default: async (event) => {
    const store = getAuthStore();
    await store.ensureEnvAdmin();
    if (store.hasUsers()) {
      return fail(403, {
        message: 'Initial setup has already been completed.',
        username: '',
        email: '',
        displayName: '',
      });
    }

    const data = await event.request.formData();
    const username = readFormField(data, 'username');
    const email = readFormField(data, 'email');
    const displayName = readFormField(data, 'displayName');
    const password = readFormField(data, 'password');
    const confirmEntry = data.get('confirmPassword');
    const confirmPassword = typeof confirmEntry === 'string' ? confirmEntry : null;

    if (confirmPassword !== null && confirmPassword !== password) {
      return fail(400, {
        message: 'Passwords do not match.',
        username,
        email,
        displayName,
      });
    }

    try {
      const result = await store.bootstrapAdmin(
        {
          username,
          email,
          password,
          ...(displayName.trim() ? { displayName } : {}),
        },
        {
          ipAddress: extractClientIp(event),
          userAgent: event.request.headers.get('user-agent'),
        },
      );
      event.cookies.set(sessionCookie, result.token, sessionCookieOptions(event.url, sessionMaxAgeSeconds()));
    } catch (error) {
      if (error instanceof AuthStoreError) {
        return fail(error.status, {
          message: error.message,
          username,
          email,
          displayName,
        });
      }
      throw error;
    }

    redirect(303, '/');
  },
};
