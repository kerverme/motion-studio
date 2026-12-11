// Local HTTP entry point for the worker's cancelled-repair integration test.
import {serve} from '@hono/node-server';
import {Hono} from 'hono';
import pg from 'pg';
import {registerCreative} from '../src/creative-routes.js';

const pool=new pg.Pool({connectionString:process.env.LEMO_CANCEL_TEST_DATABASE_URL});
if((await pool.query('SELECT current_database() AS name')).rows[0].name!=='lemo_cancelled_test')
  throw Error('An isolated lemo_cancelled_test database is required');
const app=new Hono();
registerCreative(app,pool,{
  guard:async(c,next)=>c.req.header('authorization')==='Bearer local-fixture'?next():c.text('Unauthorized',401),
  prepare:r=>r,
});
serve({fetch:app.fetch,hostname:'127.0.0.1',port:0},info=>console.log(info.port));
