// Older Reverse approvals used an empty draft carrying these two IDs to anchor the spending ledger.
export const IS_STUDIO_DRAFT = "(NOT COALESCE(creative ? 'parallax_trial',false) AND (draft IS NOT NULL OR NOT COALESCE(creative ?& ARRAY['reverse_project', 'quote_id'], false)))";
export const STUDIO_DRAFT_BY_ID = `SELECT * FROM drafts WHERE id=$1 AND ${IS_STUDIO_DRAFT} AND removed_at IS NULL`;
export const DAILY_STUDIO_DRAFT_COUNT = `SELECT count(*)::int AS n FROM drafts WHERE created_at > now() - interval '1 day' AND ${IS_STUDIO_DRAFT}`;

// Why a Classic draft stopped with its script and every picture saved: only the look at the pictures is missing, and
// the owner can take it without AI. The page knows such a draft by this text, so stopped drafts already saved count too.
export const REVIEW_NOTICE = 'เก็บบทและภาพครบแล้ว · เปิดตรวจภาพที่บันทึกไว้เพื่อดูผลรายฉากและยืนยันด้วยตนเอง';
export const waitsForReview = (draft: {status: string; error?: string | null}) => draft.status === 'failed' && draft.error === REVIEW_NOTICE;

// Only counts leave the list and live-status queries. The saved drawing code stays in the draft.
export const DRAFT_SCENE_PROGRESS = `CASE WHEN d.creative->>'engine' IS DISTINCT FROM 'lemo' AND jsonb_typeof(d.storyboard->'shots')='array'
  THEN jsonb_build_object('total',jsonb_array_length(d.storyboard->'shots'),'done',
    CASE WHEN jsonb_typeof(d.artwork->'scenes')='array' THEN jsonb_array_length(d.artwork->'scenes') ELSE 0 END)
  END AS scene_progress`;
