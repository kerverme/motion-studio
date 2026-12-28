// Only the planner holding the database lock may advance a checkpoint.
import { openaiResponse, OpenAICreateRejected, OpenAIReadUnavailable } from './openai-response.js';

type Call = { response_id?: string; result?: any; requested_at?: number };
export type PlannerProvider = 'openai' | 'anthropic' | 'gemini';
type ProviderState = 'queued' | 'in_progress';
type WaitState = ProviderState | 'submitting' | 'retry_read' | 'uncertain' | 'blocked' | 'failed' | 'cancelled';
type Wait = {
  key: string;
  state: WaitState;
  started_at: number;
  provider_status?: ProviderState;
  checked_at?: number;
  next_poll_at?: number;
  failures?: number;
  error?: string;
};

export type PlannerCheckpoint = {
  version: 1;
  provider: PlannerProvider;
  turn: number; // -1 is the pre-planning trend verification
  state?: any;
  legacy?: true;
  calls: Record<string, Call>;
  wait?: Wait;
};

const POLL_MS = 10_000;
const SLOW_MS = 15 * 60_000;
const waitLabels: Record<WaitState | 'slow' | 'studio', string> = {
  studio: 'รอคิวใน Studio',
  submitting: 'กำลังส่งงานให้ OpenAI',
  queued: 'รอคิว OpenAI',
  in_progress: 'กำลังประมวลผล',
  slow: 'รอนานผิดปกติ · กำลังตรวจงานเดิม',
  retry_read: 'ตรวจสถานะสะดุด · กำลังตรวจงานเดิม',
  uncertain: 'ยังยืนยันผลการส่ง OpenAI ไม่ได้',
  blocked: 'เปิดคำขอ OpenAI เดิมไม่ได้',
  failed: 'OpenAI แจ้งว่างานล้มเหลว',
  cancelled: 'OpenAI ยืนยันว่าคำขอถูกยกเลิก',
};

function slowWait(wait: Wait, now: number) {
  return ['queued','in_progress','retry_read'].includes(wait.state) && now-wait.started_at>=SLOW_MS;
}

// The API exposes only status/timestamps. Checkpoints can contain private input
// and response bodies, and are not returned with draft cards.
type PlannerStatus = Pick<Wait,'provider_status'|'checked_at'|'next_poll_at'> & {
  phase: WaitState | 'studio' | 'slow'; label: string; notice?: string; started_at?: number;
};
export function plannerStatus(status: string, wait?: Wait, now=Date.now()): PlannerStatus | null {
  if (status==='queued' && !wait) return {phase:'studio',label:waitLabels.studio};
  if (!wait || !['queued','researching','writing','failed'].includes(status) || !Object.hasOwn(waitLabels,wait.state)) return null;
  // A failed draft no longer waits for the request that was running when it stopped.
  if (status==='failed' && ['submitting','queued','in_progress','retry_read'].includes(wait.state)) return null;
  const slow=slowWait(wait,now);
  const phase=slow && wait.state!=='retry_read'?'slow':wait.state;
  const label=wait.state==='retry_read' && wait.provider_status ? waitLabels[wait.provider_status] : waitLabels[wait.state];
  const retrying=wait.state==='retry_read' && wait.provider_status;
  const notice=slow?waitLabels.slow:retrying?waitLabels.retry_read:undefined;
  return {phase,label,...(notice?{notice}:{}),provider_status:wait.provider_status,started_at:wait.started_at,
    checked_at:wait.checked_at,next_poll_at:wait.next_poll_at};
}

export class PlannerRecoveryError extends Error {}

export function readPlannerCheckpoint(raw: any, provider: PlannerProvider): PlannerCheckpoint | undefined {
  if (raw == null) return;
  const state = raw.state;
  const normal = state && Array.isArray(state.history) && state.history.length > 0 &&
    typeof state.instructions === 'string' && state.active && state.usage &&
    ['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens','web_searches','turns']
      .every(key => Number.isSafeInteger(state.usage[key]) && state.usage[key] >= 0) &&
    Array.isArray(state.research) && Array.isArray(state.seen) && Array.isArray(state.attemptedVerification) &&
    Array.isArray(state.toolFailures) &&
    // A separate Classic drawing brain keeps its own transcript next to the writer's.
    (state.drawing == null || (typeof state.drawing.instructions === 'string' && Array.isArray(state.drawing.history) &&
      ['openai','anthropic','gemini'].includes(state.drawing.provider) && typeof state.drawing.model === 'string'));
  const legacy = !state && raw.legacy === true && raw.provider === 'openai' && raw.turn >= 0 &&
    /^resp_[a-zA-Z0-9_-]+$/.test(raw.calls?.main?.response_id ?? '');
  if (raw.version !== 1 || raw.provider !== provider || !Number.isSafeInteger(raw.turn) || raw.turn < -1 ||
      !raw.calls || typeof raw.calls !== 'object' || Array.isArray(raw.calls) ||
      (!normal && !legacy)) {
    throw new PlannerRecoveryError('อ่านจุดบันทึกรอบของสมองไม่ได้ จึงหยุดก่อนส่งคำขอใหม่');
  }
  return raw;
}

// Each logical operation is unique within its turn. A durable empty receipt means a POST
// may have been accepted. Only a known provider ID or stored foreground result permits replay.
// `paid` marks what a provider accepted or answered: it has to be saved even when the session that holds the lock has
// ended meanwhile. The record made before a request must not be, or two processes could send the same one.
export function plannerCalls(checkpoint: PlannerCheckpoint, save: (event?: string, paid?: boolean) => Promise<void>, log?: {msg:string;at:string}[]) {
  const {calls}=checkpoint;
  const persist = async (event?: string, paid = false) => {
    try { await save(event, paid); }
    catch (e) { throw new PlannerRecoveryError('บันทึกสถานะคำขอของสมองไม่ได้ จึงหยุดก่อนส่งงานต่อ', {cause:e}); }
  };
  return {
    openai(key: string): typeof openaiResponse {
      return async (body, options) => {
        const now=options.now??Date.now;
        const prior=calls[key];
        if (prior?.result) return prior.result;
        let wait=checkpoint.wait?.key===key ? checkpoint.wait : undefined;
        let started=prior?.requested_at??wait?.started_at??now();
        if (prior?.response_id && prior.requested_at==null && Array.isArray(log)) {
          // Older releases timestamped acceptance in the draft log but stored only the ID in calls.
          const event=log.find(e=>e?.msg==='OpenAI รับงานแล้ว กำลังประมวลผลเบื้องหลัง ['+prior.response_id+']');
          const acceptedAt=Date.parse(event?.at??'');
          if (Number.isFinite(acceptedAt) && acceptedAt>0) started=Math.min(started,acceptedAt);
        }
        const setWait = async (state: WaitState, values: Partial<Wait>={}, note?: string, receipt?: string) => {
          const next: Wait={key,state,started_at:started,provider_status:wait?.provider_status,error:note,...values};
          const becameSlow=slowWait(next,now()) && !(wait && slowWait(wait,wait.checked_at??wait.started_at));
          checkpoint.wait=next;
          const changed=wait?.state!==state || wait?.error!==note;
          const event=[changed?waitLabels[state]:undefined, receipt, becameSlow?waitLabels.slow:undefined, changed?note:undefined].filter(Boolean).join(' · ');
          wait=next;
          await persist(event || undefined, !!receipt);
        };
        const schedule = (state: ProviderState, receipt?: string) => {
          const checked_at=now();
          const elapsed=checked_at-started;
          const delay=elapsed>=24*3600_000 ? 15*60_000 : elapsed>=3600_000 ? 60_000 : POLL_MS;
          return setWait(state,{provider_status:state,checked_at,next_poll_at:checked_at+delay},undefined,receipt);
        };
        // What cannot be saved is taken back: the run must not count on more than the record says.
        const keep = async (call: PlannerCheckpoint['calls'][string], write: () => Promise<void>) => {
          const before=calls[key], waited=checkpoint.wait;
          calls[key]=call;
          try { await write(); }
          catch (e) { calls[key]=before; checkpoint.wait=waited; throw e; }
        };
        if (wait && ['failed','blocked','cancelled'].includes(wait.state))
          throw new PlannerRecoveryError(waitLabels[wait.state]+(wait.error?' · '+wait.error:''));
        if (Object.hasOwn(calls,key) && !prior?.response_id) {
          const message='คำขอก่อนหน้าอาจถูกคิดเงินแล้วแต่ไม่มีรหัสตอบกลับ กรุณาตรวจคำขอเดิมก่อนเริ่มใหม่';
          await setWait('uncertain',{},message);
          throw new PlannerRecoveryError(message);
        }
        if (wait?.next_poll_at && wait.next_poll_at>now()) throw new OpenAIReadUnavailable('ยังไม่ถึงเวลาตรวจคำขอเดิม');
        if (!prior) {
          calls[key]={requested_at:started};
          await setWait('submitting');
        }
        let response;
        try {
          response=await openaiResponse(body, {...options,
            // No polling loop and no retries under the Postgres session lock.
            responseId:prior?.response_id,keepAccepted:true,pollOnce:true,retryCreate:false,
            timeoutMs:prior?.response_id ? 5_000 : 15_000,
            onAccepted:async (response_id,status)=>{
              const receipt='OpenAI รับคำขอแล้ว ['+response_id+']';
              await keep({...calls[key],response_id}, () => status==='queued' || status==='in_progress' ? schedule(status,receipt) : persist(receipt, true));
            },
          });
        } catch (e) {
          if (e instanceof PlannerRecoveryError) throw e;
          const message=e instanceof Error ? e.message : 'ตรวจคำขอ OpenAI ไม่สำเร็จ';
          const hasReceipt=!!calls[key]?.response_id;
          if (e instanceof OpenAIReadUnavailable && hasReceipt) {
            const failures=(wait?.failures??0)+1, checked_at=now();
            await setWait('retry_read',{failures,checked_at,next_poll_at:checked_at+Math.min(60_000,POLL_MS*2**(failures-1))},message);
            throw e;
          }
          const rejected=e instanceof OpenAICreateRejected;
          await setWait(hasReceipt?'blocked':rejected?'failed':'uncertain',{checked_at:now()},message);
          throw new PlannerRecoveryError(message,{cause:e});
        }

        // A version-1 receipt can predate the scheduling fields. Recover the original
        // start time from the provider when available.
        const created=response.created_at*1000;
        if (prior && prior.requested_at==null && typeof response.created_at==='number' && created>0 && created<=now()) {
          started=Math.min(started,created);
          calls[key].requested_at=started;
        }
        if (response.status==='queued'||response.status==='in_progress') {
          // The POST's first receipt already includes its poll schedule in the same database write.
          if (prior) await schedule(response.status);
          throw new OpenAIReadUnavailable('OpenAI รับงานแล้ว รอตรวจรหัสเดิมในรอบถัดไป');
        }
        if (response.error || !['completed','incomplete'].includes(response.status)) {
          const code=String(response.error?.code||response.status||'response_failed').replace(/[^a-zA-Z0-9_.-]/g,'').slice(0,80);
          const state=response.status==='cancelled'?'cancelled':'failed';
          await setWait(state,{checked_at:now()},code);
          throw new PlannerRecoveryError(waitLabels[state]+' · '+code);
        }
        // An answer that could not be saved can be read again by the ID of the accepted request.
        await keep({...calls[key],result:response}, () => {
          if (checkpoint.wait?.key===key) delete checkpoint.wait;
          return persist(wait?.provider_status?'อ่านคำตอบ OpenAI เดิมสำเร็จ กำลังทำขั้นถัดไป':undefined);
        });
        return response;
      };
    },
    async foreground(key: string, run: () => Promise<any>) {
      if (Object.hasOwn(calls,key)) {
        if (!calls[key]?.result) throw new PlannerRecoveryError('จุดบันทึกไม่มีผลการเขียนของสมองที่ใช้ต่อได้ คำขอเดิมอาจถูกคิดเงินแล้ว จึงไม่ส่งซ้ำ');
        return calls[key].result;
      }
      calls[key]={};
      await persist();
      const result=await run();
      calls[key]={result};
      // An answer that could not be saved is gone with this process. What stays is a request nobody can vouch for, as saved.
      try { await persist(undefined, true); } catch (e) { calls[key]={}; throw e; }
      return result;
    },
  };
}
