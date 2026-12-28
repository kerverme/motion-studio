// Older Reverse approvals used an empty draft carrying these two IDs to anchor the spending ledger.
export const IS_STUDIO_DRAFT = "(NOT COALESCE(creative ? 'parallax_trial',false) AND (draft IS NOT NULL OR NOT COALESCE(creative ?& ARRAY['reverse_project', 'quote_id'], false)))";
export const STUDIO_DRAFT_BY_ID = `SELECT * FROM drafts WHERE id=$1 AND ${IS_STUDIO_DRAFT} AND removed_at IS NULL`;
export const DAILY_STUDIO_DRAFT_COUNT = `SELECT count(*)::int AS n FROM drafts WHERE created_at > now() - interval '1 day' AND ${IS_STUDIO_DRAFT}`;

// Why a Classic draft stopped with its script and every picture saved: only the look at the pictures is missing, and
// the owner can take it without AI. The page knows such a draft by this text, so stopped drafts already saved count too.
export const REVIEW_NOTICE = 'เก็บบทและภาพครบแล้ว · เปิดตรวจภาพที่บันทึกไว้เพื่อดูผลรายฉากและยืนยันด้วยตนเอง';
const AFTER_REASON = ' · ' + REVIEW_NOTICE;
/** A stop with a reason of its own, such as a spending maximum, keeps it in front of the notice. The error column holds 500 characters. */
export const withReviewNotice = (reason: string) => reason.slice(0, 500 - AFTER_REASON.length) + AFTER_REASON;
export const reasonBeforeNotice = (error: string) => error.endsWith(AFTER_REASON) ? error.slice(0, -AFTER_REASON.length) : null;
// Earlier versions also wrote the notice when a picture still had a fault. The problems of the draft name that scene.
export const waitsForReview = (draft: {status: string; error?: string | null; problems?: unknown}) => draft.status === 'failed' && !!draft.error?.endsWith(REVIEW_NOTICE) &&
  !(Array.isArray(draft.problems) && draft.problems.some(problem => String(problem).startsWith('custom scene ')));
/** The same rule for a query that calls the drafts d. */
export const WAITS_FOR_REVIEW = `(d.status = 'failed' AND right(d.error, ${REVIEW_NOTICE.length}) = '${REVIEW_NOTICE}'
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.problems) = 'array' THEN d.problems ELSE '[]' END) AS problem WHERE problem LIKE 'custom scene %'))`;
/** What the owner reads as the error of a draft. Where the look can still be taken the page asks for it itself, and a draft that
 *  was given up asks for nothing: both show only the reason. A failed draft whose picture has a fault keeps the whole text. */
export const shownError = (status: string, waits: boolean, error: string | null) =>
  !error?.endsWith(REVIEW_NOTICE) || status === 'failed' && !waits ? error : reasonBeforeNotice(error);

// Only counts leave the list and live-status queries. The saved drawing code stays in the draft.
export const DRAFT_SCENE_PROGRESS = `CASE WHEN d.creative->>'engine' IS DISTINCT FROM 'lemo' AND jsonb_typeof(d.storyboard->'shots')='array'
  THEN jsonb_build_object('total',jsonb_array_length(d.storyboard->'shots'),'done',
    CASE WHEN jsonb_typeof(d.artwork->'scenes')='array' THEN jsonb_array_length(d.artwork->'scenes') ELSE 0 END)
  END AS scene_progress`;
