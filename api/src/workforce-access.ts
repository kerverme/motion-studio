import {createHash,timingSafeEqual} from 'node:crypto';

declare module 'hono' { interface ContextVariableMap { workforceRead?: boolean } }

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const draft = new RegExp('^/app/api/(?:text-video/plans|ugc/drafts)/' + uuid + '$','i');
const quote = new RegExp('^/app/api/(?:text-video/plans|ugc/drafts)/' + uuid + '/quote$','i');
const receipts = new RegExp('^/jobs/' + uuid + '/(?:status|assets)$','i');
const reads = new Set(['/app/api/text-video/config','/app/api/text-video/plans','/app/api/ugc/drafts','/app/api/ugc/models']);

export function workforceAuthorized(method:string,path:string,authorization:string) {
  const expected=process.env.MOTION_WORKFORCE_TOKEN_SHA256, expires=Date.parse(process.env.MOTION_WORKFORCE_TOKEN_EXPIRES_AT || '');
  if (!expected || !/^[a-f0-9]{64}$/.test(expected) || !(expires>Date.now())) return false;
  const allowed = method==='GET' ? reads.has(path) || draft.test(path) || receipts.test(path)
    : method==='POST' && (path==='/app/api/ugc/drafts' || quote.test(path));
  const bearer=authorization.match(/^Bearer ([a-zA-Z0-9_-]{32,128})$/)?.[1];
  return Boolean(allowed && bearer && timingSafeEqual(createHash('sha256').update(bearer).digest(),Buffer.from(expected,'hex')));
}
