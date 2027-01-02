import {quoteCosts,costsByJob} from './clip-costs.js';
import type {Hono,Context,Next} from 'hono';
import type pg from 'pg';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {CreativeSettings,CreativePlan,chooseStyle,estimateCreative,releaseGates,publicStyles,CATEGORIES,LEMO_TYPOGRAPHY_VERSION,hash,undrawable} from './creative.js';
import {continuation,finishedScenes,lastDrawn,pictureSource,sceneStates,startingPoint} from './scene-reuse.js';
import {brainFor,sceneCatalog,SceneBrain} from './lemo-scene-models.js';
import {approveLemoRepair,reviseRepairQuote,repairPricing} from './lemo-repair-approval.js';
import {lemoTracking} from './lemo-tracking.js';
import {retryCreativeJob} from './creative-retry.js';
import {approveVoice,voiceQuote} from './voice-retry.js';
import {STUDIO_DRAFT_BY_ID} from './studio-draft-queries.js';
import {MAX_SCENES,clipLength} from './clip-length.js';
import {LETTERING_VERSION} from './one-world.js';
import {CARDS,known,takenOver} from './photo-people.js';

// `redraw:false` takes a request back while the new version is not approved yet.
const SceneRequest=z.object({seg:z.string().min(1).max(100),note:z.string().trim().max(500).optional()}).strict();
const RedrawRequest=z.union([SceneRequest.extend({redraw:z.literal(false).optional()}).strict(),z.object({scenes:z.array(SceneRequest).min(1).max(100)}).strict()]);
// A request the owner approved a replacement for stays open in the ledger, but nothing waits for it any more.
// Nor does anything wait for the worker's own interrupted composition, or for a lost voice request: a new version pays for its own voice.
const UNRESOLVED=`c.status IN ('reserved','started','uncertain') AND c.provider NOT IN ('infrastructure','elevenlabs') AND NOT EXISTS(SELECT 1 FROM lemo_replaced_calls r WHERE r.call_id=c.id)`;

export function registerCreative(app:Hono,pool:pg.Pool,deps:{guard:(c:Context,n:Next)=>Promise<any>,prepare:(row:any)=>any,signAsset?:(key:string)=>Promise<string|null>}){
  const g=deps.guard;
  const rowFor=async(id:string)=>(await pool.query(STUDIO_DRAFT_BY_ID,[id])).rows[0];
  const rates=()=>{try{return JSON.parse(process.env.MOTION_CREATIVE_RATES_JSON||'{}');}catch{return {};}};
  app.get('/app/api/creative/scene-models',g,async c=>{
    const refresh=c.req.query('refresh')==='1';
    return c.json(Object.fromEntries(await Promise.all((['openai','gemini','anthropic'] as const).map(async p=>[p,await sceneCatalog.options(p,refresh)]))));
  });
  app.get('/app/api/creative/capabilities',g,c=>c.json({...releaseGates(),styles:publicStyles(),defaults:{mode:process.env.LEMO_DEFAULT_STYLE_MODE||'auto',tts_model:process.env.MOTION_DEFAULT_TTS_MODEL||'eleven_v4',sfx_model:process.env.MOTION_DEFAULT_SFX_MODEL||'eleven_text_to_sound_v3'}}));
  app.get('/app/api/creative/:id/estimate',g,async c=>{
    const r=await rowFor(c.req.param('id'));if(!r?.creative||r.creative.parallax||r.status!=='ready')return c.json({error:'Draft must be ready for review'},409);
    try{
      const pkg=deps.prepare(r),q=estimateCreative(r,pkg,rates());
      const models:Record<string,string|undefined>={
        coding:'scene_brain' in q?q.scene_brain?.model:undefined,narration:pkg.voice?.model_id,
        sfx:pkg.sfx?.[0]?.model_id||'eleven_text_to_sound_v3',music:pkg.music?.model_id||'music_v1',
        compute:r.creative.engine==='lemo'?'Canvas2D':'Classic'
      };
      // Derived reporting data is never part of an approval or its signature.
      const drawn=r.creative.engine==='lemo'?await lastDrawn(pool,r.creative):null;
      const next={...pkg,creative:{...r.creative,visual_version:q.visual_version,stage_version:q.stage_version}},requests=drawn&&continuation(next,drawn).scene_repairs;
      const scenes=drawn?sceneStates(next,drawn).map(s=>({...s,note:requests![s.seg]?.note})):undefined;
      const attempts=2*(scenes||[]).filter(s=>s.state!=='kept').length;
      const costs=quoteCosts(r,{...q,items:q.items.map(i=>({...i,model:models[i.category],
        ...(scenes&&i.category==='coding'?{units:attempts,estimated_usd:i.estimated_usd&&i.estimated_usd*attempts/i.quantity}:{})}))});
      return c.json({...q,costs,...(scenes?{scenes}:{}),quote_hash:hash(q),gates:releaseGates()});
    }catch(e){return c.json({error:String(e)},422);}
  });
  app.patch('/app/api/creative/:id',g,async c=>{
    const b=await c.req.json(),cl=await pool.connect();
    try{
      await cl.query('BEGIN');const r=(await cl.query(STUDIO_DRAFT_BY_ID + ' FOR UPDATE',[c.req.param('id')])).rows[0];
      if(!r?.creative||r.creative.parallax||r.status!=='ready')throw Error('Only ready drafts can be edited');
      const settings=CreativeSettings.parse({...r.creative.settings,...b.settings});
      const writer=r.creative.settings.writing_brain??(settings.writing_brain?{
        provider:r.model?.startsWith('claude-')?'anthropic':'openai',model:r.model,reasoning:r.reasoning||(r.model?.startsWith('claude-')?'auto':'medium')
      }:null);
      if(settings.engine!==r.creative.engine||hash(settings.writing_brain??null)!==hash(writer))
        throw Error('เปลี่ยนสมองเขียนบทด้วยการเขียนใหม่เท่านั้น');
      if(settings.story_form!==(r.creative.settings.story_form??undefined))throw Error('เปลี่ยนรูปแบบเรื่องด้วยการเขียนใหม่เท่านั้น');
      if(settings.engine==='lemo'&&settings.scene_brain)await sceneCatalog.verify(settings.scene_brain);
      if(settings.mode==='auto')delete settings.manual_style;
      if(settings.locked){settings.mode='manual';settings.manual_style=b.settings?.manual_style||r.creative.selection.selected.id;}
      if(r.creative.settings.locked&&b.settings?.manual_style&&b.settings.manual_style!==r.creative.settings.manual_style)throw Error('Unlock the style first');
      const board=structuredClone(r.storyboard);
      if(b.script){if(r.creative.engine!=='lemo')throw Error('Use Classic rewrite to keep its artwork synchronized');board.script=z.array(z.object({id:z.string(),text:z.string().min(3).max(500),beat:z.enum(['hook','rehook','info','payoff','cta'])}).strict()).min(1).max(clipLength(r.target_seconds).max_scenes).parse(b.script);}
      const plan=CreativePlan.parse(b.plan||board.creative);
      if(r.creative.settings.locked&&hash(plan.identity)!==hash(r.storyboard.creative.identity))throw Error('Unlock the film identity before editing it');
      const selection=chooseStyle(plan,settings,board.script);
      if(r.creative.settings.locked&&selection.selected.id!==r.creative.selection.selected.id)throw Error('Locked identity cannot change');
      // A changed story cannot inherit semantic confidence from an earlier revision.
      if(b.script&&hash(b.script)!==hash(r.storyboard.script)){selection.low_confidence=true;selection.selected.confidence=0;}
      board.creative=plan;
      const creative={...r.creative,settings,selection,engine:settings.engine,edited:true};
      const draft={...r.draft,script:board.script,storyboard:board};
      await cl.query('UPDATE drafts SET creative=$2,storyboard=$3,draft=$4,updated_at=now() WHERE id=$1',[r.id,JSON.stringify(creative),JSON.stringify(board),JSON.stringify(draft)]);
      await cl.query('COMMIT');return c.json({ok:true,creative,storyboard:board});
    }catch(e){await cl.query('ROLLBACK');return c.json({error:String(e)},422);}finally{cl.release();}
  });
  app.post('/app/api/creative/:id/approve',g,async c=>{
    const advanced=z.object({revision:z.string(),quote_hash:z.string(),max_usd:z.number().positive().max(1000),allocations:z.record(z.number().min(0).max(1000)),unknown_ack:z.boolean(),style_ack:z.boolean().default(false)}).strict();
    const simple=z.object({revision:z.string(),quote_hash:z.string(),confirm:z.literal(true)}).strict();
    const parsed=z.union([simple,advanced]).safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success)return c.json({error:'Invalid approval'},422);
    const input=parsed.data,cl=await pool.connect();
    try{
      await cl.query('BEGIN');const r=(await cl.query(STUDIO_DRAFT_BY_ID + ' FOR UPDATE',[c.req.param('id')])).rows[0];
      if(!r?.creative||r.creative.parallax)throw Error('No creative project');
      const old=(await cl.query('SELECT job_id,quote FROM creative_approvals WHERE draft_id=$1 AND revision=$2',[r.id,input.revision])).rows[0];
      if(old?.job_id){if(hash(old.quote)!==input.quote_hash)throw Error('Approval does not match the saved quote');await cl.query('COMMIT');return c.json({id:old.job_id,duplicate:true});}
      if(r.status!=='ready')throw Error('Draft is not ready');
      if(r.creative.engine==='lemo'&&!releaseGates().enabled)throw Error('Lemo release gates are not cleared; development previews use mocks');
      if(r.creative.reference_job){
        const pending=await cl.query(`SELECT 1 FROM creative_calls c WHERE c.job_id IN ($1,(SELECT nullif(package->'creative'->>'reference_job','')::uuid FROM jobs WHERE id=$1))
          AND ${UNRESOLVED} LIMIT 1`,[r.creative.reference_job]);
        if(pending.rowCount)throw Error('กรุณาตรวจผลคำขอของงานต้นทางด้วยปุ่มซ่อมก่อนเริ่มเวอร์ชันใหม่');
      }
      const pkg=deps.prepare(r),q=estimateCreative(r,pkg,rates());
      if(q.revision!==input.revision||hash(q)!==input.quote_hash)throw Error('Story, rates or settings changed; review a new quote');
      if(r.creative.engine==='lemo'&&r.creative.settings.scene_brain){
        const settings=CreativeSettings.parse(r.creative.settings);
        if(settings.writing_brain&&(settings.writing_brain.model!==r.model||settings.writing_brain.reasoning!==(r.reasoning||(settings.writing_brain.provider==='anthropic'?'auto':'medium'))))
          throw Error('สมองเขียนบทไม่ตรงกับร่างที่บันทึกไว้');
        await sceneCatalog.verify(r.creative.settings.scene_brain);
      }
      let b:z.infer<typeof advanced>;
      if('confirm' in input){
        const recommendation='lemo_approval' in q?q.lemo_approval:q.classic_approval;
        if(!recommendation.available)throw Error(recommendation.reason);
        // The single confirmation acknowledges the displayed quote, including its
        // unknown-price and style notices. No client-supplied allocations are trusted.
        b={revision:input.revision,quote_hash:input.quote_hash,max_usd:recommendation.max_usd,allocations:recommendation.allocations,unknown_ack:true,style_ack:true};
      }else{
        const reason=undrawable(r.creative,pkg.script);
        if(reason)throw Error(reason);
        b=input;
      }
      if(q.unknown.length&&!b.unknown_ack)throw Error('Unknown prices require explicit bounded approval');
      if(r.creative.selection.low_confidence&&!b.style_ack)throw Error('Review uncertain style selection first');
      if(b.max_usd>r.creative.settings.max_usd)throw Error('Approval exceeds the project budget');
      if(Object.keys(b.allocations).some(k=>!CATEGORIES.includes(k as any)))throw Error('Unknown cost category');
      if(Object.values(b.allocations).reduce((a,v)=>a+v,0)>b.max_usd+.000001)throw Error('Allocations exceed budget');
      for(const item of q.items)if(item.quantity>0&&(!(b.allocations[item.category]>0)||b.allocations[item.category]+1e-9<(item.estimated_usd||0)))throw Error(`Insufficient allocation for ${item.category}`);
      const episode=(await cl.query("INSERT INTO episodes(topic,title_th,status) VALUES($1,$2,'NEW') RETURNING id",[r.topic,pkg.title_th])).rows[0];
      const approval=(await cl.query('INSERT INTO creative_approvals(draft_id,revision,quote,allocations,max_usd,unknown_ack) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[r.id,q.revision,JSON.stringify(q),JSON.stringify(b.allocations),b.max_usd,b.unknown_ack])).rows[0];
      pkg.creative={...r.creative,approval_id:approval.id,revision:q.revision,allocations:b.allocations,max_usd:b.max_usd,rates:rates(),planning_usage:r.usage,model:r.model,reasoning:r.reasoning};
      if(r.creative.engine==='lemo'){
        const drawn=await lastDrawn(cl,r.creative);
        pkg.creative.visual_version=q.visual_version;
        if(q.stage_version){
          pkg.creative.stage_version=q.stage_version;
          const earlier=await takenOver(cl,r);
          if(earlier)pkg.creative.earlier=earlier;
        }
        Object.assign(pkg.creative,drawn?continuation(pkg,drawn):{typography_version:LEMO_TYPOGRAPHY_VERSION});
        pkg.creative.character_notes=r.storyboard.character_notes;
        pkg.creative.writing_brain=q.writing_brain;
        pkg.creative.scene_review=q.scene_review;
        pkg.creative.drawing_rates=q.drawing_rates;
        pkg.creative.scene_brain=brainFor(r.creative,r.model);pkg.creative.render_receipt_version=1;}
      const job=(await cl.query("INSERT INTO jobs(episode_id,kind,status,package,package_sha256,idempotency_key) VALUES($1,$2,'NEW',$3,$4,$5) RETURNING id",[episode.id,r.creative.engine==='lemo'?'lemo':'episode',JSON.stringify(pkg),hash(pkg),'creative:'+r.id+':'+q.revision])).rows[0];
      if(r.creative.reference_job){
        await cl.query('INSERT INTO creative_job_references(job_id,reference_id,name,look,reference_image,image_hash) SELECT $1,reference_id,name,look,reference_image,image_hash FROM creative_job_references WHERE job_id=$2',[job.id,r.creative.reference_job]);
      }else{
        // Of a person from the first weeks only a small picture is stored. It is better than none. An older draft can have two cards with one name, and one of them is gone.
        const refs=(await cl.query(`SELECT DISTINCT ON (c.id) c.id,known.name,c.look,COALESCE(c.reference_image,c.thumb) AS reference_image FROM ${CARDS('$1')}`,[known(r.characters||[])])).rows;
        for(const ref of refs)if(ref.reference_image)await cl.query('INSERT INTO creative_job_references(job_id,reference_id,name,look,reference_image,image_hash) VALUES($1,$2,$3,$4,$5,$6)',[job.id,ref.id,ref.name,ref.look,ref.reference_image,hash(ref.reference_image)]);
      }
      await cl.query('UPDATE creative_approvals SET job_id=$2 WHERE id=$1',[approval.id,job.id]);
      await cl.query('INSERT INTO scripts(episode_id,segments,full_text) VALUES($1,$2,$3)',[episode.id,JSON.stringify(pkg.script),pkg.script.map((s:any)=>s.text).join(' ')]);
      for(let i=0;i<pkg.storyboard.length;i++)await cl.query('INSERT INTO scenes(episode_id,seg_id,position,storyboard) VALUES($1,$2,$3,$4)',[episode.id,pkg.storyboard[i].seg,i,JSON.stringify(pkg.storyboard[i])]);
      for(const s of pkg.sources)await cl.query('INSERT INTO research_sources(episode_id,url,publisher,claim,collected) VALUES($1,$2,$3,$4,$5)',[episode.id,s.url,s.publisher||null,s.claim||null,s.collected||null]);
      await cl.query("UPDATE drafts SET status='submitted',job_id=$2,episode_id=$3,updated_at=now() WHERE id=$1",[r.id,job.id,episode.id]);
      await cl.query('COMMIT');return c.json({id:job.id,episode_id:episode.id},201);
    }catch(e){await cl.query('ROLLBACK');return c.json({error:String(e)},409);}finally{cl.release();}
  });
  app.post('/app/api/creative/:id/regenerate-scene',g,async c=>{
    const input=RedrawRequest.safeParse(await c.req.json().catch(()=>null));
    if(!input.success)return c.json({error:'บอกสิ่งที่ต้องแก้ได้ไม่เกิน 500 ตัวอักษร'},422);
    const b=input.data,wanted='scenes' in b?b.scenes:[b],cl=await pool.connect();
    const refuse=async(error:string,status:409|422=409)=>{await cl.query('ROLLBACK');return c.json({error},status);};
    try{
      await cl.query('BEGIN');const r=(await cl.query(STUDIO_DRAFT_BY_ID + ' FOR UPDATE',[c.req.param('id')])).rows[0];
      const planned:string[]=r?.creative?.engine==='lemo'&&!r.creative.parallax?(r.creative.selection?.plan.scenes||[]).map((s:any)=>s.seg):[];
      if(!wanted.every(({seg})=>planned.includes(seg)))return await refuse('Unknown Lemo scene',422);
      // A version that is not approved yet collects every request. A produced one stays as it is, so it gets a new draft.
      const open=r.status==='ready'&&!r.job_id&&r.creative.reference_job;
      if(!r.job_id&&!open)return await refuse('ฉากนี้ยังไม่เคยผลิต แก้รายละเอียดฉากแล้วยืนยันผลิตได้เลย');
      if(!open){
        const unresolved=await cl.query(`SELECT 1 FROM creative_calls c WHERE c.job_id=ANY($1::uuid[]) AND ${UNRESOLVED} LIMIT 1`,[[r.job_id,r.creative.reference_job].filter(Boolean)]);
        if(unresolved.rowCount)return await refuse('กรุณาซ่อมต่อจากจุดที่บันทึกไว้ เพื่อตรวจผลคำขอเดิมก่อนสร้างฉากใหม่');
      }
      const source=open?(await cl.query('SELECT id,error,package,stage_results FROM jobs WHERE id=$1',[open])).rows[0]:await pictureSource(cl,r.job_id);
      if(!source)return await refuse('ไม่พบเวอร์ชันก่อนของคลิปนี้');
      const before=source.package?.creative||{},drawn=(await lastDrawn(cl,{...r.creative,reference_job:source.id}))!;
      const nonces={...r.creative.scene_nonces},repairs={...r.creative.scene_repairs};
      const restore=(target:any,saved:any,seg:string)=>{if(saved?.[seg]===undefined)delete target[seg];else target[seg]=saved[seg];};
      if('redraw' in b&&b.redraw===false){
        if(!open)return await refuse('ยกเลิกได้เฉพาะเวอร์ชันที่ยังไม่ยืนยันผลิต');
        restore(nonces,before.scene_nonces,b.seg);restore(repairs,before.scene_repairs,b.seg);
      }else for(const {seg,note} of wanted){
        // Continue from the code behind the scene in the clip. A scene that never rendered has only its newest code,
        // and a repair that failed its own proof is not that.
        const job=drawn.get(seg)!,seen=finishedScenes(job).get(seg),newest=seen?.source_key?seen:(await cl.query(`SELECT storage_key AS source_key FROM assets WHERE job_id=$1 AND kind='lemo_source'
          AND meta->>'seg'=$2 AND storage_key IS DISTINCT FROM $3 ORDER BY id DESC LIMIT 1`,[job.id,seg,job.stage_results?.LEMO_REVIEW?.[seg]?.rejected??null])).rows[0];
        // What the owner asked for stays until a picture answers it or new words replace it.
        const start=startingPoint(job,seg),waiting=nonces[seg]===before.scene_nonces?.[seg]?start:repairs[seg];
        nonces[seg]=randomUUID();
        repairs[seg]={...(newest?{error:source.error?.startsWith(`Scene ${seg} failed`)?source.error:undefined,source_key:newest.source_key,video_key:seen?.video_key}:start),
          note:note||waiting?.note};
      }
      const creative={...r.creative,reference_job:source.id,reference_visual_version:Number(before.visual_version||1),scene_nonces:nonces,scene_repairs:repairs};
      if(open){
        await cl.query('UPDATE drafts SET creative=$2,updated_at=now() WHERE id=$1',[r.id,JSON.stringify(creative)]);
        await cl.query('COMMIT');return c.json({id:r.id,requires_approval:true});
      }
      // Immutable old job/package; a new reviewable draft reuses audio and every unchanged scene.
      const copy=(await cl.query(`INSERT INTO drafts(topic,note,status,parent_id,model,reasoning,story_mode,source_text,characters,storyboard,draft,research,research_job_id,creative,narration_style,narration_custom,presenter_kind,director_version,presentation_version,usage,target_seconds)
        VALUES($1,$2,'ready',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,[r.topic,r.note,r.id,r.model,r.reasoning,r.story_mode,r.source_text,JSON.stringify(r.characters||[]),JSON.stringify(r.storyboard),JSON.stringify(r.draft),JSON.stringify(r.research||[]),r.research_job_id||r.id,JSON.stringify(creative),r.narration_style,r.narration_custom,r.presenter_kind,r.director_version,r.presentation_version,JSON.stringify(r.usage||{}),clipLength(r.target_seconds).seconds])).rows[0];
      await cl.query('COMMIT');return c.json({id:copy.id,requires_approval:true},201);
    }catch(e){await cl.query('ROLLBACK');throw e;}finally{cl.release();}
  });
  app.get('/app/api/creative/jobs/:id',g,async c=>{
    const r=(await pool.query(`SELECT id,kind,status,stage,progress,error,result,stage_results,qa_report,attempts,updated_at,
      (locked_by IS NOT NULL AND locked_until>now()) IS TRUE AS claimed,package->'creative' AS creative
      FROM jobs WHERE id=$1 AND package ? 'creative'`,[c.req.param('id')])).rows[0];
    if(!r)return c.json({error:'Not found'},404);
    const recovery=r.stage_results?.LEMO_RECOVERY;
    if(recovery?.state==='awaiting_approval')recovery.pricing=repairPricing(recovery.quote);
    c.header('Cache-Control','no-store');
    const summary=r.kind==='lemo' && c.req.query('view')==='tracking';
    const calls=(await pool.query(summary?'SELECT actual_usd,status FROM creative_calls WHERE job_id=$1':
      'SELECT call_key,provider,model,category,reserved_usd,actual_usd,status,usage,provider_id FROM creative_calls WHERE job_id=$1 ORDER BY created_at',[r.id])).rows;
    const voice_quote=r.kind==='lemo_director'?null:await voiceQuote(pool,r);
    const tracking=r.kind==='lemo'?lemoTracking({...r,planned_scenes:r.creative.selection?.plan?.scenes,open_voice:!!voice_quote,
      pending_costs:calls.filter(call=>call.actual_usd==null && ['started','uncertain','complete'].includes(call.status)).length}):undefined;
    const records=(await pool.query(summary?"SELECT id,kind,storage_key,meta FROM assets WHERE job_id=$1 AND kind IN ('preview','scene_proof') ORDER BY id":
      'SELECT id,kind,storage_key,meta FROM assets WHERE job_id=$1',[r.id])).rows;
    const assets=await Promise.all(records.map(async a=>({...a,url:deps.signAsset?await deps.signAsset(a.storage_key):null})));
    const costs=r.status==='READY_TO_POST'?(await costsByJob(pool,[r.id])).get(r.id):undefined;
    if(summary)return c.json({id:r.id,status:r.status,tracking,voice_quote,costs,stage_results:{LEMO_RECOVERY:recovery,LEMO_REVIEW:r.stage_results?.LEMO_REVIEW},
      result:r.status==='READY_TO_POST'?r.result:null,assets});
    return c.json({...r,tracking,voice_quote,calls,assets,costs});
  });
  app.post('/app/api/creative/jobs/:id/cancel',g,async c=>{
    const r=await pool.query("UPDATE jobs SET status='CANCELLED',updated_at=now() WHERE id=$1 AND package ? 'creative' AND kind<>'lemo_director' AND status NOT IN ('READY_TO_POST','CANCELLED') RETURNING id",[c.req.param('id')]);
    return c.json({cancelled:!!r.rowCount,note:'Already submitted provider requests may still incur costs; completed assets are retained'});
  });
  app.post('/app/api/creative/jobs/:id/retry',g,async c=>{
    const result=await retryCreativeJob(pool,c.req.param('id'));
    return c.json(result,result.ok?200:409);
  });
  app.post('/app/api/creative/jobs/:id/inspect',g,async c=>{
    const result=await retryCreativeJob(pool,c.req.param('id'),true);
    return c.json(result,result.ok?200:409);
  });
  app.post('/app/api/creative/jobs/:id/repair-quote',g,async c=>{
    const input=z.object({revision:z.string().regex(/^[a-f0-9]{64}$/),rewrite:z.array(z.string()).max(MAX_SCENES),scene_brain:SceneBrain}).strict().safeParse(await c.req.json().catch(()=>null));
    if(!input.success)return c.json({error:'ข้อมูลใบราคาซ่อมไม่ครบ'},422);
    try{return c.json(await reviseRepairQuote(pool,c.req.param('id'),input.data.revision,input.data.rewrite,input.data.scene_brain));}
    catch(e){return c.json({error:e instanceof Error?e.message:String(e)},409);}
  });
  app.post('/app/api/creative/jobs/:id/approve-repair',g,async c=>{
    const input=z.object({revision:z.string().regex(/^[a-f0-9]{64}$/),price_hash:z.string().regex(/^[a-f0-9]{64}$/),confirm:z.literal(true)}).strict().safeParse(await c.req.json().catch(()=>null));
    if(!input.success)return c.json({error:'กรุณายืนยันใบราคาซ่อม'},422);
    try{return c.json(await approveLemoRepair(pool,c.req.param('id'),input.data.revision,input.data.price_hash));}
    catch(e){return c.json({error:e instanceof Error?e.message:String(e)},409);}
  });
  app.post('/app/api/creative/jobs/:id/approve-voice',g,async c=>{
    const input=z.object({revision:z.string().regex(/^[a-f0-9]{64}$/),confirm:z.literal(true)}).strict().safeParse(await c.req.json().catch(()=>null));
    if(!input.success)return c.json({error:'กรุณายืนยันราคาคำขอเสียงใหม่'},422);
    try{return c.json(await approveVoice(pool,c.req.param('id'),input.data.revision));}
    catch(e){return c.json({error:e instanceof Error?e.message:String(e)},409);}
  });
  for(const [route,repairStage,usual,versionField] of [
    ['repair-captions','CAPTION_REPAIR','kanit-portrait-v2','caption_version'],
    ['repair-typography','TYPOGRAPHY_REPAIR',LEMO_TYPOGRAPHY_VERSION,'typography_version'],
  ] as const) app.post('/app/api/creative/jobs/:id/'+route,g,async c=>{
    const fullText=route==='repair-typography',cl=await pool.connect();
    try{
      await cl.query('BEGIN');
      const job=(await cl.query("SELECT * FROM jobs WHERE id=$1 AND kind='lemo' FOR UPDATE",[c.req.param('id')])).rows[0];
      if(!job)throw Error('Lemo job not found');
      const version=!fullText&&job.package?.creative?.stage_version?LETTERING_VERSION:usual;
      const stages=job.stage_results||{};
      if(stages[repairStage]?.version===version||stages.RENDERING?.[versionField]===version){
        await cl.query('COMMIT');return c.json({id:job.id,duplicate:true,status:job.status,[versionField]:version});
      }
      if(job.status!=='READY_TO_POST'||(job.locked_until&&new Date(job.locked_until).getTime()>Date.now()))throw Error('Only completed, unlocked jobs can repair text');
      const episode=(await cl.query('SELECT ui_status FROM episodes WHERE id=$1 FOR UPDATE',[job.episode_id])).rows[0];
      if(episode?.ui_status!=='ready')throw Error('Only clips in Ready can repair text');
      if((await cl.query("SELECT 1 FROM publish_log WHERE episode_id=$1 AND status IN ('pending','sent') LIMIT 1",[job.episode_id])).rowCount)throw Error('This clip has a publication; review it before replacing the video');
      const scenes=stages.LEMO_RENDER?.scenes||[],plan=job.package?.creative?.selection?.plan?.scenes||[];
      if(!plan.length||!plan.every((s:any)=>scenes.some((r:any)=>r.seg===s.seg&&r.video_key&&r.identity&&(!fullText||r.source_key)))||!stages.GENERATING_AUDIO?.narration_key||!stages.BUILDING_TIMELINE?.timeline_key||!stages.UPLOADING_DRIVE?.folder_name)throw Error('Saved scene videos, audio, timeline and delivery are required; no paid regeneration');
      const previous=Object.fromEntries(['RENDERING','QUALITY_CHECK','UPLOADING_DRIVE','UPLOADING_DRIVE_partial',...(fullText?['LEMO_RENDER','CAPTION_REPAIR']:[])].map(k=>[k,stages[k]]));
      for(const key of Object.keys(previous))delete stages[key];
      stages[repairStage]={version,requested_at:new Date().toISOString(),previous,previous_qa:job.qa_report};
      stages.UPLOADING_DRIVE_partial={folder_name:previous.UPLOADING_DRIVE.folder_name+'_'+version};
      await cl.query("UPDATE jobs SET status='NEW',stage='RENDERING',progress=.25,stage_results=$2,error=NULL,locked_by=NULL,locked_until=NULL,finished_at=NULL,updated_at=now() WHERE id=$1",[job.id,JSON.stringify(stages)]);
      await cl.query("INSERT INTO job_events(job_id,status,level,message,data) VALUES($1,'NEW','info',$2,$3)",[job.id,fullText?'All scene text repair queued; saved source and audio retained':'Caption-only repair queued; saved scenes and audio retained',JSON.stringify({[versionField]:version})]);
      await cl.query('COMMIT');return c.json({id:job.id,[versionField]:version,reuses_scenes:!fullText,reuses_source:fullText,reuses_audio:true},202);
    }catch(e){await cl.query('ROLLBACK');return c.json({error:String(e)},409);}finally{cl.release();}
  });
  app.post('/app/api/creative/jobs/:id/reconcile',g,async c=>{
    const b=z.object({call_key:z.string().min(1).max(160),actual_usd:z.number().min(0).max(10000),receipt:z.string().min(8).max(2000)}).strict().safeParse(await c.req.json());
    if(!b.success)return c.json({error:'A completed call, actual amount and receipt reference are required'},422);
    // Owner-supplied invoice evidence is labelled separately from provider usage.
    // An ambiguous request without assets cannot be cleared just by declaring a cost.
    const r=await pool.query("UPDATE creative_calls SET actual_usd=$3,status='reconciled',usage=coalesce(usage,'{}')||$4::jsonb,updated_at=now() WHERE job_id=$1 AND call_key=$2 AND status IN ('complete','reconciled') RETURNING actual_usd,reserved_usd",[c.req.param('id'),b.data.call_key,b.data.actual_usd,JSON.stringify({reconciliation_source:'owner_receipt',receipt:b.data.receipt})]);
    return r.rowCount?c.json({ok:true,over_reservation:Number(r.rows[0].actual_usd)>Number(r.rows[0].reserved_usd)}):c.json({error:'Reconcile provider outcome and restore missing assets first'},409);
  });
}
