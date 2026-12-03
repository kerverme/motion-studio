-- This failed draft predates precise drawing diagnostics. Repair the three omitted
-- ellipse fill arguments only if the reviewed opening scene is still exactly the same.
-- Keep accepted provider receipts, narration, other scenes and the review gate.
WITH target AS (
  SELECT id, artwork #>> '{scenes,0,code}' AS old_code
  FROM drafts
  WHERE id = '36b22293-38fe-411b-a030-5d7197057fc6' AND status = 'failed' AND removed_at IS NULL
    AND artwork #>> '{scenes,0,seg}' = 'hook'
    AND encode(sha256(convert_to(artwork #>> '{scenes,0,code}', 'UTF8')), 'hex') =
      '45cfb12a31e1b5e96397e7fc90d7f9349cbfba69a9dca855ee0a988fa0ee5fa5'
), repaired AS (
  SELECT id, old_code, to_jsonb(replace(replace(replace(old_code,
    '28,13,-22*q,1,INK,5)', '28,13,SKIN,-22*q,1,INK,5)'),
    '32,13,-14*q,1,INK,5)', '32,13,DADSKIN,-14*q,1,INK,5)'),
    '12,8,-29,1,INK,4)', '12,8,DADSKIN,-29,1,INK,4)')) AS new_code
  FROM target
)
UPDATE drafts d SET artwork = jsonb_set(d.artwork, '{scenes,0,code}', r.new_code),
  planner_checkpoint = CASE WHEN d.planner_checkpoint #>> '{state,artwork,scenes,0,code}' = r.old_code
    THEN jsonb_set(d.planner_checkpoint, '{state,artwork,scenes,0,code}', r.new_code)
    ELSE d.planner_checkpoint END,
  log = d.log || jsonb_build_array(jsonb_build_object('at', now(), 'msg', 'แก้ค่าสีของมือในฉากเปิดจากภาพที่บันทึกไว้แล้ว')),
  updated_at = now()
FROM repaired r WHERE d.id = r.id AND d.status = 'failed' AND d.removed_at IS NULL AND d.artwork #>> '{scenes,0,code}' = r.old_code;
