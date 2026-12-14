import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {Hono} from 'hono';
import {sampleRow} from '../tests/parallax-sample.js';

Object.assign(process.env,{
  OPENAI_API_KEY:'test-key',MOTION_LLM_PROVIDER:'openai',LEMO_DEVELOPMENT:'true',
  PARALLAX_ENABLED:'true',PARALLAX_PRODUCTION:'false',MOTION_LLM_MAX_INPUT_TOKENS:'1000'
});
const {registerStudio}=await import('../tests/studio-fixture.js');

test('Parallax script consent → planner → stored board and review, without artwork or production',async()=>{
  const db=new PGlite();
  const query=async(sql:string,args:any[]=[])=>{
    const r=await db.query<any>(sql,args);
    return {...r,rowCount:r.affectedRows??r.rows.length};
  };
  const originalFetch=globalThis.fetch;
  try{
    const migrations=new URL('../migrations/',import.meta.url);
    for(const file of readdirSync(migrations).filter(n=>n.endsWith('.sql')).sort()){
      await db.exec(readFileSync(new URL(file,migrations),'utf8'));
    }
    const row=sampleRow();
    const storyboard={...row.storyboard,
      narrative:{premise:'A story about a mountain village.',central_question:row.topic,throughline:'A lantern tumbles through the valley.',payoff:'Moonlight illuminates the stream.'},
      sound_policy:{mode:'designed'},shots:row.storyboard.shots.map(s=>({...s,
        continuity:{from:'The same lantern and valley.',to:'The light gradually shifts to the stream.'},
        subjects:[{id:'lantern',description:'A glass lantern that holds the light.'}],
        motion_beats:[{start:0,end:.5,action:'Show the warm lantern.',purpose:'Locate the light source.'},
          {start:.5,end:1,action:'Follow the reflected stars.',purpose:'Carry the story to the next shot.'}]
      }))};
    const {title_th,angle,sources,claims,captions}=row.draft;
    let calls=0;
    globalThis.fetch=async(url,options)=>{
      if(String(url).endsWith('/health'))return Response.json({service:'lemo-worker',scene_provider_keys:{openai:true}});
      if(String(url).endsWith('/v1/models'))return Response.json({data:[{id:row.model}]});
      assert.match(String(url),/\/v1\/responses$/);
      assert.ok(++calls<=2,'Only the script and metadata are approved');
      const body=JSON.parse(String(options?.body));
      assert.equal(body.model,row.model);
      assert.equal(body.reasoning.effort,'medium');
      assert.match(body.instructions,/PARALLAX 2\.5D.*\nWrite for 30 seconds/);
      assert.ok(!body.tools.some((t:any)=>t.name==='draw_scene'));
      const name=calls===1?'plan_story':'submit_episode';
      const args=calls===1?storyboard:{title_th,angle,sources,claims,captions};
      return Response.json({id:'resp_parallax_'+calls,status:'completed',usage:{input_tokens:calls===1?850:100,output_tokens:120},
        output:[{type:'function_call',id:'fc_'+calls,call_id:'call_'+calls,name,arguments:JSON.stringify(args)}]});
    };
    const app=new Hono();
    // As in the Lemo planner test, suppress only the delayed workspace inbox
    // import. The temporary database should never receive unrelated drafts.
    const schedule=globalThis.setTimeout;
    globalThis.setTimeout=((cb:any,ms?:number,...args:any[])=>ms===8000?schedule(()=>{},0):schedule(cb,ms,...args)) as typeof setTimeout;
    try{
      registerStudio(app,{query,connect:async()=>({query,release(){}})} as any,{
        models:[row.model],guard:async(_c,n)=>n(),createJob:async()=>{throw Error('No production approval');},
        validate:()=>[],researchFreshness:()=>[],estimateCredits:()=>0
      });
    }finally{globalThis.setTimeout=schedule;}
    const start=(consent:boolean)=>app.request('/app/api/studio/drafts',{method:'POST',
      headers:{'content-type':'application/json','idempotency-key':'parallax-board-flow-'+String(consent)},
      body:JSON.stringify({topic:row.topic,story_mode:'general',presenter_kind:'context',recurring_character:false,model:row.model,
        creative:row.creative.settings,parallax:row.parallax.settings,parallax_planning_approved:consent,auto_produce:true,characters:[]})});
    assert.equal((await start(false)).status,409);
    assert.equal(calls,0);
    const result=await start(true);
    assert.equal(result.status,201,await result.clone().text());
    const {id}=await result.json() as any;
    const deadline=Date.now()+20000;
    let record:any;
    do{
      await new Promise(r=>setTimeout(r,25));
      record=(await query('SELECT * FROM drafts WHERE id=$1',[id])).rows[0];
    }while(!['ready','failed'].includes(record.status)&&Date.now()<deadline);
    assert.equal(record.status,'ready',JSON.stringify({error:record.error,log:record.log}));
    assert.equal(calls,2);
    assert.equal(record.auto_produce,false);
    assert.equal(record.job_id,null);
    const state=record.creative.parallax;
    assert.equal(state.board.scenes.length,6);
    assert.equal(state.board.settings.scene_brain.reasoning,'xhigh');
    const view=await app.request('/app/api/parallax/'+id);
    assert.equal(view.status,200,await view.clone().text());
    const review=await view.json() as any;
    assert.equal(review.job,null);
    assert.equal(review.board.scenes[0].text,storyboard.script[0].text);
    assert.equal(review.quote.output_images,24);
    assert.equal(review.quote.available,false);
    assert.equal((await query('SELECT count(*)::int AS n FROM creative_calls')).rows[0].n,0);
  }finally{
    globalThis.fetch=originalFetch;
    await db.close();
  }
});
