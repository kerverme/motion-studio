import {createHash, timingSafeEqual} from 'node:crypto';

declare module 'hono' { interface ContextVariableMap { workforceRead?: boolean } }

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const draft = new RegExp('^/app/api/(?:text-video/plans|ugc/drafts)/' + uuid + '$', 'i');
const quote = new RegExp('^/app/api/(?:text-video/plans|ugc/drafts)/' + uuid + '/quote$', 'i');
const draftCopy = new RegExp('^/app/api/text-video/plans/' + uuid + '/draft-copy$', 'i');
const receipt = new RegExp('^/jobs/' + uuid + '/(?:status|assets)$', 'i');
const catalogs = new Set(['/app/api/text-video/config', '/app/api/text-video/plans', '/app/api/ugc/drafts', '/app/api/ugc/models']);

export function workforceAuthorized(method: string, path: string, authorization: string) {
  const allowed = method === 'GET'
    ? catalogs.has(path) || draft.test(path) || receipt.test(path)
    : method === 'POST' && (path === '/app/api/ugc/drafts' || draftCopy.test(path) || quote.test(path));
  const bearer = authorization.match(/^Bearer ([a-zA-Z0-9_-]{32,128})$/)?.[1];
  if (!allowed || !bearer) return false;
  const digest = createHash('sha256').update(bearer).digest();
  return ['MOTION_WORKFORCE_TOKEN', 'MOTION_WORKFORCE_TOKEN_NEXT'].some(slot => {
    const expected = process.env[slot + '_SHA256'] || '';
    const expires = Date.parse(process.env[slot + '_EXPIRES_AT'] || '');
    return expires > Date.now() && /^[a-f0-9]{64}$/.test(expected) &&
      timingSafeEqual(digest, Buffer.from(expected, 'hex'));
  });
}
