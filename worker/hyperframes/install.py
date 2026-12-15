"""Build-time extraction only. Never import this from a worker."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
from urllib.request import urlopen


def install():
    here = Path(__file__).resolve().parent
    lock = json.loads((here / 'runtime.lock.json').read_text())
    with urlopen(lock['url'], timeout=40) as response:
        raw = response.read(20_000_000)
    if hashlib.sha512(raw).digest() != base64.b64decode(lock['sha512base64']):
        raise ValueError('Unexpected @hyperframes/core archive')
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:gz') as archive:
        runtime = archive.extractfile('package/dist/hyperframe.runtime.iife.js').read()
        notice = archive.extractfile('package/LICENSE').read()
    if hashlib.sha256(runtime).hexdigest() != lock['sha256']:
        raise ValueError('Unexpected @hyperframes/core runtime')
    out = here / 'vendor'
    out.mkdir(exist_ok=True)
    (out / 'LICENSE').write_bytes(notice)
    (out / 'runtime.js').write_bytes(runtime)


if __name__ == '__main__':
    install()
