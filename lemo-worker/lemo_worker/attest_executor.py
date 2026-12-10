"""Import an operator-verified legacy Railway receipt. This command cannot queue work."""
import argparse
import json
from pathlib import Path
from uuid import UUID
from urllib.parse import urlparse

from motion_worker.creative_ledger import cache_key, digest
from motion_worker.db import DB
from motion_worker.storage import get_storage
from .recovery import FILES


def attest(db, store, record):
    owner, rid = UUID(record['job_id']), UUID(record['call_id'])
    terminal, audit = record['termination'], record['output_audit']
    if (terminal['state'] != 'destroyed' or audit['state'] != 'no_output'
            or not terminal.get('sandbox_id') or terminal['sandbox_id'] != audit.get('sandbox_id')
            or terminal.get('reference') == audit.get('reference')):
        raise ValueError('Require correlated VM destruction and a separate empty-output audit')
    for event in (terminal, audit):
        uri = urlparse(event.get('reference', ''))
        if uri.scheme != 'https' or not uri.hostname or uri.username or uri.password or uri.query:
            raise ValueError('Use a permanent evidence reference without embedded credentials')
        if event.get('call_id') != str(rid):
            raise ValueError('Evidence must identify this executor call')
    payload = record['render_request']
    if set(payload) != {'identity','attempt','source_key','renderer_image'} or payload['attempt'] != 0:
        raise ValueError('Expected original Canvas2D request')
    import re
    if not re.fullmatch('[a-f0-9]{64}', payload['identity']):raise ValueError('Invalid scene identity')
    with db.lock, db.conn.transaction():
        c = db.conn
        row = c.execute("""SELECT * FROM creative_calls WHERE id=%s AND job_id=%s AND provider='executor'
                           AND category='compute' AND model='canvas2d' FOR UPDATE""", (rid, owner)).fetchone()
        if (not row or row['render_request'] not in (None,payload) or row['status'] not in ('started','uncertain')
                or row['request_hash'] != digest(payload) or row['call_key'] != cache_key('compute','canvas2d',payload)):
            raise ValueError('Legacy reservation and submitted scene fingerprint must match exactly')
        stored = c.execute('SELECT result FROM creative_cache WHERE cache_key=%s FOR UPDATE',(row['call_key'],)).fetchone()
        if not stored or stored['result'].get('owner') != str(owner):raise ValueError('Original cache owner changed')
        if not store.inspect_size(payload['source_key']):raise ValueError('Source file missing')
        keys = [f'jobs/{owner}/lemo/{payload["identity"]}/{n}' for n in FILES] + [f'lemo-receipts/{rid}/archive.tar']
        if any(store.inspect_size(key) is not None for key in keys):
            raise ValueError('Output exists; inspect the files instead')
        c.execute("""INSERT INTO lemo_executor_attestations(call_id,request_hash,sandbox_id,termination_reference,output_reference)
                     VALUES(%s,%s,%s,%s,%s) ON CONFLICT(call_id) DO NOTHING""",
                  (rid,row['request_hash'],terminal['sandbox_id'],terminal['reference'],audit['reference']))


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence',type=Path,help='Reviewed evidence JSON from the operations investigation')
    args=parser.parse_args()
    attest(DB(),get_storage(),json.loads(args.evidence.read_text()))
    print('Legacy executor evidence recorded. Use Studio to inspect the original reservation.')
