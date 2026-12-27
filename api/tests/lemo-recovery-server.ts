// Local HTTP entry point for the worker's recovery integration tests.
import {serve} from '@hono/node-server';
import {Hono} from 'hono';
import pg from 'pg';
import {registerCreative} from '../src/creative-routes.js';
import {releaseGates} from '../src/creative.js';

// Approving a rewrite checks the model list. Answer it here so that no request leaves this machine.
process.env.ANTHROPIC_API_KEY='fixture';
globalThis.fetch=async url=>Response.json(String(url).endsWith('/health')
  ?{service:'lemo-worker',scene_provider_keys:{anthropic:true}}:{has_more:false,data:[{id:'claude-opus-5-6',capabilities:{image_input:{supported:true},structured_outputs:{supported:true}}}]});

// The worker's tests also approve new versions of a clip through the real route.
for(const gate of [...releaseGates().blockers,'LEMO_ENABLED'])process.env[gate]='true';

const pool=new pg.Pool({connectionString:process.env.LEMO_CANCEL_TEST_DATABASE_URL});
if((await pool.query('SELECT current_database() AS name')).rows[0].name!=='lemo_cancelled_test')
  throw Error('An isolated lemo_cancelled_test database is required');
const app=new Hono();
registerCreative(app,pool,{
  guard:async(c,next)=>c.req.header('authorization')==='Bearer local-fixture'?next():c.text('Unauthorized',401),
  prepare:r=>({title_th:r.topic,sfx:[],sources:[],...r.draft}),
});
serve({fetch:app.fetch,hostname:'127.0.0.1',port:0},info=>console.log(info.port));
