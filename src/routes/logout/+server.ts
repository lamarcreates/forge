import { redirect, type RequestHandler } from '@sveltejs/kit';
import { sessionCookie } from '#lib/server/auth';

export const POST: RequestHandler = ({ cookies, url }) => {
  cookies.delete(sessionCookie, {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: url.protocol === 'https:',
  });
  redirect(303, '/login');
};
