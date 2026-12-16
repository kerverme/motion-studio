# Zernio as a second publishing provider (proposal)

Status: **proposal, documentation only.** This change adds no code, no migration, no Zernio account and no
request to Zernio. Written 2026-12-16 against the production base `0dd9e1b` and the Buffer work in progress on
`claude/buffer-auth-backoff` (PR #36, commits `0d74e23` and `886402c`).

## 1. Summary

- Add Zernio next to Buffer behind one `PublishingProvider` interface. Each provider has its own switch
  (`BUFFER_ENABLED`, `ZERNIO_ENABLED`). With both off, motion-api sends no request to either provider.
- The owner chooses the provider for each publish. There is no automatic failover between providers, because a
  second provider after an ambiguous failure can publish the same clip twice.
- Build only on Zernio API v2 (`https://api.zernio.com/v2`). v1 is supported until 2027-03-07.
- Publishing is irreversible, so it follows the paid-provider rules in `AGENTS.md`. The publish row and its
  idempotency key are written before the request, the request is sent exactly once, and an unknown outcome keeps
  the row blocking. It is resolved by **reading** (`GET /posts?externalId=<key>`), never by sending again.
- Duplicates across providers are blocked by an owner-confirmed pairing of Buffer channels and Zernio accounts
  plus a database unique index; an unpaired account on the same service needs the owner's confirmation.
- Metrics are pulled only when the database shows work is due, in Zernio batches of up to 100 posts, and stay
  off until the owner confirms that the Zernio plan includes analytics.
- The data model change is additive (new `publish_log` columns and one table). Historical Buffer rows are not
  changed. Zernio rows keep `buffer_post_id` NULL, so the previous release ignores them safely.
- Estimated effort is 9–11 engineering days in phases (§10), plus owner decisions (§9).

## 2. Sources and how claims are marked

- **The Zernio documentation could not be read from this session.** `docs.zernio.com` did not resolve, and the
  session's network policy refused `zernio.com` (proxy HTTP 403). To check §4 against the docs, both hosts must be
  allowed in the agent session's network settings.
- Instead, this proposal relies on the official Node SDK **`@zernio/node@0.4.224`** (S1:
  `https://registry.npmjs.org/@zernio/node/-/node-0.4.224.tgz`, fetched with `npm pack --ignore-scripts`, never
  executed). npm describes it as "The official Node.js library for the Zernio API"; its repository is
  `github.com/zernio-dev/zernio-node`. Its v2 client is generated code (`*.gen.ts`) whose comments carry Zernio's
  field and error documentation.
- **V** = verified: read first-hand in S1 on 2026-12-16, at the file given. It shows what Zernio publishes in its
  SDK; server behaviour still needs read-only confirmation in Phase 3. **U** = unverified: search snippets only.

## 3. Buffer publishing today (verified in code)

**`publish_log`** (migrations 002, 003, 049): `id bigserial`, `episode_id uuid` (FK, cascade), `channel_id text NOT
NULL`, `channel_name`, `service`, `mode text NOT NULL` (`shareNow|addToQueue|customScheduled`; `external` for posts
imported by `reconcile`), `due_at`, `caption`, `status text NOT NULL` (`pending|sent|failed`), `buffer_post_id`,
`error`, `created_at`. Migration 003 adds `post_status` (provider status, lowercase), `external_link`, `sent_at`,
`post_error`, `metrics jsonb`, `metrics_updated_at` and `checked_at`. Migration 049 adds `caption_tags text[]` and
`caption_rule_version int`. The indexes are `publish_log_episode_idx (episode_id, id DESC)` and the unique
**`publish_log_one_live (episode_id, channel_id) WHERE status IN ('pending','sent')`**. `metric_snapshots` (003):
`publish_log_id` (FK, cascade), `metrics_updated_at`, `metrics jsonb`, `captured_at`, and
`UNIQUE (publish_log_id, metrics_updated_at)`. `publication_handoffs.files` holds the `.mp4` URL that
`reconcile` matches against.

**Publish** (`api/src/ui.ts`, `POST /app/api/episodes/:id/publish`):

1. It requires `confirm: true`, at most 8 posts and captions that pass the caption rules, then loads the live
   Buffer channel list (fails closed).
2. `recentPosts` (the first 100 posts in `needs_approval/scheduled/sending/sent`) with `postUsesVideo` skips each
   channel that already has the video (fails closed).
3. It inserts a `pending` row with `ON CONFLICT DO NOTHING`, then calls `createPost` once, never retried.
4. On success the row becomes `sent` with `buffer_post_id`. On failure it becomes `failed`. The in-progress branch
   adds `BufferError.outcomeUnknown` (timeout, dropped connection, 5xx, unreadable 2xx). In that case the row
   stays `pending`, the remaining channels are not sent, `reconcile` attaches the Buffer post to the pending row,
   and the owner can clear the row with `POST /app/api/publications/:id/clear`.

**Sync** (`api/src/metrics.ts` `syncPosts`, every 10 minutes from `api/src/index.ts`): `getPost` runs for each due
row and writes `post_status` (`sent`, `error`, `deleted` and the waiting states), `metrics` and `metric_snapshots`.
`reconcile` imports Buffer posts that use a video from a hand-off. The in-progress branch adds: `BUFFER_ENABLED`
(unset keeps today's behaviour, off means no request at all); `buffer.status()` with the states `disabled |
not_configured | unchecked | connected | auth_expired | permission_denied | rate_limited` plus `next_check_at`;
`Retry-After` and `X-RateLimit-*` handling; a background budget (`BUFFER_SYNC_DAILY_BUDGET`, default 60 requests
per 24 hours) and a quota reserve kept for publishing (`BUFFER_QUOTA_RESERVE`, default 10); a database-only
`duePosts`; and `reconcile` at most every 6 hours, only for hand-offs from the last 30 days.

**Other code that reads `publish_log`** must accept Zernio rows: `notion.ts` (`status='sent'`, text "in Buffer
(…)"), `community.ts` and `caption-context.ts` (`post_status='sent'`), `revideo.ts` and `creative-routes.ts` (a
`pending` or `sent` row blocks replacing the media), and `analytics()`.

**No worker reads `publish_log`.** A grep of `worker/`, `lemo-worker/` and `trend-worker/` found none, so this
migration needs no worker restart. The `post_status` vocabulary is shared across this code, so Zernio statuses
must be translated into it.

## 4. Zernio: product and API surface

Zernio describes itself as "marketing infrastructure for agents": posting, an inbox, ads, analytics,
SMS/WhatsApp/calls and conversions (**V**, npm description and README).

| # | Claim | Mark | Where in S1 |
|---|---|---|---|
| Z1 | v2 lives at `https://api.zernio.com/v2` and is available from 2026-12-07. v1 (`https://zernio.com/api` + `/v1/...`) "stays supported until March 7, 2027". | V | `README.md` "API v2"; `src/v2/client.ts`; `src/client.ts` |
| Z2 | Authentication is `Authorization: Bearer <API key>`. The SDK reads `ZERNIO_API_KEY` by default. | V | `src/v2/send-request.ts`; README |
| Z3 | A key can be limited: `scope` full or profiles (+`profileIds`), `permission` read or read-write, `disabledResourceGroups` (publishing, analytics, accounts, webhooks, billing, …), and an optional expiry. | V | v2 `types.gen.ts` `CreateApiKeyData` |
| Z4 | Profiles group accounts: `GET /profiles`, `GET /profiles/{id}`. Posting queues live under `/profiles/{id}/queues` (and `/slots/next`). | V | `src/v2/generated/operations.gen.ts` |
| Z5 | Accounts: `GET /accounts` (cursor), `GET /accounts/{id}`, `GET /accounts/{id}/health`, `GET /account-health`. Fields include `platform`, `username`, `platformUserId`, `status` (`connected/disconnected/parked`), `needsReconnection`, `isActive` and `rateLimitedUntil`. A parked account is not billed, and calls that need it answer 409 `account_parked`. | V | v2 `Account` |
| Z6 | Create: `POST /posts` with a **required `Idempotency-Key` header**. The body takes `content`, `mediaItems[]` (a public `url`, or a Drive/OneDrive `fileId`) and `platforms[]` (`{platform, accountId, customContent, scheduledFor, platformOptions}`). It also takes `publishNow`, `scheduledFor`, `timezone`, `queueId`/`queuedFromProfile`, `isDraft`, `requiresApproval`, `externalId`, `tags` and `metadata`. The response is 201, or 202 "follow the job in the Location header"; both return the post. | V | `operations.gen.ts` (`idempotencyRequired`); `CreatePostData`, `CreatePostResponses` |
| Z7 | Create errors: 401 `invalid_credentials` or `reconnect_required`; 402 `insufficient_balance`, `payment_required` or `usage_limit_reached`; 403 `insufficient_permissions` or `account_not_enabled_for_posting`; 409 `duplicate_content`, `idempotency_conflict` or `account_parked`; 422 `idempotency_key_reused`; 429 "Retry after the Retry-After header when it is sent; details.scope names the Zernio limit that refused it, when one did"; 500, 502 (platform), 503 (retry after Retry-After), 504. | V | `CreatePostErrors` |
| Z8 | Idempotency, as written for v1: the same key within 24 hours "returns the original post (HTTP 200), whatever its body". While the original is still processing, the API answers 409 `idempotency_conflict` with `Retry-After`. A key over 255 characters returns 400. `externalId` is not unique, but it can be used as a filter. | V (v1) | `src/generated/types.gen.ts` `CreatePostData` |
| Z9 | How long v2 keeps idempotency keys. | U | not stated in S1 |
| Z10 | Post status: `draft, pending_approval, scheduled, publishing, published, partial, failed, cancelled`. Each destination ("leg") has `pending, processing, uploading, published, failed, cancelled`, plus `platformPostId`, `platformPostUrl`, `publishedAt`, `error`, `removedFromPlatformAt`, `hold` and `deferral`. | V | `ListPostsData`; `TiktokPostLeg` and the other leg types |
| Z11 | Lookup: `GET /posts/{postId}`; `GET /posts?externalId=…` (with status, platform and date filters, a cursor, and at most 100 rows per page); `GET /posts/{id}/logs`. | V | `operations.gen.ts`; `ListPostsData` |
| Z12 | Media: our public HTTPS URL can go in `mediaItems[].url`. Uploads use `POST /media/uploads` (+`/complete`), `/media/upload-links`, `/media/validations` and `/media/preparations` (a job). v1 used `/v1/media/presign`. | V | `PostMediaItemInput`; `operations.gen.ts`; README |
| Z13 | Video options: Instagram `thumbOffset`, `thumbnailUrl`, `shareToFeed`, `isAiGenerated`; Facebook `contentType: 'reel'`, `isAiGenerated`; TikTok `videoCoverTimestampMs` (default 1000), `privacyLevel`, `videoMadeWithAi`, `commercialContentType`, `draft`. | V | `*PlatformOptions` types |
| Z14 | TikTok's Business API takes 15 video posts per account per day and 6 per minute. A leg over the limit waits (`deferral`) instead of failing. | V | `TiktokPostLeg.deferral` |
| Z15 | Metrics: `GET /metrics/posts` by `postId` (up to 100), `platformPostId` or `accountId`. The names include views, reach, impressions, likes, comments, shares, saves, reposts and engagementRate. A `changedSince` cursor returns changes, which are kept for 7 days; cursors older than 6 days are refused. The endpoint can answer 402 `analytics_addon_required`. | V | `GetPostMetricsData`, `GetPostMetricsErrors` |
| Z16 | X accounts: analytics syncs and inbox polling are "billed per X call". `GET /billing/x-pricing` exists. | V | `Account.xCapabilities`; `operations.gen.ts` |
| Z17 | Webhooks: `/webhooks` (create, read, update, delete), deliveries and redelivery. The events include `post.scheduled`, `post.published`, `post.failed`, `post.partial`, `post.cancelled`, `post.platform.published`, `post.platform.failed` and `post.platform.deleted`. Deliveries are signed per Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`). | V | `operations.gen.ts`; v2 event types |
| Z18 | The SDK parses `Retry-After` as seconds or an HTTP date. The v1 SDK also reads `X-RateLimit-Limit`, `-Remaining` and `-Reset` on a 429. | V (SDK code) | `src/errors.ts` |
| Z19 | By default the SDK **retries `createPost` up to 3 times** after a timeout, a 429, a 503 or a retryable 5xx, using the same key and waiting up to 60 s for Retry-After. | V (SDK code) | README; `src/v2/retry-decision.ts` |
| Z20 | The SDK unpacks to about 39 MiB (40,838,508 bytes). | V | `npm view` `dist.unpackedSize` |
| Z21 | Numeric API rate limits (requests per key or plan per minute). | U | not in S1; not found by search |
| Z22 | Pricing: per connected account. The first 2 accounts are free, then about USD 6, 3 or 1 per account per month by volume band. A Zernio blog post says analytics is included at every level, which conflicts with Z15's `analytics_addon_required`. Older third-party pages list plan tiers instead. | U | search snippets of `zernio.com/pricing`, `zernio.com/blog/pay-per-account-pricing` |
| Z23 | Whether creating a post is itself charged. The 402 codes in Z7 suggest that balances or usage limits exist. | U | none |
| Z24 | Whether Zernio keeps our media URL or rewrites it to its own storage. This decides whether posts made by hand inside Zernio can be matched by video. | U | none |
| Z25 | A v1 webhook signature header `X-Zernio-Signature` (HMAC-SHA256). | U | search snippet only |

**What this means for the design**

- Target v2 only. A v1 client would have to be rewritten within three months.
- Do not depend on the SDK. Its default would resend `createPost` after a timeout (Z19), it is about 39 MiB
  (Z20), and we need about eight endpoints. Write a small `fetch` client like `buffer.ts` instead, with
  `ZERNIO_API_URL` so tests can point it at a local fake.
- Use `publish_log.idempotency_key` both as the `Idempotency-Key` header and as `externalId`. An uncertain publish
  can then be found by **reading** `GET /posts?externalId=` (Z11).
- Create one Zernio post per destination (`platforms` of length 1). Each publish row then maps to one provider post
  and one key.
- A 401 `invalid_credentials` is a provider status; `reconnect_required` concerns one channel. A 429 with
  `details.scope` was refused by Zernio before any work; without it the platform refused, and for `createPost` the
  outcome is treated as unknown.
- X through Zernio: posting only. X metrics stay off unless the owner approves a quote (Z16).

## 5. Proposed design

### 5.1 Principles

Enforced in tests: an unknown outcome keeps blocking; neither provider ever sends a second time on its own; a
switched-off provider makes zero requests; a provider's auth or rate-limit state never changes what is recorded
about a post; owner-facing text is Thai and raw details stay in the logs.

### 5.2 `PublishingProvider` interface (TypeScript sketch)

```ts
// api/src/publishing/provider.ts (proposed). buffer.ts and zernio.ts each export one implementation.
export type ProviderId = 'buffer' | 'zernio';
export type Service = 'instagram' | 'facebook' | 'tiktok' | 'twitter';
export type ProviderState = 'disabled' | 'not_configured' | 'unchecked' | 'connected' | 'auth_expired'
  | 'permission_denied' | 'rate_limited' | 'payment_required' | 'unavailable'; // last two: proposed additions (§5.3)
export type ProviderStatus = {
  provider: ProviderId; state: ProviderState; enabled: boolean; configured: boolean; metrics_available: boolean;
  http?: number; code?: string;        // the refusal behind a non-connected state (no secrets, no raw bodies)
  since?: string; next_check_at?: string; last_ok_at?: string | null;   // ISO times
};
export type Destination = {            // a Buffer channel or a Zernio account
  provider: ProviderId; id: string; service: Service; name: string;
  handle?: string | null; needsReconnect?: boolean; parked?: boolean;
};
export type PublishRequest = {
  idempotencyKey: string;              // publish_log.idempotency_key, committed before the call
  destination: Destination; text: string; videoUrl: string;
  mode: 'shareNow' | 'addToQueue' | 'customScheduled'; dueAt?: string;
  thumbnailOffsetMs?: number; aiDisclosure: boolean;
};
export type SendOutcome =
  | { kind: 'accepted'; providerPostId: string; providerStatus: string }
  | { kind: 'not_sent'; message: string }                          // stopped before the request left the process
  | { kind: 'refused'; message: string; http?: number; code?: string } // provider answered no: nothing was created
  | { kind: 'unknown'; message: string; http?: number };           // may exist: the row stays pending
export type PostState = 'scheduled' | 'sending' | 'sent' | 'error' | 'deleted';  // the shared post_status vocabulary
export type ProviderPost = {
  providerPostId: string; destinationId: string; state: PostState; providerStatus: string;
  externalLink?: string | null; sentAt?: string | null; dueAt?: string | null; error?: string | null;
  text?: string | null; videoUrls: string[]; idempotencyKey?: string | null;
};
export type PostMetrics = Partial<Record<'views' | 'reach' | 'impressions' | 'reactions' | 'comments' | 'shares'
  | 'saves' | 'reposts' | 'engagementRate', number>> & { updatedAt?: string | null };

export interface PublishingProvider {
  readonly id: ProviderId;
  status(now?: number): ProviderStatus;                  // memory only: never makes a request
  backgroundWaitUntil(now?: number): number | null;      // breaker, Retry-After or budget; null = may call now
  listDestinations(opts?: { refresh?: boolean }): Promise<Destination[]>;
  recentPosts(q: { since: string; destinationIds?: string[] }): Promise<ProviderPost[]>;   // read-only
  findExisting(q: { destinationIds: string[]; videoUrl: string }): Promise<ProviderPost[]>; // built on recentPosts
  findByKey(idempotencyKey: string): Promise<ProviderPost[] | 'unsupported'>;  // Buffer: 'unsupported' (match by video)
  createPost(req: PublishRequest): Promise<SendOutcome>; // exactly one HTTP request; never retried here or by callers
  getPost(providerPostId: string): Promise<ProviderPost | null>; // null only for an authenticated "does not exist"
  metrics(providerPostIds: string[]): Promise<Map<string, PostMetrics>>;  // batched where possible (Zernio: 100)
}
```

**How `createPost` errors are classified** (the same rule for both providers; the tests pin it):

| Outcome | Buffer | Zernio |
|---|---|---|
| `not_sent` → row `failed` | flag off, key missing, breaker or Retry-After wait, budget, validation. Proposed: `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED` (the branch now counts every `fetch` exception as unknown, which is stricter and still safe) | same, including the three network codes (the SDK also treats them as unsent) |
| `refused` → row `failed` | GraphQL `errors`/`MutationError`, 401/403, 429/`RATE_LIMIT_EXCEEDED` (as on the branch) | 400, 401, 402, 403, 404, 412, 422; 409 `duplicate_content` or `account_parked`; 429 **with** `details.scope` |
| `unknown` → row stays `pending` | timeout, reset, 5xx, unreadable 2xx (`outcomeUnknown` on the branch) | timeout, reset, any 5xx, 2xx without a post id, 409 `idempotency_conflict`, 429 **without** `details.scope` |

### 5.3 Shared status model

The states match `BufferState` on the branch and add two that Zernio needs. Each waiting state carries
`next_check_at`, and the background never calls a provider before that time.

| State | Buffer trigger | Zernio trigger | Thai chip (connection panel and publish dialog) |
|---|---|---|---|
| `disabled` | `BUFFER_ENABLED` off or invalid | `ZERNIO_ENABLED` not `true` | ปิดอยู่ — ไม่มีการเรียก {ผู้ให้บริการ} เลย |
| `not_configured` | no `BUFFER_API_KEY` | no `ZERNIO_API_KEY` | ยังไม่ได้ตั้งค่า {ชื่อตัวแปร} |
| `unchecked` | no answer since boot | same | ยังไม่ได้ตรวจการเชื่อมต่อ |
| `connected` | last call accepted | same | เชื่อมแล้ว |
| `auth_expired` | 401 | 401 `invalid_credentials` | {ผู้ให้บริการ} ไม่รับ API key — สร้าง key ใหม่แล้วเปลี่ยน {ชื่อตัวแปร} ของ motion-api ใน Railway |
| `permission_denied` | 403 | 403 `insufficient_permissions` | API key ไม่มีสิทธิ์ทำรายการนี้ — ตรวจสิทธิ์ของ key |
| `rate_limited` | 429, quota reserve | 429 with `details.scope` | ถูกจำกัดจำนวนคำขอ — จะลองใหม่หลัง {เวลา} น. |
| `payment_required` | — | 402 | Zernio ระงับการใช้งาน (ค้างชำระหรือเกินโควตา) — ตรวจบิลใน Zernio |
| `unavailable` | — | repeated 503 or 5xx on reads, respecting Retry-After | Zernio ขัดข้องชั่วคราว — จะลองใหม่หลัง {เวลา} น. |

Channel-level flags are not provider states: Zernio `reconnect_required` / `needsReconnection` (→ "ต้องเชื่อมบัญชีนี้
ใหม่ใน Zernio"), `parked` (→ "บัญชีนี้ถูกพักไว้ใน Zernio"), and `rateLimitedUntil` or a platform 429 (→ that row's
`next_check_at`).

### 5.4 Configuration (variable names only)

- `BUFFER_ENABLED`, `BUFFER_API_KEY`, `BUFFER_SYNC_DAILY_BUDGET`, `BUFFER_QUOTA_RESERVE`: as on the branch.
- `ZERNIO_ENABLED`: on only when set to true or on. Unlike `BUFFER_ENABLED`, unset means off, and an unknown
  value also counts as off. `ZERNIO_API_KEY` is a secret: never logged or echoed. `ZERNIO_PUBLISH_ENABLED`
  (default off) allows a read-only stage. `ZERNIO_METRICS_ENABLED` (default off). `ZERNIO_PROFILE_ID` (optional;
  one profile only). `ZERNIO_SYNC_DAILY_BUDGET` (default 60). `ZERNIO_API_URL` (tests; default `.../v2`, Z1).
- Recommended key (an owner action): profile-scoped, `read-write`, with every resource group disabled except
  publishing and accounts. Add analytics only in Phase 5 (Z3).
- With both providers off, `syncPosts`, `/app/api/channels`, `/app/api/integrations` and publish answer from memory
  and the database only. A test asserts zero `fetch` calls.
- **No failover:** a failed or uncertain publish through one provider never starts a publish through the other.
  The owner may choose the other provider only for a row that ended `failed`.

### 5.5 Data model (additive; proposed SQL, not committed)

```sql
-- api/migrations/NNN_publishing_providers.sql (number assigned when written). Additive and idempotent.
ALTER TABLE publish_log
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'buffer', -- constant default: no table rewrite (PG 11+)
  ADD COLUMN IF NOT EXISTS provider_post_id text,      -- Zernio post id; Buffer rows also keep buffer_post_id
  ADD COLUMN IF NOT EXISTS provider_post_status text,  -- raw provider status, for diagnosis
  ADD COLUMN IF NOT EXISTS idempotency_key text,       -- set in the INSERT that reserves the row, before any request
  ADD COLUMN IF NOT EXISTS outcome text,               -- NULL | 'uncertain' | 'not_found' (always with status='pending')
  ADD COLUMN IF NOT EXISTS next_check_at timestamptz,  -- earliest read-back of an uncertain row
  ADD COLUMN IF NOT EXISTS account_key text;           -- owner-confirmed social account (publishing_accounts)
CREATE UNIQUE INDEX IF NOT EXISTS publish_log_provider_key
  ON publish_log (provider, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS publish_log_provider_post
  ON publish_log (provider, provider_post_id) WHERE provider_post_id IS NOT NULL;
-- one live publication per clip and social account, whichever provider carries it
CREATE UNIQUE INDEX IF NOT EXISTS publish_log_one_live_account
  ON publish_log (episode_id, account_key) WHERE account_key IS NOT NULL AND status IN ('pending', 'sent');

CREATE TABLE IF NOT EXISTS publishing_accounts (
  provider text NOT NULL,
  provider_channel_id text NOT NULL,  -- Buffer channel id or Zernio account id
  service text NOT NULL,              -- instagram | facebook | tiktok | twitter
  display_name text,
  account_key text,                   -- e.g. 'instagram:<handle>'; NULL until the owner confirms the pairing
  confirmed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_channel_id)
);
```

- **Historical rows:** no backfill and no rewrite. Every existing row reads `provider='buffer'`, and every new
  column is NULL for it, so the new indexes cannot fail to build. New code reads
  `COALESCE(provider_post_id, buffer_post_id)` for Buffer.
- **Zernio rows never set `buffer_post_id`.** Both the previous and the current `syncPosts` select
  `buffer_post_id IS NOT NULL`, so a rolled-back motion-api ignores Zernio rows. It can never call Buffer with a
  Zernio id or mark such a row `deleted`.
- An uncertain outcome keeps `status='pending'`. The previous release already treats `pending` as blocking ("ค้าง
  อยู่ ตรวจใน Buffer ก่อน"), and its clear endpoint still works. So a rollback cannot unblock an uncertain Zernio
  post. A new status value would have been invisible to the previous release.
- Buffer-only queries on the new code add `provider='buffer'`. This includes the branch's `reconcile` attach
  (`... status='pending' AND buffer_post_id IS NULL`), which Zernio rows would otherwise also match.
- The Zernio metrics cursor (Z15) is not a secret: it goes in `integrations` (`provider='zernio_sync'`).
- **Deploy order:** motion-api only. It applies the migration at boot and the workers are untouched. `publish_log`
  is not one of the `SELECT *` worker tables in AGENTS.md, so no restart is needed. **Rollback:** redeploy the
  previous motion-api and keep the schema. `ZERNIO_ENABLED=false` is the faster kill switch.

### 5.6 Publish flow and duplicate protection

`POST /app/api/episodes/:id/publish` gains `provider` (default `'buffer'`, so a browser with the old page cached
still means Buffer) and `crossProviderAck: string[]`. The steps below run per request. Steps 1–6 send no post.

1. **Gate.** The provider must be enabled (and for Zernio, `ZERNIO_PUBLISH_ENABLED` must be on), and its state
   must not be `auth_expired`, `permission_denied` or `payment_required`. `rate_limited` and `unavailable` answer
   503 with the Thai time. No request is made.
2. **Destinations.** `listDestinations({refresh: true})` makes one request. Each requested id must exist, be one of
   the 4 services, and be neither `needsReconnect` nor `parked`.
3. **Cross-provider check (database only).** For each destination D on service S, look for rows of this episode
   with `status IN ('pending','sent')` on the **other** provider and service S:
   - Paired to the same `account_key` → skipped: "โพสต์ซ้ำไม่ได้ — บัญชีนี้มีคลิปนี้แล้วผ่าน Buffer".
   - Pairing unknown → 409 `cross_provider_ack_required`, unless D is in `crossProviderAck`. The UI shows
     "คลิปนี้อยู่ใน Instagram ผ่าน Buffer แล้ว ({วันที่}) ถ้าเป็นบัญชีเดียวกันจะกลายเป็นโพสต์ซ้ำ" with a checkbox
     "ตรวจแล้ว เป็นคนละบัญชี".
   - Paired to different accounts → allowed.

   An uncertain (`pending`) row on any provider counts as live here.
4. **Same-provider live check:** `findExisting` makes one request and skips matches, as today. If the check fails,
   the publish fails closed.
5. **Other-provider live check:** only if that provider is enabled and not waiting. It is best effort: a failure
   becomes an acknowledgement prompt, not a block, so a broken Buffer key cannot stop Zernio publishing.
6. **Reserve:** `INSERT ... (provider, channel_id, account_key, idempotency_key = gen_random_uuid()::text,
   status='pending') ON CONFLICT DO NOTHING`. `publish_log_one_live` and `publish_log_one_live_account` stop
   double clicks and races across providers. If no row is inserted, the destination is skipped.
7. **Send exactly once:** `createPost` with the key as `Idempotency-Key` and `externalId`.
   - `accepted` → `sent` + `provider_post_id` (for Buffer, also `buffer_post_id`).
   - `not_sent` or `refused` → `failed`.
   - `unknown` → the row stays `pending` with `outcome='uncertain'` and `next_check_at = now() + 2 min`. The
     remaining destinations in this request are reported `not_sent`.
8. **Read back, never resend:** for Zernio the background calls `findByKey(key)` (`GET /posts?externalId=`) and
   attaches a found post (row → `sent`); for Buffer, `reconcile` matches by video (branch). If reads over at least
   30 minutes find nothing, `outcome='not_found'` and the row **stays pending** until the owner checks the provider
   and clears it with the existing clear endpoint. An owner-triggered "ส่งอีกครั้งด้วยคีย์เดิม" (one resend with the
   same key inside Zernio's idempotency window) is an open question (§9).

**Zernio mapping:**

- Modes: `shareNow` → `publishNow: true`. `customScheduled` → `scheduledFor`. `addToQueue` → `queueId` /
  `queuedFromProfile` (needs a queue in Zernio; see §9).
- Options: Instagram `thumbOffset` and `isAiGenerated` (reels; `shareToFeed` defaults to true). Facebook
  `contentType: 'reel'` and `isAiGenerated`. TikTok `videoCoverTimestampMs` and `videoMadeWithAi`. These follow
  `thumbnailOffsetFor` and `MOTION_AI_DISCLOSURE`.
- Status:

  | Zernio status (the single leg, else the post) | `post_status` |
  |---|---|
  | `pending_approval` | `needs_approval` |
  | `scheduled`, leg `pending` | `scheduled` |
  | `publishing`, leg `processing` or `uploading` | `sending` |
  | `published` | `sent` |
  | `failed` (`partial` cannot occur with one leg per post) | `error` |
  | `cancelled`, `removedFromPlatformAt` set, or an authenticated 404 `post_not_found` | `deleted` (never on a 401, 403 or 5xx) |

  The raw value goes in `provider_post_status`.
- Link and time: `platformPostUrl` → `external_link`; `publishedAt` → `sent_at`.

### 5.7 Metrics sync (quota-aware)

- **Scheduling:** the 10-minute timer loops over the providers. A provider is skipped with **zero requests** when
  it is disabled, when `backgroundWaitUntil()` is set, or when a database-only `duePosts(provider)` finds nothing.
  `duePosts` generalises the branch's query with the provider column. It finds uncertain rows past
  `next_check_at`, waiting posts (every 20 minutes, or every 6 hours when due in more than 2 hours), live posts
  for metrics (every 6 hours for 90 days, only if metrics are enabled for that provider), and `reconcile` (at most
  every 6 hours, only for hand-offs from the last 30 days).
- **Zernio request shape:** `GET /posts/{id}` only for rows that have not reached a final state. Metrics come
  from `GET /metrics/posts?postId=<up to 100 ids>`, which is one request per 100 live posts every 6 hours. Later,
  the `changedSince` cursor can replace it; if the cursor is older than 6 days, fall back to the id batch. Names
  are translated: `likes` → `reactions`, while views, reach, impressions, comments, shares, saves, reposts and
  engagementRate keep their names. Rows go into the existing `metric_snapshots`. X rows are excluded unless the
  owner approves (Z16).
- **Backoff per provider, in memory as on the branch:** the auth breaker waits 10 minutes, doubling to 6 hours.
  A 429 or 503 waits for Retry-After (seconds or a date, capped at 7 days), else 15 minutes doubling to 6 hours.
  A 402 waits 6 hours, then daily, and `analytics_addon_required` turns metrics off for a day (like
  `metricsDeniedUntil`). `ZERNIO_SYNC_DAILY_BUDGET` caps background requests per 24 hours. A platform 429 or
  `rateLimitedUntil` sets only that row's `next_check_at`. A manual refresh bypasses the budget, never a
  Retry-After.

### 5.8 UI (Thai)

- **Connection panel ("การเชื่อมต่อ"):** one row per provider with the chip from §5.3 and the variable names, plus
  "จับคู่บัญชี" (pair accounts). For each service it lists the Buffer channels and Zernio accounts, and the owner
  marks a pair "บัญชีเดียวกัน" or "คนละบัญชี". This writes `publishing_accounts.account_key`.
- **Publish dialog:** a "โพสต์ผ่าน" picker appears when more than one provider is enabled. If both are
  connected, nothing is preselected, and the hint reads "เลือกเองทุกครั้ง ระบบจะไม่สลับไปอีกเจ้าให้อัตโนมัติ".
  A provider that cannot publish is shown disabled, with its chip.
  Each channel shows the provider's own names and flags (reconnect, parked); cross-provider warnings as in §5.6.
- **Uncertain row:** "ยังไม่รู้ว่า Zernio รับโพสต์หรือไม่ — ระบบกำลังตรวจ ห้ามโพสต์ซ้ำ". After the reads find
  nothing: "ตรวจแล้วไม่พบโพสต์ใน Zernio — เปิด Zernio ตรวจอีกครั้ง แล้วค่อยกดล้างสถานะ".
- **Elsewhere:** the review screen says "กดยืนยันแล้วจะส่งไป {ผู้ให้บริการ} ทันที"; analytics shows "ตรวจล่าสุด"
  per provider; the Notion text "in Buffer (…)" becomes provider-aware. `/app/api/integrations` keeps `buffer` and
  adds `zernio` and `providers: ProviderStatus[]`; `/app/api/channels?provider=` defaults to `buffer`.

## 6. Rollout phases

| Phase | Content | Deploy | Exit check |
|---|---|---|---|
| 0 | Owner decisions (§9). Zernio plan, a scoped key, `ZERNIO_API_KEY` on motion-api. Allow `docs.zernio.com` and `zernio.com` for agent sessions and re-verify §4. | — | §4 U items answered |
| 1 | Provider interface and migration, Buffer only. No behaviour change. Starts after `claude/buffer-auth-backoff` merges. | motion-api | Buffer tests unchanged and green |
| 2 | Zernio adapter shipped dark (`ZERNIO_ENABLED` unset), with fakes and tests | motion-api | zero Zernio requests in logs |
| 3 | Owner sets `ZERNIO_ENABLED=true`, publishing still off. Accounts, statuses and pairing are confirmed in the UI. Agents read logs only. | variables (owner) | accounts listed, pairing saved |
| 4 | First real post: the owner picks one clip and one account (ideally not also on Buffer) and sets `ZERNIO_PUBLISH_ENABLED=true` | variables (owner) | row `sent`, link and status synced, Notion updated |
| 5 | `ZERNIO_METRICS_ENABLED=true` after analytics is confirmed in the plan; X excluded | variables (owner) | snapshots arrive within budget |
| 6 (optional) | Webhooks (Z17), verified per Standard Webhooks, used only to trigger a read | motion-api | the owner approves a public endpoint |

## 7. Test plan (fakes only; no real Zernio or Buffer request, no key)

The tests follow `api/src/buffer-auth.test.ts`: PGlite with the real migrations, a mocked `fetch` (or a local HTTP
fake behind `ZERNIO_API_URL`), dummy keys, and `node --test`. Plus `npm run typecheck` and an
`api/tests/*.browser.cjs` check at desktop and mobile widths.

1. **Simulated timeout after send → exactly one provider request.** The fake receives `POST /posts`, reads the
   body, then holds the response past the client timeout (and in a second case, resets the socket). Then:
   publish again, run 3 `syncPosts` rounds and a manual refresh. Assert exactly **1** `POST /posts`, a row that is
   `pending` with `outcome='uncertain'`, and a read-back through `GET /posts?externalId=<key>`.
   When the fake later returns the post, the row becomes `sent` with `provider_post_id`. When it returns
   nothing, the row stays blocking and `outcome='not_found'`. The same test is repeated for 500, 502, 503 and
   504, for a 409 `idempotency_conflict`, and for a 200 with an unreadable body.
2. **Not sent / refused:** `ENOTFOUND`/`ECONNREFUSED` (zero requests reach the fake), a validation 400 and a 429
   with `details.scope` (one request each) all end `failed`.
3. The `Idempotency-Key` header equals `externalId` and `publish_log.idempotency_key`, committed before the request.
4. **Zero requests:** with both flags off, and with `ZERNIO_ENABLED` holding an invalid value, `/channels`,
   `/integrations`, publish and 10 sync rounds make no `fetch` call.
5. **Status model:** 401 `invalid_credentials` → `auth_expired`, and the breaker schedule moves from 10 minutes to
   6 hours. `reconnect_required` only flags the channel. 402 → `payment_required`. 429 with Retry-After in
   seconds, and again as an HTTP date → `rate_limited` with `next_check_at`, and the background skips until then.
6. **Cross-provider:** with a Buffer `sent` row and the same pairing, the Zernio publish is skipped. An unknown
   pairing → 409 without the acknowledgement and a send with it. Two concurrent publishes across providers produce
   one row (`publish_log_one_live_account`).
7. **Rollback compatibility:** the previous release's sync, `reconcile` and analytics queries run on the new
   schema with Zernio rows present. No Zernio row is read, changed or marked deleted.
8. **Metrics:** 150 live posts → 2 `GET /metrics/posts` requests per 6 hours. Nothing due → 0 requests.
   `analytics_addon_required` → metrics off for a day. X rows are never requested.

## 8. Risks

| Risk | Mitigation |
|---|---|
| The same clip is posted twice to one social account through both providers | Pairing, a DB unique index on `(episode_id, account_key)`, a required acknowledgement when unpaired, uncertain rows kept blocking, no failover |
| A resend after an ambiguous failure | One request per publish, no SDK retries, read-back by `externalId`, uncertain rows stay `pending` across rollbacks |
| v2 is nine days old and its docs were not readable here | Verify in Phase 0 and 3 (read-only); the SDK version is recorded; build on v2 only (v1 ends 2027-03-07) |
| Unexpected spend: per-account billing, X per-call billing, the analytics add-on | Owner confirms the plan; metrics off by default; X metrics never polled; parked accounts are unbilled (Z5); the budget caps background requests |
| Zernio cannot fetch the media URL, or rewrites it | Phase 4 checks `mediaItems` on the first post; matching posts made by hand stays U (Z24) |
| Status translation marks a live post deleted | `deleted` only on an authenticated `post_not_found` or `removedFromPlatformAt`; tests cover 401, 403 and 5xx |
| Key leakage | Variable names only; errors truncated, with no headers or bodies in logs; a scoped key (Z3) |

## 9. Open questions for the owner

1. Which social accounts would go through Zernio, and which are also connected to Buffer? This seeds the pairing.
2. Is Zernio an addition or a possible replacement for Buffer? This decides whether Phase 1 is worth doing in full.
3. Which plan applies (Z22)? Does it include post analytics without `analytics_addon_required`? Is any post itself
   charged (Z23)?
4. Should X be posted through Zernio at all, given that X calls are billed per call (Z16)?
5. Which publish modes are needed: queue mode needs a Zernio queue on the profile, while shareNow and scheduled
   do not?
6. May the owner resend an uncertain Zernio post once with the **same** key inside the idempotency window (Z8
   says 24 hours for v1; Z9 is unknown for v2)? Or must uncertain posts always be resolved by hand?
7. Is a public webhook endpoint on `studio.cloudbath.co` acceptable later (Phase 6)?
8. Please approve the first real post (Phase 4): which clip, which account, and when.
9. Please allow `docs.zernio.com` and `zernio.com` in the agent environment so §4 can be checked against the docs.

## 10. Effort estimate

| Work | Days |
|---|---|
| Provider interface, migration, Buffer moved behind it, tests (Phase 1) | 2–3 |
| Zernio client, translation, read-back, fakes and tests (Phase 2) | 2.5–3 |
| UI: picker, chips, pairing, warnings, Thai text, browser checks (Phases 2–3) | 2 |
| Metrics batching and budget (Phase 5) | 1–1.5 |
| Rollout support and read-only production checks (Phases 3–4) | 1 |
| **Total excluding webhooks** | **≈ 9–11** |
| Webhooks (Phase 6, optional) | 1–2 |
