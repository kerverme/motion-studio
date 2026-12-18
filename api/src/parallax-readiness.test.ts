import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readiness} from './parallax-routes.js';

const gates={PARALLAX_ENABLED:'true',PARALLAX_PRODUCTION:'true',LEMO_ENABLED:'true',LEMO_ORIGINAL_STYLE_VERIFIED:'true',
  LEMO_SECURITY_VERIFIED:'true',LEMO_RENDER_VERIFIED:'true',LEMO_V4_VERIFIED:'true',LEMO_SFX_V3_VERIFIED:'true',
  LEMO_THAI_SYNC_VERIFIED:'true',LEMO_COST_VERIFIED:'true',LEMO_CLASSIC_REGRESSION_VERIFIED:'true',LEMO_STYLE_LIBRARY:'cloudbath-original-v1'};

async function check(worker:Record<string,unknown>,driveConnected:boolean){
  const saved={...process.env},fetchBefore=globalThis.fetch;
  Object.assign(process.env,gates);
  const asked:string[]=[];
  globalThis.fetch=(async(url:URL)=>{asked.push(String(url));return new Response(JSON.stringify(worker));}) as typeof fetch;
  try{
    return await readiness({query:async()=>({rowCount:driveConnected?1:0})} as any);
  }finally{
    globalThis.fetch=fetchBefore;
    for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];
    Object.assign(process.env,saved);
    assert.deepEqual(asked.map(u=>new URL(u).pathname),['/parallax-capabilities']);
  }
}
const worker=(delivery:string|null)=>({version:1,ready:delivery!==null,delivery,image:{available:true},music:false});

test('Parallax production needs no Google Drive when the worker delivers to R2',async()=>{
  assert.equal(await check(worker('r2'),false),'');
});

test('Without R2 the worker still needs a connected Google Drive',async()=>{
  assert.equal(await check(worker('drive'),false),'ยังไม่ได้เชื่อม Google Drive');
  assert.equal(await check(worker('drive'),true),'');
});

test('An unready worker blocks production whatever the destination',async()=>{
  assert.match(await check(worker(null),true),/ตรวจการตั้งค่า worker/);
});
