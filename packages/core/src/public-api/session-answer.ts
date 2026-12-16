import { isPublicApiErrorBody } from './answer.ts';

export async function publicApiAnswerEndsSession(response: Response): Promise<boolean> {
  if (response.status !== 401 || response.redirected) return false;
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') return false;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return false;
  }
  return isPublicApiErrorBody(body) && body.code === 'UNAUTHORIZED';
}
