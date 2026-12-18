import { handleHealthRequest } from '#hub';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => handleHealthRequest(event);
