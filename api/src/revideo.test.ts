import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { Hono } from 'hono';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import { revideoStore, RevideoIntegrityError, type RevideoStore } from './revideo-storage.js';

process.env.MOTION_UI_PASSWORD = 'fixture-password';
process.env.BUFFER_API_KEY = 'mock-buffer';
process.env.MOTION_PUBLIC_URL = 'https://studio.cloudbath.co';
const { registerUi } = await import('./ui.js');
const pgUrl = process.env.REVIDEO_TEST_DATABASE_URL;
const local = pgUrl ? null : new PGlite();
const sqlPool = pgUrl ? new pg.Pool({ connectionString: pgUrl }) : null;
const query = async (sql: string, values: any[] = []) => {
  if (sqlPool) return sqlPool.query(sql, values);
  const result = await local!.query(sql, values);
  return { rows: result.rows as any[], rowCount: result.affectedRows || result.rows.length };
};
const pool = sqlPool || { query, connect: async () => ({ query, release() {} }) };
const app = new Hono();
const file = Buffer.from('0000ftypisom0000fixture');
const digest = createHash('sha256').update(file).digest('hex');
const clip = {
  asset_id: randomUUID(),
  project_id: 'p_0123456789abcdef',
  job_id: randomUUID(),
  title: 'เที่ยวทะเล',
  model: 'fixture video',
  bytes: file.length,
  sha256: digest,
};
const owner = { authorization: 'Bearer test-owner', 'content-type': 'application/json' };
const storage = new Map<string, Buffer>();
let prepares = 0,
  reads = 0;
const store: RevideoStore = {
  async prepare(key) {
    prepares++;
    return storage.has(key) ? {} : { upload_url: 'https://test-bucket.invalid/put', headers: {} };
  },
  async verify(key, meta) {
    const bytes = storage.get(key);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== meta.sha256)
      throw new RevideoIntegrityError('ไฟล์ MP4 ไม่ตรง');
  },
  async read(key, range) {
    reads++;
    const bytes = storage.get(key)!;
    return new Response(range ? bytes.subarray(range.start, range.end + 1) : bytes).body!;
  },
};
registerUi(app, pool as pg.Pool, {
  API_TOKEN: 'test-owner',
  retryJob: async () => ({ ok: true }),
  revideoStore: () => store,
});
const nativeFetch = globalThis.fetch;
const bufferCalls: string[] = [];
let mediaUrl = '';
let writes = 0;
before(async () => {
  const dir = new URL('../migrations/', import.meta.url);
  if (sqlPool) {
    const name = (await query('SELECT current_database() AS name')).rows[0].name;
    assert.equal(name, 'revideo_import_test', 'Only run on a disposable Re:Video test database');
    assert.equal((await query("SELECT to_regclass('episodes') AS episodes")).rows[0].episodes, null);
  }
  for (const file of readdirSync(dir)
    .filter((s) => s.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(new URL(file, dir), 'utf8');
    if (sqlPool) await sqlPool.query(sql);
    else await local!.exec(sql);
  }
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(String(url)).hostname, 'api.buffer.com');
    const gql = JSON.parse(String(init?.body)).query as string;
    bufferCalls.push(gql);
    if (gql.includes('createPost(')) {
      assert.ok(gql.includes(mediaUrl));
      assert.equal(
        (await app.request(new URL(mediaUrl).pathname)).status,
        200,
        'confirmed pending post can fetch MP4'
      );
      writes++;
      return Response.json({ data: { createPost: { post: { id: 'mock-scheduled', status: 'scheduled' } } } });
    }
    if (gql.includes('organizations'))
      return Response.json({ data: { account: { organizations: [{ id: 'org', name: 'test' }] } } });
    if (gql.includes('channels'))
      return Response.json({ data: { channels: [{ id: 'ig', name: 'IG', service: 'instagram' }] } });
    return Response.json({ data: { posts: { edges: [] } } });
  };
});
after(async () => {
  // Keep the scheduled Buffer reconciliation on the fixture DB and mock transport as well.
  if (writes) await new Promise((resolve) => setTimeout(resolve, 5200));
  globalThis.fetch = nativeFetch;
  if (sqlPool) await sqlPool.end();
  else await local!.close();
});

async function ticket() {
  const r = await app.request('/app/api/revideo/imports', { method: 'POST', headers: owner });
  assert.equal(r.status, 201);
  const picker = new URL((await r.json()).picker_url);
  assert.equal(picker.origin, 'https://video.cloudbath.co');
  const [id, bearer] = picker.hash.slice(1).split('.');
  return {
    id,
    step: (stage: string, body: unknown = {}) =>
      app.request('/integrations/revideo/imports/' + id + '/' + stage, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
  };
}

test('only a verified finished MP4 reaches Ready, with editable captions and an explicit per-channel publication', async () => {
  const one = await ticket(),
    two = await ticket();
  assert.equal((await app.request('/app/api/revideo/imports', { method: 'POST' })).status, 401);
  assert.equal(
    (await app.request('/integrations/revideo/imports/' + one.id + '/prepare', { method: 'POST' })).status,
    401
  );
  assert.equal((await one.step('complete')).status, 409);
  assert.equal(
    (await one.step('prepare', { ...clip, url: 'https://source.invalid/reference.mp4' })).status,
    422
  );
  assert.equal((await (await one.step('prepare', clip)).json()).step, 'transfer');
  assert.equal((await one.step('prepare', { ...clip, asset_id: randomUUID() })).status, 409);
  const key = 'imports/revideo/' + clip.asset_id + '/' + digest + '.mp4';
  storage.set(key, Buffer.from('incomplete'));
  assert.equal((await one.step('complete')).status, 409);
  assert.equal((await query('SELECT id FROM episodes')).rows.length, 0);
  storage.set(key, file);
  const resumed = await (await one.step('prepare', clip)).json();
  assert.equal(resumed.upload_url, undefined, 'reuse an upload that succeeded before a dropped response');
  assert.equal((await two.step('prepare', clip)).status, 200);
  const completions = sqlPool
    ? await Promise.all([one.step('complete'), two.step('complete')])
    : [await one.step('complete'), await two.step('complete')];
  const [a, b] = await Promise.all(
    completions.map(async (r) => {
      assert.equal(r.status, 200);
      return r.json();
    })
  );
  assert.equal(a.episode_id, b.episode_id);
  assert.deepEqual([a.already_imported, b.already_imported].sort(), [false, true]);
  assert.equal((await query('SELECT id FROM publication_handoffs')).rows.length, 1);
  assert.equal((await query('SELECT id FROM jobs')).rows.length, 0);
  assert.equal((await query('SELECT id FROM publish_log')).rows.length, 0);
  const caption = 'คลิปทะเลสำหรับวันหยุด #เที่ยวทะเล';
  const detail = '/app/api/episodes/' + a.episode_id;
  const saved = await app.request(detail + '/revideo-caption', {
    method: 'PATCH',
    headers: owner,
    body: JSON.stringify({ caption }),
  });
  assert.equal(saved.status, 200);
  const [ep] = (await (await app.request('/app/api/episodes?tab=ready', { headers: owner })).json()).episodes;
  assert.equal(ep.source_type, 'revideo');
  assert.equal(ep.video_model, clip.model);
  assert.equal(ep.captions.instagram, caption);
  assert.equal(ep.video_bytes, file.length);
  mediaUrl = ep.video_url;
  const media = new URL(mediaUrl).pathname;
  assert.equal((await app.request(media)).status, 401);
  const download = await app.request(media + '?download=1', { headers: owner });
  assert.match(download.headers.get('content-disposition') || '', /^attachment; filename="revideo-[0-9a-f-]+\.mp4"$/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), file);
  const range = await app.request(media, { headers: { ...owner, range: 'bytes=4-7' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'ftyp');
  const n = reads;
  const head = await app.request(media, { method: 'HEAD', headers: owner });
  assert.equal(head.headers.get('content-length'), String(file.length));
  assert.equal(reads, n);
  assert.equal((await app.request(media, { headers: { ...owner, range: 'bytes=1000-' } })).status, 416);
  const post = (confirm: boolean) =>
    app.request(detail + '/publish', {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ confirm, mode: 'addToQueue', posts: [{ channelId: 'ig', text: caption }] }),
    });
  assert.equal((await post(false)).status, 422);
  assert.deepEqual(bufferCalls, [], 'import, editing and preview must not contact Buffer');
  assert.equal((await (await post(true)).json()).results[0].status, 'sent');
  assert.equal((await (await post(true)).json()).results[0].status, 'skipped');
  assert.equal(writes, 1);
  const before = prepares;
  assert.equal((await (await one.step('prepare', clip)).json()).ui_status, 'used');
  assert.equal(prepares, before, 'a repeated import does not copy or generate media');
  await query("UPDATE episodes SET ui_status='deleted' WHERE id=$1", [ep.id]);
  assert.equal((await (await two.step('complete')).json()).ui_status, 'deleted');
  assert.equal((await app.request(media, { headers: owner })).status, 404);
  await query("UPDATE revideo_import_tickets SET expires_at=now()-interval '1 minute' WHERE id=$1", [two.id]);
  assert.equal((await two.step('complete')).status, 410);
});

test('private storage signs exact bytes and validates both the MP4 header and digest on recovery', async () => {
  const client = new S3Client({
    region: 'us-east-1',
    endpoint: 'https://bucket.invalid',
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test-only' },
  });
  let content: Buffer | null = null;
  let offline = false;
  client.send = (async (cmd: any) => {
    if (offline) throw Error('offline');
    if (content === null) throw Object.assign(Error('missing'), { $metadata: { httpStatusCode: 404 } });
    return cmd instanceof HeadObjectCommand
      ? { ContentLength: content.length, ContentType: 'video/mp4', ETag: 'test' }
      : { Body: Readable.from([content.subarray(0, 5), content.subarray(5)]) };
  }) as any;
  const store = revideoStore({ client, bucket: 'test' });
  const put = await store.prepare('test.mp4', clip);
  const signed = new URL(put.upload_url!).searchParams.get('X-Amz-SignedHeaders')!.split(';');
  for (const h of ['content-length', 'content-type', 'x-amz-checksum-sha256'])
    assert.ok(signed.includes(h), h);
  assert.equal(put.headers?.['x-amz-checksum-sha256'], Buffer.from(digest, 'hex').toString('base64'));
  content = file;
  await store.verify('test.mp4', clip);
  assert.deepEqual(await store.prepare('test.mp4', clip), {});
  content = Buffer.from(file);
  content[5] = 0;
  await assert.rejects(store.verify('test.mp4', clip), RevideoIntegrityError);
  await assert.rejects(
    store.verify('test.mp4', {
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    }),
    RevideoIntegrityError
  );
  assert.ok((await store.prepare('test.mp4', clip)).upload_url);
  offline = true;
  await assert.rejects(store.prepare('test.mp4', clip), /offline/);
  client.destroy();
});
