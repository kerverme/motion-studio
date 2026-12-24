"""Bundle trusted fonts and clean up the legacy scene text helper without an LLM call."""
import base64, json, re
from html.parser import HTMLParser
from pathlib import Path
from engine.core import FD

VERSION = 'all-text-kanit-v3'
ROLES_VERSION = 'all-text-kanit-v2'
LEGACY_VERSION = 'all-text-kanit-v1'
REPAIR_VERSIONS = {LEGACY_VERSION, ROLES_VERSION, VERSION}
MARKER = 'motion-trusted-typography'


class _SceneHead(HTMLParser):
    """Locate the start of head contents without reserializing the scene's code."""
    position = None

    def handle_starttag(self, tag, attrs):
        if self.position is not None or tag == 'html':
            return
        line, column = self.getpos()
        if tag == 'head':
            column += len(self.get_starttag_text())
        # With an omitted head, insert before the first element. The injected
        # meta opens the browser's implicit head, preserving existing head children.
        self.position = line, column

    def handle_endtag(self, tag):
        if self.position is None and tag in ('head', 'body', 'html', 'br'):
            self.position = self.getpos()

    def handle_data(self, data):
        if self.position is None:
            if self.getpos() == (1, 0):
                data = data.removeprefix('\ufeff')
            if data.strip(' \t\n\r\f'):
                raise ValueError('Expected an HTML scene document before its drawing code')

    @classmethod
    def offset(cls, source):
        header = cls()
        header.feed(source)
        header.close()
        if header.position is None:
            raise ValueError('Scene source contains no HTML elements')
        line, column = header.position
        line_start = 0
        for _ in range(1, line):
            line_start = source.index('\n', line_start) + 1
        return line_start + column


def bind_motion_text_imports(html):
    """MotionText is our global API, not an export of the pinned upstream library."""
    pattern = r'''(?m)^[ \t]*import\s*\{(?P<names>[^{};]+)\}\s*from\s*(?P<quote>['"])/core/lib\.js(?P=quote)[ \t]*;?'''
    def bind(match):
        keep, bindings = [], []
        for item in match['names'].split(','):
            item = item.strip()
            if not item: continue
            helper = re.fullmatch(r'MotionText(?:\s+as\s+([A-Za-z_$][\w$]*))?', item)
            if helper: bindings.append(f'const {helper[1] or "MotionText"} = window.MotionText;')
            else: keep.append(item)
        if not bindings: return match[0]
        imports = ["import { " + ', '.join(keep) + " } from '/core/lib.js';"] if keep else []
        return '\n'.join(imports + bindings)
    # Only script bodies are eligible; retain other imports and all scene drawing code.
    return re.sub(r'(<script\b[^>]*>)([\s\S]*?)(</script\s*>)',
                  lambda m: m[1] + re.sub(pattern, bind, m[2]) + m[3], html, flags=re.I)


def prepare_source(html, version=LEGACY_VERSION):
    if MARKER in html:
        raise ValueError('Source already contains a typography runtime; use its original source')
    html = bind_motion_text_imports(html)
    offset = _SceneHead.offset(html)
    js = Path(__file__).with_suffix('.js').read_text().replace('__TEXT_VERSION__', version)
    for weight in (700, 800):
        js = js.replace(f'__KANIT_{weight}__', base64.b64encode((Path(FD)/f'Kanit-{weight}.ttf').read_bytes()).decode())
    licence = (Path(FD)/'OFL-Kanit.txt').read_text().replace('--', '—')
    css = '*{font-family:"Motion Kanit",sans-serif!important;font-synthesis:none!important;text-shadow:none!important}canvas{image-rendering:auto!important}'
    payload = f'<meta charset="utf-8"><!-- Bundled Kanit font licence:\n{licence}\n--><style>{css}</style><script id="{MARKER}">{js}</script>'
    result = html[:offset] + payload + html[offset:]
    if len(result) > 600000 or len(result.encode()) > 750000:
        raise ValueError('Scene plus trusted fonts exceeds renderer input limit')
    return result


def proof_source(prepared, times):
    """The prepared scene with a remapped clock: frame n of the renderer shows the scene at times[n]."""
    end = prepared.index('</script>', prepared.index(f'<script id="{MARKER}">')) + len('</script>')
    js = Path(__file__).with_name('proof.js').read_text().replace('__PROOF_TIMES__', json.dumps(times))
    return prepared[:end] + f'<script>{js}</script>' + prepared[end:]


def repair_source(html):
    # This is the old generated helper contract, not an arbitrary JavaScript rewrite.
    # Unsupported sources fail visibly rather than claiming a partial text repair.
    pattern = r'^function text\(s,x,y,size,fill=I,stroke=null,max=1000\)\{[^\n]*\}$'
    replacement = 'function text(s,x,y,size,fill=I,stroke=null,max=1000){MotionText.draw(c,s,x,y,size>=72?Math.max(108,size):Math.max(48,size),stroke||fill,null,max)}'
    html, count = re.subn(pattern, replacement, html, flags=re.M)
    if count != 1:
        if 'MotionText.draw(' not in html and 'MotionText.drawRole(' not in html: raise ValueError('Unsupported scene text helper; review source before typography repair')
    # Remove the offset copy of a headline, preserving its actual text and final position.
    duplicate = r"text\((?P<text>'[^'\n]*'|\"[^\"\n]*\"),(?P<x1>\d+),(?P<y1>\d+),(?P<size>\d+),\w+,(?P<stroke>\w+),(?P<width>\d+)\);(?P<front>text\((?P=text),(?P<x2>\d+),(?P<y2>\d+),(?P=size),\w+,(?P=stroke),(?P=width)\);)"
    def clean(match):
        if abs(int(match['x1'])-int(match['x2'])) <= 16 and abs(int(match['y1'])-int(match['y2'])) <= 16:
            return match['front']
        return match[0]
    return re.sub(duplicate, clean, html)
