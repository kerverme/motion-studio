import { openaiResponse, OpenAIReadUnavailable } from '../openai-response.js';
import { rankedWebResults, webSearchSources } from './top-five-results.js';
import type { Queryable } from './store.js';

// Earlier workers retrieved background responses without include[]. On an idle tick,
// restore one empty result from its original receipts. There is no provider-create path here.
export async function recoverTopFiveEvidence(db: Queryable) {
  const run = (
    await db.query(
      `SELECT r.id,r.request,j.checkpoint,c.response_id,c.created_at,c.api_usage->'response' AS saved
       FROM trend_research_runs r JOIN trend_alexandria_jobs j ON j.run_id=r.id
       JOIN trend_provider_calls c ON c.research_run_id=r.id AND c.call_key=r.id::text||':top_five'
       WHERE r.request->>'mode'='web_top5' AND j.state='partial' AND r.status='partial'
         AND r.eligible_count=0 AND NOT (r.details ? 'source_report')
         AND c.status='done' AND c.response_id=c.api_usage#>>'{response,id}' AND c.api_usage#>>'{response,status}'='completed'
         AND (r.details->>'web_recheck_after' IS NULL OR (r.details->>'web_recheck_after')::timestamptz<=now())
       ORDER BY r.finished_at DESC LIMIT 1`
    )
  ).rows[0];
  if (!run) return;
  const saved = {
    ...run.saved,
    created_at: run.saved.created_at ?? new Date(run.created_at).getTime() / 1000,
  };
  const missing = saved.output?.some(
    (o: any) => o.type === 'web_search_call' && o.action?.type === 'search' && !o.action.sources?.length
  );
  let retrieved: any,
    unavailable = false;
  // Stored responses may expire. A permanent refusal still leaves the original JSON and Firecrawl evidence usable.
  if (missing) {
    try {
      if (!process.env.OPENAI_API_KEY) throw new OpenAIReadUnavailable();
      const latest = await openaiResponse(
        { include: [webSearchSources] },
        {
          apiKey: process.env.OPENAI_API_KEY,
          baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com',
          responseId: run.response_id,
          pollOnce: true,
          timeoutMs: 15000,
        }
      );
      if (latest.status === 'completed') retrieved = latest;
      else if (['queued', 'in_progress'].includes(latest.status)) throw new OpenAIReadUnavailable();
      else unavailable = true;
    } catch (e) {
      if (e instanceof OpenAIReadUnavailable) {
        await db.query(
          "UPDATE trend_research_runs SET details=details || jsonb_build_object('web_recheck_after',now()+interval '10 minutes') WHERE id=$1 AND status='partial'",
          [run.id]
        );
        return;
      }
      unavailable = true;
    }
  }
  const result = rankedWebResults(run.checkpoint?.web_steps || {}, saved, run.request.model, retrieved);
  if (unavailable) result.details.warnings.push('เปิดคำตอบ OpenAI เดิมเพื่อขอรายการแหล่งเพิ่มเติมไม่ได้');
  // Publish both run states in one statement. Preserve the original finish timestamp, budget and usage.
  await db.query(
    `WITH restored AS (
      UPDATE trend_research_runs SET status=$2,eligible_count=$3,evidence_count=$4,details=(details-'web_recheck_after') || $5::jsonb
      WHERE id=$1 AND status='partial' AND eligible_count=0 AND NOT(details ? 'source_report') RETURNING id)
      UPDATE trend_alexandria_jobs SET state=$2 WHERE run_id IN (SELECT id FROM restored) AND state='partial'`,
    [run.id, result.status, result.eligible_count, result.evidence_count, JSON.stringify(result.details)]
  );
  return {
    id: run.id,
    status: result.status,
    eligible: result.eligible_count,
    sources: result.details.source_report,
  };
}
