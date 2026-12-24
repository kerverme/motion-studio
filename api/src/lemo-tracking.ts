// One public status for both the job drawer and the working list. A queue row
// can retain the previous attempt's RENDERING stage until a worker claims it.
import {beforeDrawing} from './voice-retry.js';

type Scene = {seg?: string; identity?: string; video_key?: string};
type Activity = {phase?: string; seg?: string; attempt?: number; approval_id?: string};
type Recovery = {state?: string; seg?: string; message?: string; call_id?: string; cancellation_id?: string; recovered_scenes?: string[]};
type Checkpoints = {
  LEMO_ACTIVITY?: Activity; LEMO_RECOVERY?: Recovery; LEMO_REPAIR?: {approval_id?: string};
  LEMO_RENDER?: {scenes?: Scene[]}; LEMO_RECOVERY_INCIDENT?: {error?: string; stage?: string; seg?: string};
  GENERATING_AUDIO?: {narration_key?: string}; BUILDING_TIMELINE?: {timeline_key?: string};
  CAPTION_REPAIR?: unknown; TYPOGRAPHY_REPAIR?: unknown;
};
type Input = {
  status: string; stage: string | null; error: string | null; attempts: number; claimed: boolean;
  stage_results: Checkpoints; planned_scenes?: Scene[]; pending_costs: number; open_voice?: boolean;
};
type Phase = 'queued'|'repairing'|'rendering'|'composing'|'complete'|'failed'|'inspecting'|'awaiting_approval'|'cancelled';
type Action = 'inspect'|'approve'|'approve_voice'|'wait'|'none'|'retry';
// Our own readable reasons. The workers write them without links, keys or request data.
const READABLE=/^(Claude|Gemini|OpenAI|ElevenLabs|หยุดวาดก่อนเกินวงเงินที่อนุมัติ|ยังไม่ได้ส่งคำขอเขียนฉากนี้) /;

const STEPS: Record<string,string> = {checking:'ตรวจผลคำขอเดิม',preparing:'เตรียมงาน',writing:'เขียนโค้ดฉาก',proofing:'เรนเดอร์ภาพตรวจ',reviewing:'ตรวจภาพ',rendering:'เรนเดอร์',
  composing:'ประกอบคลิป',RENDERING:'เรนเดอร์',GENERATING_AUDIO:'เตรียมเสียง',BUILDING_TIMELINE:'จัดลำดับฉาก',
  QUALITY_CHECK:'ตรวจคุณภาพ',UPLOADING_DRIVE:'จัดเก็บคลิป'};

function failureDetail(error: string, step: string, seg: string|null): string {
  const location = seg ? 'ฉาก '+seg : 'งานนี้';
  if (READABLE.test(error)) return location+' · '+error;
  if (/waitForFunction.*Timeout|SceneStartupTimeout|scene.*readiness|scene.*initialization/i.test(error))
    return location+' หยุดตอนเริ่มเรนเดอร์ หน้าแสดงฉากยังไม่พร้อมสร้างเฟรม ตรวจผลคำขอเดิมก่อนซ่อม';
  if (/AmbiguousCall|Matching paid asset/.test(error))
    return location+' ยังยืนยันผลคำขอเดิมไม่ได้ ตรวจไฟล์และสถานะคำขอนั้นก่อนซ่อม';
  if (/timeout|timed out/i.test(error))
    return location+(step==='writing' ? ' ไม่ได้รับคำตอบจากสมองวาดฉากภายในเวลา ตรวจคำขอเดิมก่อนเขียนใหม่'
      : ' เกินเวลารอ ต้องตรวจผลจาก executor ก่อนทราบว่าได้ไฟล์หรือยัง');
  return location+' หยุดที่ขั้น'+(STEPS[step]||'เตรียมผลิต')+' · ตรวจข้อมูลและไฟล์ที่บันทึกไว้';
}

export function lemoTracking(job: Input) {
  const cp=job.stage_results||{}, report=cp.LEMO_RECOVERY||{}, approval=cp.LEMO_REPAIR?.approval_id;
  const activity=cp.LEMO_ACTIVITY;
  const current=activity?.attempt===job.attempts && activity?.approval_id===approval ? activity : undefined;
  const planned=new Set((job.planned_scenes||[]).map(s=>s.seg).filter((seg): seg is string=>!!seg));
  const completed=new Set((cp.LEMO_RENDER?.scenes||[]).filter(s=>s.seg && planned.has(s.seg) && s.identity && s.video_key).map(s=>s.seg));
  const count=completed.size, total=planned.size;
  const fraction=total ? count/total : null;
  const status=(phase:Phase,title:string,detail:string,action:Action,scene:string|null=null,progress:number|null=null,terminal=false)=>({
    phase,title,detail,action,scene,progress,terminal,completed_scenes:count,total_scenes:total,pending_costs:job.pending_costs,
  });
  if(job.status==='READY_TO_POST')return status('complete','เสร็จแล้ว','คลิปพร้อมเปิดดู','none',null,1,true);
  if(job.status==='CANCELLED'){
    const canInspect=!!(cp.GENERATING_AUDIO?.narration_key && cp.BUILDING_TIMELINE?.timeline_key && !cp.CAPTION_REPAIR && !cp.TYPOGRAPHY_REPAIR);
    const restored=report.recovered_scenes||[];
    const summary='กู้ไฟล์ได้ '+restored.length+' ฉาก'+(restored.length?' ('+restored.join(', ')+')':'');
    if(canInspect && report.cancellation_id){
      if(report.state==='inspect')return status('inspecting','กำลังตรวจไฟล์ของงานที่ยกเลิก',
        job.claimed?'กำลังเทียบไฟล์กับคำขอ executor เดิม':'รอ worker ตรวจไฟล์เดิม','wait');
      if(report.state==='awaiting_approval')return status('awaiting_approval','ยกเลิกแล้ว · รอยืนยันใบราคาซ่อม',
        summary+' · ตรวจใบราคางานที่เหลือเพื่อซ่อมต่อ','approve',null,fraction,true);
      const detail=[summary,report.message,report.call_id?'คำขอ '+report.call_id:''].filter(Boolean).join(' · ');
      return status('cancelled','ยกเลิกแล้ว',detail,report.state==='assigned'?'none':'inspect',report.seg||null,fraction,true);
    }
    return status('cancelled','ยกเลิกแล้ว',canInspect?'ตรวจไฟล์จากคำขอเดิมเพื่อกู้ฉากที่เสร็จหลังยกเลิก':'เก็บฉากที่เสร็จแล้วไว้ในงานเดิม',
      canInspect?'inspect':'none',null,fraction,true);
  }
  if(job.status==='FAILED'){
    const incident=cp.LEMO_RECOVERY_INCIDENT;
    if(beforeDrawing(job)){
      // Nothing was drawn, so an earlier inspection had nothing to check. It only replaced the real reason.
      const reason=(report.state?incident?.error:job.error)||'';
      return status('failed',job.open_voice||job.stage==='GENERATING_AUDIO'?'ทำเสียงยังไม่สำเร็จ':'หยุดก่อนเริ่มวาดฉาก',
        READABLE.test(reason)?reason:'งานหยุดที่ขั้น'+(STEPS[job.stage||'']||'เตรียมผลิต')+' · เสียงที่ทำเสร็จแล้วยังเก็บไว้ใช้ต่อ',
        job.open_voice?'approve_voice':'retry',null,null,true);
    }
    const failure=job.error||incident?.error||'';
    const failedScene=/\bScene\s+([\w-]+)\s+failed/i;
    const scene=report.seg||current?.seg||failedScene.exec(failure)?.[1]||incident?.seg||failedScene.exec(incident?.error||'')?.[1]||null;
    if(report.state==='awaiting_approval')return status('awaiting_approval','รอยืนยันใบราคาซ่อม',
      'ตรวจไฟล์เดิมแล้ว ใบราคาแสดงเฉพาะงานที่ยังต้องทำ','approve',scene,fraction,true);
    if(report.state==='running'||report.state==='unknown'||report.state==='assigned'){
      const titles={running:'กำลังติดตามคำขอเดิม',unknown:'ยังยืนยันผลคำขอเดิมไม่ได้',assigned:'ติดตามงานซ่อมที่อนุมัติแล้ว'};
      return status('inspecting',titles[report.state],report.message||'ตรวจสถานะคำขอและไฟล์เดิมก่อนซ่อม',
        report.state==='assigned'?'none':'inspect',scene,null,true);
    }
    return status('failed','พบข้อผิดพลาด',failureDetail(failure,current?.phase||job.stage||incident?.stage||'',scene),
      cp.CAPTION_REPAIR||cp.TYPOGRAPHY_REPAIR?'retry':'inspect',scene,fraction,true);
  }
  if(!job.claimed){
    // The worker keeps the reason while it waits, and removes it when it takes the job again.
    if(READABLE.test(job.error||''))return status('queued','รอลองใหม่',job.error+' · ระบบจะลองใหม่เอง','wait');
    const reason=report.state==='inspect'?'รอ worker ตรวจไฟล์และคำขอเดิม':approval?'ยืนยันใบราคาแล้ว รอ worker รับงานซ่อม':'รอ worker รับงานผลิต';
    return status('queued','รอคิว',reason,'wait');
  }
  if(report.state==='inspect'||current?.phase==='checking')
    return status('inspecting','กำลังตรวจผลคำขอเดิม','กำลังตรวจไฟล์และสถานะของ executor','wait',current?.seg||null);
  const seg=current?.seg||null;
  if(job.status==='QUALITY_CHECK'||job.status==='UPLOADING_DRIVE'||current?.phase==='composing')
    return status('composing','กำลังประกอบคลิป',job.status==='QUALITY_CHECK'?'กำลังตรวจคุณภาพคลิป':
      job.status==='UPLOADING_DRIVE'?'กำลังจัดเก็บคลิปที่ประกอบแล้ว':'กำลังรวมฉากกับเสียงบรรยาย','wait');
  if(current?.phase==='rendering'||(!current && job.status==='RENDERING'))
    return status('rendering','กำลังเรนเดอร์',seg?'กำลังสร้างเฟรมของฉาก '+seg:'กำลังสร้างเฟรมจากโค้ดฉาก','wait',seg,fraction);
  const detail=current?.phase==='writing'?'กำลังเขียนโค้ดฉาก':current?.phase==='proofing'?'กำลังเรนเดอร์ภาพให้สมองตรวจ':
    current?.phase==='reviewing'?'สมองกำลังดูภาพที่ตัวเองวาด':job.status==='GENERATING_AUDIO'?'กำลังเตรียมเสียงบรรยาย':
    job.status==='BUILDING_TIMELINE'?'กำลังจัดลำดับฉากและเสียง':approval?'worker รับงานแล้ว กำลังเตรียมไฟล์สำหรับซ่อม':'worker รับงานแล้ว กำลังเตรียมฉาก';
  return status('repairing',approval?'เริ่มซ่อมฉาก':'กำลังเตรียมฉาก',detail,'wait',seg);
}
