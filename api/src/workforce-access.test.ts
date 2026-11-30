import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {workforceAuthorized} from './workforce-access.js';

test('the Workforce grant is limited to free Studio operations and expires independently',()=>{
 const key=randomBytes(32).toString('base64url'),header='Bearer '+key,id=randomUUID();
 process.env.MOTION_WORKFORCE_TOKEN_SHA256=createHash('sha256').update(key).digest('hex');
 process.env.MOTION_WORKFORCE_TOKEN_EXPIRES_AT=new Date(Date.now()+60_000).toISOString();
 try {
  for(const [verb,path] of [['GET','/jobs/'+id+'/status'],['GET','/app/api/ugc/models'],['POST','/app/api/ugc/drafts'],['POST','/app/api/text-video/plans/'+id+'/draft-copy'],['POST','/app/api/text-video/plans/'+id+'/quote']]) assert.ok(workforceAuthorized(verb,path,header));
  for(const [verb,path] of [['POST','/jobs/'+id+'/retry'],['POST','/jobs/'+id+'/cancel'],['POST','/app/api/ugc/drafts/'+id+'/produce'],['POST','/app/api/text-video/plans'],['POST','/app/api/episodes/'+id+'/publish'],['GET','/app/api/analytics'],['PATCH','/app/api/ugc/drafts/'+id]]) assert.equal(workforceAuthorized(verb,path,header),false);
  assert.equal(workforceAuthorized('GET','/app/api/ugc/models','Bearer '+randomBytes(32).toString('base64url')),false);
  const replacement=randomBytes(32).toString('base64url');
  process.env.MOTION_WORKFORCE_TOKEN_NEXT_SHA256=createHash('sha256').update(replacement).digest('hex');
  process.env.MOTION_WORKFORCE_TOKEN_NEXT_EXPIRES_AT=new Date(Date.now()+60_000).toISOString();
  assert.ok(workforceAuthorized('GET','/app/api/ugc/models','Bearer '+replacement));
  assert.ok(workforceAuthorized('GET','/app/api/ugc/models',header));
  assert.equal(workforceAuthorized('POST','/app/api/ugc/drafts/'+id+'/produce','Bearer '+replacement),false);
  process.env.MOTION_WORKFORCE_TOKEN_EXPIRES_AT=new Date(Date.now()-1000).toISOString();
  assert.ok(workforceAuthorized('GET','/app/api/ugc/models','Bearer '+replacement));
  assert.equal(workforceAuthorized('GET','/app/api/ugc/models',header),false);
 }finally{delete process.env.MOTION_WORKFORCE_TOKEN_NEXT_SHA256;delete process.env.MOTION_WORKFORCE_TOKEN_NEXT_EXPIRES_AT;delete process.env.MOTION_WORKFORCE_TOKEN_SHA256;delete process.env.MOTION_WORKFORCE_TOKEN_EXPIRES_AT;}
});
