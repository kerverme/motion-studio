// The trusted stage of a story in one world, in a real browser. Only the small scenes written here run on it.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {test, before, after} = require('node:test');
const {chromium} = require('playwright-core');

const folder = path.resolve(__dirname, '../lemo_worker');
const source = readFileSync(path.join(folder, 'stage.js'), 'utf8');
const MOODS = {
  day: {sky: ['#7db4e6', '#bcd9ee', '#f2e6cf'], ambient: '#39406e', light: '#fff0d0', haze: '#dfe8ee', dark: 0, fog: .2, stars: 0, orb: {x: .7, y: .2, r: .05, color: '#fff3c4'}},
  night: {sky: ['#0b1030', '#1c2450', '#3a3a68'], ambient: '#101538', light: '#9fb4ff', haze: '#2a3260', dark: .85, fog: .2, stars: .8},
};
const DATA = {version: 'one-world-v1', words: [.61, .73], start: 0, duration: 4, set: 1, proof: false, world: {w: 1080, h: 1920, horizon: 1000}, moods: MOODS,
  spots: {left: [300, 1300], right: [800, 1100]}, events: [1, 2],
  keys: [{t: 0, x: 300, y: 1300, zoom: 2.4, mood: 'day', level: 1}, {t: 2, x: 800, y: 1100, zoom: 3.2, mood: 'day', level: .5}, {t: 4, x: 800, y: 1100, zoom: 3.6, mood: 'night', level: 0}]};
const GROUND = "{depth: 1, paint(c, k) { k.ground(c, '#8a9a60', [[0, 1000], [540, 980], [1080, 1000]]); }}";
const WORLD = `Stage.world({layers: [${GROUND}]});`;

let browser;
before(async () => { browser = await chromium.launch({executablePath: process.env.CHROME_BIN || '/usr/bin/chromium'}); });
after(() => browser.close());

/** A page with this stage data and code, as the renderer opens it. */
async function stage(t, {world = WORLD, scene = 'Stage.scene({});', size = DATA.world, ...data} = {}) {
  const page = await browser.newPage({viewport: {width: 1080, height: 1920}});
  t.after(() => page.close());
  const told = {...DATA, ...data, world: size};
  const given = source.replace('__STAGE_DATA__', () => JSON.stringify({levels: told.keys.map(({t, level}) => [t, level]), ...told}));
  const html = `<!doctype html><html><head><script>${given}</script></head><body><canvas width="1080" height="1920"></canvas>
    <script>(() => {\n${world}\n})();</script><script>(() => {\n${scene}\n})();</script></body></html>`;
  await page.route('**/*', route => route.request().url() === 'http://fixture.test/film' ? route.fulfill({contentType: 'text/html', body: html}) : route.abort());
  await page.goto('http://fixture.test/film');
  await page.waitForFunction(() => window.READY === true && typeof window.render === 'function', null, {timeout: 15000});
  return {
    page,
    render: time => page.evaluate(at => { window.render(at); }, time),
    /** Middle, number and limits of the pixels that have about this color at this time. */
    find: (time, color, near = 90) => page.evaluate(([at, [r, g, b], near]) => {
      window.render(at);
      const {data} = document.querySelector('canvas').getContext('2d').getImageData(0, 0, 1080, 1920);
      let n = 0, x = 0, y = 0, left = 1080, right = -1, top = 1920;
      for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) < near) {
        const at = i / 4 % 1080, row = Math.floor(i / 4 / 1080); n++; x += at; y += row; left = Math.min(left, at); right = Math.max(right, at); top = Math.min(top, row);
      }
      return {n, x: x / n, y: y / n, left, right, top};
    }, [time, color, near]),
    /** Mean brightness of a square around a pixel. */
    light: (time, x, y, size = 60) => page.evaluate(([at, left, top, side]) => {
      window.render(at);
      const {data} = document.querySelector('canvas').getContext('2d').getImageData(left - side / 2, top - side / 2, side, side);
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2];
      return sum / data.length * 4 / 3;
    }, [time, x, y, size]),
    /** Mean color of such a square. */
    color: (time, x, y, size = 60) => page.evaluate(([at, left, top, side]) => {
      window.render(at);
      const {data} = document.querySelector('canvas').getContext('2d').getImageData(left - side / 2, top - side / 2, side, side), sum = [0, 0, 0];
      for (let i = 0; i < data.length; i++) if (i % 4 < 3) sum[i % 4] += data[i];
      return sum.map(v => Math.round(v / data.length * 4));
    }, [time, x, y, size]),
    picture: time => page.evaluate(async at => {
      window.render(at);
      const bytes = document.querySelector('canvas').getContext('2d').getImageData(0, 0, 1080, 1920).data;
      return [...new Uint8Array(await crypto.subtle?.digest('SHA-256', bytes) ?? [])].join() || bytes.reduce((sum, v, i) => (sum * 31 + v * (i % 97)) >>> 0, 7);
    }, time),
  };
}

test('the page gets ready and its first frame names what is wrong', async t => {
  for (const [code, reason] of [
    [{scene: 'const a = b.c;'}, /b is not defined/],
    [{world: ''}, /Stage\.world was not called/],
    [{scene: ''}, /Stage\.scene was not called/],
    [{scene: `${WORLD} Stage.scene({});`}, /The world is already painted/],
    [{world: "Stage.world({layers: [{depth: .5, paint() {}}]});"}, /One layer must have depth 1/],
    [{world: `Stage.world({finish: 'gold', layers: [${GROUND}]});`}, /Unknown finish "gold"\. Choose from smooth/],
    [{proof: true, scene: "Stage.scene({cast: () => [{who: 'ghost', at: 'left'}]});"}, /cast: Unknown actor "ghost"/],
    [{proof: true, world: `Stage.world({layers: [${GROUND}], actors: {ball: c => c.fillRect(0, 0, 9, 9)}});`, scene: "Stage.scene({cast: () => [{who: 'ball', at: 'moon'}]});"}, /cast: There is no spot "moon"\. Spots: left, right/],
  ]) await assert.rejects((await stage(t, code)).render(0), reason);
});

const BALL = {world: `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 9); }}}});`};

test('the camera is at every approved mark in time, and the subject stands above the words', async t => {
  const film = await stage(t, {...BALL, scene: "Stage.scene({cast: () => [{who: 'ball', at: 'left'}, {who: 'ball', at: 'right'}]});", keys: DATA.keys.map(key => ({...key, mood: 'day'}))});
  const seen = [];
  for (const time of [0, 2, 4]) {
    const {n, x, y} = await film.find(time, [255, 0, 255]);
    assert.ok(n > 100, `a ball is visible at ${time}`);
    assert.ok(Math.abs(x - 540) < 30 && Math.abs(y - 816) < 30, `the subject is at ${x}, ${y} at ${time} s`);
    seen.push(n);
  }
  assert.ok(seen[1] > seen[0] * 1.5, 'zoom 3.2 shows it larger than zoom 2.4');
});

test('a cut changes the picture from one frame to the next, a move does not', async t => {
  const scene = "Stage.scene({cast: () => [{who: 'ball', at: 'right'}]});";
  const keys = DATA.keys.map((key, i) => i === 1 ? {...key, cut: true} : key);
  const moving = await stage(t, {...BALL, scene}), cut = await stage(t, {...BALL, scene, keys});
  const [early, late] = [2 - 1 / 30, 2];
  const [a, b] = [await moving.find(early, [255, 0, 255]), await moving.find(late, [255, 0, 255])];
  assert.ok(a.n && Math.abs(a.x - b.x) < 40);
  assert.equal((await cut.find(early, [255, 0, 255])).n, 0);
  assert.ok((await cut.find(late, [255, 0, 255])).n > 100);
});

test('night takes the light away, and a lamp and its windows give it back', async t => {
  const world = `Stage.world({layers: [{depth: 1, paint(c, k) { k.ground(c, '#8a9a60', [[0, 1000], [1080, 1000]]); c.fillStyle = '#556677'; c.fillRect(900, 1080, 40, 40); },
    lit(c) { c.fillStyle = '#ffee88'; c.fillRect(900, 1080, 40, 40); }}], lights: () => [{at: 'right', r: 90, power: 1}]});`;
  const still = [{t: 0, x: 800, y: 1100, zoom: 3, mood: 'day', level: 1}, {t: 4, x: 800, y: 1100, zoom: 3, mood: 'night', level: 1}];
  const film = await stage(t, {world, keys: still}), window = [540 + 120 * 3.135, 816];
  const [day, night, lamp] = [await film.light(0, 100, 1500), await film.light(4, 100, 1500), await film.light(4, 540, 816)];
  assert.ok(night < day * .5, `${night} against ${day}`);
  assert.ok(lamp > night * 2, `${lamp} against ${night}`);
  assert.ok(await film.light(4, ...window) > await film.light(0, ...window) * 1.2, 'the window glows in the dark only');
});

test('under a lamp black hair stays black, and light things take the colour of the lamp', async t => {
  const world = `Stage.world({layers: [{depth: 1, paint(c) { c.fillStyle = '#8a8a8a'; c.fillRect(-900, -900, 2900, 3800); c.fillStyle = '#1c1820'; c.fillRect(600, 900, 120, 120); }}],
    actors: {head(c) { c.fillStyle = '#1c1820'; c.fillRect(-60, -240, 120, 120); c.fillStyle = '#e8c4a4'; c.fillRect(-60, -120, 120, 120); }}});`;
  const film = async lights => stage(t, {world, scene: `Stage.scene({cast: () => [{who: 'head', x: 420, y: 1140}], lights: () => [${lights}]});`, keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'night', level: 1}]});
  const at = (x, y) => [540 + (x - 540) * 1.045, 960 + (y - 1001) * 1.045, 30], lit = await film("{x: 540, y: 1000, r: 500, power: 1, color: '#ffc070'}"), dark = await film('');
  const pick = async (page, x, y) => page.color(1, ...at(x, y)), sum = ([r, g, b]) => .3 * r + .59 * g + .11 * b;
  const [hair, skin, hole, wall] = [await pick(lit, 420, 960), await pick(lit, 420, 1080), await pick(lit, 660, 960), await pick(lit, 540, 1060)];
  assert.ok(sum(hair) < 60 && sum(hole) < 60, `hair ${hair}, a dark place in the wall ${hole}`);
  assert.ok(sum(skin) > 150 && sum(wall) > 110 && wall[0] - wall[2] > 40, `skin ${skin}, wall ${wall}`);
  const [night, face] = [await pick(dark, 540, 1060), await pick(dark, 420, 1080)];
  assert.ok(sum(wall) > 2 * sum(night) && sum(skin) > 1.8 * sum(face), `without the lamp: wall ${night}, skin ${face}`);
});

test('a lamp over water lays its path on it', async t => {
  const film = await stage(t, {scene: "Stage.scene({lights: () => [{x: 700, y: 700, r: 400, power: 1, mirror: 1100}]});", keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'night', level: 1}]});
  const at = (x, y) => [540 + (x - 540) * 1.045, 960 + (y - 1001) * 1.045, 40], [path, beside, above] = [await film.light(1, ...at(700, 1160)), await film.light(1, ...at(300, 1160)), await film.light(1, ...at(700, 1040))];
  assert.ok(path > beside + 25 && path > above + 20, `on the path ${path}, beside it ${beside}, before the water begins ${above}`);
});

test('what glows in a layer is hidden by everything that stands in front of it', async t => {
  const glow = "lit(c) { c.fillStyle = '#ffee88'; c.fillRect(0, 700, 1080, 700); }";
  // A lit street behind a wall with a window on the left, and a person and a flat thing before a glowing wall.
  const street = `Stage.world({layers: [{depth: .9, paint(c, k) { k.ground(c, '#556677', [[0, 400], [1080, 400]]); }, ${glow}},
    {depth: 1, paint(c) { c.fillStyle = '#8a9a60'; c.fillRect(-900, -900, 2900, 3800); c.clearRect(240, 1000, 200, 300); }}], actors: {panel: {flat: true, draw(c) { c.fillStyle = '#8a9a60'; c.fillRect(-40, -300, 80, 300); }}}});`;
  const room = `Stage.world({layers: [{depth: 1, paint(c) { c.fillStyle = '#556677'; c.fillRect(-900, -900, 2900, 3800); }, ${glow}}, {depth: 1, over: true, paint(c) { c.fillStyle = '#8a9a60'; c.fillRect(900, 700, 300, 700); }}],
    actors: {keeper(c, p, s) { c.fillStyle = '#8a9a60'; c.fillRect(-60, -300, 120, 300); }, cloth: {flat: true, draw(c) { c.fillStyle = '#8a9a60'; c.fillRect(-60, -300, 120, 300); }}}});`;
  const keys = [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'night', level: 1}], at = (x, y) => [540 + (x - 540) * 1.045, 960 + (y - 1001) * 1.045]; // the lowest this camera can go
  const outside = await stage(t, {world: street, scene: "Stage.scene({cast: () => [{who: 'panel', x: 400, y: 1300}]});", keys});
  const [open, wall, panel] = [await outside.light(1, ...at(290, 1150), 40), await outside.light(1, ...at(700, 1150), 40), await outside.light(1, ...at(400, 1150), 40)];
  assert.ok(open > 150 && wall < open * .5 && panel < open * .5, `window ${open}, wall ${wall}, panel ${panel}`);
  const inside = await stage(t, {world: room, scene: "Stage.scene({cast: () => [{who: 'keeper', x: 300, y: 1350}, {who: 'cloth', x: 620, y: 1350}]});", keys});
  const [bare, keeper, cloth, counter] = [await inside.light(1, ...at(460, 1200), 40), await inside.light(1, ...at(300, 1200), 40), await inside.light(1, ...at(620, 1200), 40), await inside.light(1, ...at(980, 1200), 40)];
  assert.ok(bare > 150 && keeper < bare * .5 && cloth < bare * .5 && counter < bare * .5, `wall ${bare}, person ${keeper}, cloth ${cloth}, counter ${counter}`);
});

test('a light is hidden by whoever stands in front of it, on the floor and in the air, and fades with its actor', async t => {
  const shine = "shine(c) { c.globalCompositeOperation = 'lighter'; c.fillStyle = '#806018'; c.fillRect(-400, -200, 800, 260); }", box = color => `c.fillStyle = '${color}'; c.fillRect(-60, -300, 120, 300);`;
  const film = async who => stage(t, {keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'night', level: 1}],
    world: `Stage.world({layers: [${GROUND}, {depth: 1, over: true, paint(c) { c.fillStyle = '#8a9a60'; c.fillRect(840, 1000, 80, 300); }}],
      actors: {strip: {flat: true, draw() {}, ${shine}}, lantern: {draw(c) { c.fillRect(-4, -8, 8, 8); }, ${shine}}, keeper(c) { ${box('#8a9a60')} }, puddle: {flat: true, draw(c) { ${box('#8a9a60')} }}}});`,
    scene: `Stage.scene({cast: s => [{who: 'keeper', x: 250, y: 1190}, {who: '${who}', x: 540, y: 1200, alpha: 2 - s.t}, {who: 'keeper', x: 420, y: 1230}, {who: 'puddle', x: 640, y: 1230}, {who: 'keeper', x: 760, y: 1190, front: true}]});`});
  const at = (x, y) => [540 + (x - 540) * 1.045, 960 + (y - 1001) * 1.045, 40];
  for (const who of ['strip', 'lantern']) {
    const shown = await film(who), light = (x, time = 1) => shown.light(time, ...at(x, 1100));
    const [floor, before, behind, water, counter, guest, half, gone] = [await light(520), await light(420), await light(250), await light(640), await light(880), await light(760), await light(520, 1.5), await light(520, 2)];
    assert.ok(floor > 70, `the light is there: ${floor}`);
    assert.ok(before < floor * .6 && counter < floor * .6 && guest < floor * .6, `${who}: floor ${floor}, before it ${before}, counter ${counter}, before the counter ${guest}`);
    assert.ok(behind > floor * .8 && water > floor * .8, `${who}: floor ${floor}, behind it ${behind}, water on the same floor ${water}`);
    assert.ok(gone < floor * .6 && Math.abs(half - (floor + gone) / 2) < floor * .15, `${who}: a light of half strength: ${floor}, ${half}, ${gone}`);
  }
});

test('a light behind somebody at the water shines through the reflection and does not make it stronger', async t => {
  // The light only adds blue, so the green of the water under a red reflection stays as it is without the light.
  const seen = async shine => {
    const film = await stage(t, {keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'day', level: 1}],
      world: `Stage.world({layers: [{depth: 1, paint(c) { c.fillStyle = '#00c000'; c.fillRect(-900, 900, 2880, 1900); }}],
        actors: {strip: {flat: true, draw() {}, ${shine}}, guest(c) { c.fillStyle = '#c00000'; c.fillRect(-100, -300, 200, 300); }}});`,
      scene: "Stage.scene({cast: () => [{who: 'strip', x: 540, y: 1200}, {who: 'guest', x: 540, y: 1230, mirror: .5}]});"});
    return film.color(1, 540, 1260, 40);
  };
  const plain = await seen(''), lit = await seen("shine(c) { c.globalCompositeOperation = 'lighter'; c.fillStyle = '#0000a0'; c.fillRect(-400, -200, 800, 500); }");
  assert.ok(plain[0] > 50 && plain[1] > 50, `water and reflection: ${plain}`);
  assert.ok(lit[2] > plain[2] + 40 && Math.abs(lit[0] - plain[0]) < 8 && Math.abs(lit[1] - plain[1]) < 8, `without the light ${plain}, with it ${lit}`);
});

test('many lamps behind a few people cost little more than one', async t => {
  const world = `Stage.world({layers: [${GROUND}, {depth: 1, over: true, paint(c) { c.fillStyle = '#8a9a60'; c.fillRect(0, 1500, 1080, 60); }}], actors: {lamp: {draw(c) { c.fillRect(-4, -8, 8, 8); }, shine(c) { c.globalCompositeOperation = 'lighter'; c.fillStyle = '#301808'; c.fillRect(-300, -300, 600, 400); }}, keeper(c) { c.fillStyle = '#8a9a60'; c.fillRect(-100, -700, 200, 700); }}});`;
  const moved = async lamps => {
    const film = await stage(t, {world, keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'night', level: 1}],
      scene: `Stage.scene({cast: () => [...Array(${lamps}).keys()].map(i => ({who: 'lamp', x: 100 + 150 * i, y: 1100 + i})).concat([...Array(3).keys()].map(i => ({who: 'keeper', x: 200 + 300 * i, y: 1400})))});`});
    return film.page.evaluate(() => {
      window.render(1); let sum = 0; const proto = CanvasRenderingContext2D.prototype, draw = proto.drawImage;
      proto.drawImage = function (image, ...a) { sum += a.length > 4 ? a[6] * a[7] : a.length > 2 ? a[2] * a[3] : image.width * image.height; return draw.call(this, image, ...a); };
      window.render(1); proto.drawImage = draw; return sum / 1080 / 1920;
    });
  };
  const [one, six] = [await moved(1), await moved(6)];
  assert.ok(six - one < .5, `pictures of ${one.toFixed(1)} screens are moved for one lamp and ${six.toFixed(1)} for six`);
});

test('every frame is opaque, also where a floor, a sea or a window begins with a straight edge', async t => {
  for (const [edge, zoom, hole] of [[1000, 1.3], [931, 1.7], [1087, 1.1, true], [1012, 2.2, true]]) {
    const wall = hole ? `k.poly(c, '#e2cfae', [[-900, -900], [1980, -900], [1980, 2820], [-900, 2820]]); c.clearRect(300, ${edge - 420}, 480, 420);` : `k.poly(c, '#2f7f93', [[-900, ${edge}], [1980, ${edge}], [1980, 2820], [-900, 2820]]);`;
    const film = await stage(t, {world: `Stage.world({layers: [{depth: 1, paint(c, k) { ${wall} }}]});`, keys: [{t: 0, x: 540, y: edge - 60, zoom, mood: 'day', level: 1}, {t: 4, x: 540, y: edge + 40, zoom: zoom * 1.25, mood: 'day', level: 1}]});
    const least = await film.page.evaluate(() => {
      const c = document.querySelector('canvas').getContext('2d'); let least = 255;
      for (let t = 0; t < 4; t += .4) { window.render(t); const {data} = c.getImageData(540, 0, 1, 1920); for (let y = 0; y < 1920; y++) least = Math.min(least, data[y * 4 + 3]); }
      return least;
    });
    assert.ok(least > 250, `a row of the picture is see-through (${least} of 255) with an edge at ${edge} and zoom ${zoom}`);
  }
});

test('every scene and every new render shows the same world, also when its code rolls dice', async t => {
  const world = `const trees = Array.from({length: 6}, () => Math.random() * 1080);
    Stage.world({layers: [${GROUND}, {depth: 1, paint(c, k) { trees.forEach(x => k.oval(c, '#ff00ff', x, 1100, 20)); }}], actors: {spark: {flat: true, draw(c, p, s) { s.oval(c, '#00ffff', Math.random() * 400 - 200, -60, 12); }}}});`;
  const keys = [{t: 0, x: 540, y: 1100, zoom: 1, mood: 'day', level: 1}], scene = "const place = Math.random() * 400; Stage.scene({cast: () => [{who: 'spark', x: 300 + place, y: 1000}]});";
  const [first, later, again] = [await stage(t, {world, keys}), await stage(t, {world, keys, scene}), await stage(t, {world, keys, scene})];
  const trees = await first.find(0, [255, 0, 255]);
  assert.ok(trees.n > 1000);
  assert.deepEqual(await later.find(0, [255, 0, 255]), trees);
  assert.ok((await later.find(1, [0, 255, 255])).n > 100);
  assert.deepEqual(await again.find(1, [0, 255, 255]), await later.find(1, [0, 255, 255]));
});

test('a thing may be taller or wider than the stage looks at', async t => {
  const long = `Stage.world({layers: [{depth: 1, paint(c, k) { k.ground(c, '#8a9a60', [[0, k.h * .9], [k.w, k.h * .9]]); }}], actors: {rope(c) { c.fillStyle = '#ff00ff'; c.fillRect(-10, -2500, 20, 2500); }, train(c) { c.fillStyle = '#ff00ff'; c.fillRect(0, -60, 1800, 60); },
    back: {flat: true, draw(c) { c.fillStyle = '#ff00ff'; c.fillRect(0, -60, 1800, 60); }}}});`;
  const shaped = async (size, scene, key) => stage(t, {world: long, scene: `Stage.scene({cast: () => [${scene}]});`, keys: [{t: 0, zoom: 1, mood: 'day', level: 1, ...key}], size});
  const rope = await (await shaped({w: 1080, h: 3840, horizon: 2000}, "{who: 'rope', x: 540, y: 2900}", {x: 540, y: 2000})).find(0, [255, 0, 255], 200);
  assert.ok(rope.top < 3, `the rope goes on above the picture, but it ends at row ${rope.top}`);
  for (const who of ['train', 'back']) for (const [flip, side] of [[false, 'right'], [true, 'left']]) {
    const {left, right} = await (await shaped({w: 2160, h: 1920, horizon: 1000}, `{who: '${who}', x: ${flip ? 2160 : 0}, y: 1200, flip: ${flip}}`, {x: 1080, y: 1100})).find(0, [255, 0, 255], 200);
    assert.ok(side === 'right' ? right > 1076 : left < 3, `the ${who} goes on at the ${side}, but it is seen from ${left} to ${right}`);
  }
});

test('the darkest night is still a picture', async t => {
  const blackout = {sky: ['#020308', '#020308', '#030409'], ambient: '#010206', light: '#141414', haze: '#010206', dark: .85, fog: .4, stars: 0};
  const film = await stage(t, {moods: {...MOODS, blackout}, keys: [{t: 0, x: 300, y: 1300, zoom: 2, mood: 'blackout', level: 0}, {t: 4, x: 300, y: 1000, zoom: 1, mood: 'blackout', level: 0}]});
  for (const time of [0, 2, 3.9]) {
    const black = await film.page.evaluate(at => {
      window.render(at);
      const {data} = document.querySelector('canvas').getContext('2d').getImageData(0, 0, 1080, 1920);
      let n = 0;
      for (let i = 0; i < data.length; i += 4) n += .2126 * data[i] + .7152 * data[i + 1] + .0722 * data[i + 2] < 20.4; // what the check of the finished film calls black
      return n * 4 / data.length;
    }, time);
    assert.ok(black < .5, `${Math.round(black * 100)}% of the picture at ${time} s is black`);
  }
});

test('a frame does not depend on the frames before it', async t => {
  const code = {...BALL, scene: "Stage.scene({cast: s => [{who: 'ball', x: 300 + 400 * s.p, y: 1200}], air: [{kind: 'snow'}, {kind: 'embers', at: 'left'}], lights: () => [{at: 'left', r: 200, flicker: .5}]});"};
  const one = await stage(t, code), other = await stage(t, code);
  const forward = [await one.picture(.5), await one.picture(1.7), await one.picture(3.4)];
  const back = [await other.picture(3.4), await other.picture(1.7), await other.picture(.5)];
  assert.deepEqual(back.reverse(), forward);
  assert.equal(new Set(forward).size, 3);
});

test('a walking person puts a foot down and does not slide on it', async t => {
  const film = await stage(t, {
    world: `window.steps = []; Stage.world({layers: [${GROUND}], actors: {walker(c, p, s) { const b = s.body({h: 150}); window.steps.push(b.legs.map(leg => leg[2])); s.limb(c, '#334455', b.legs[0], 12, 8); }}});`,
    scene: "Stage.scene({cast: s => [{who: 'walker', x: 300 + 90 * s.t, y: 1200}]});", keys: [{t: 0, x: 420, y: 1200, zoom: 2, mood: 'day', level: 1}]});
  await film.render(1);
  const feet = await film.page.evaluate(() => Array.from({length: 24}, (_, i) => { const t = 1 + i / 30; window.steps = []; window.render(t); return {at: 300 + 90 * t, legs: window.steps.at(-1)}; }));
  let resting = 0;
  for (const leg of [0, 1]) for (let i = 1; i < feet.length; i++) {
    const [a, b] = [feet[i - 1], feet[i]];
    if (a.legs[leg][1] > -.5 && b.legs[leg][1] > -.5) { resting++; assert.ok(Math.abs(a.at + a.legs[leg][0] - b.at - b.legs[leg][0]) < 1.2, `leg ${leg} slides at frame ${i}`); }
  }
  assert.ok(resting > 12);
});

test('whoever walks to the left looks to the left, also when somebody else leaves the stage', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {bird: {flat: true, draw() {}}, walker(c, p, s) { s.oval(c, '#ff00ff', 30, -40, 9); }}});`;
  const film = await stage(t, {world, scene: "Stage.scene({cast: s => [s.t < 2 && {who: 'bird', x: 200, y: 1000}, {who: 'walker', x: 600 - 60 * s.t, y: 1200}]});", keys: [{t: 0, x: 540, y: 1200, zoom: 1, mood: 'day', level: 1}]});
  for (const time of [1, 1.97, 2.5]) {
    const {x} = await film.find(time, [255, 0, 255], 200), own = 540 + (600 - 60 * time - 540) * 1.045;
    assert.ok(x < own - 20, `at ${time} s the face is at ${x} and the walker at ${own}`);
  }
  // Two of a kind: one comes or leaves, and the other one stays who it is, also when it has stopped before.
  const two = `Stage.world({layers: [${GROUND}], actors: {walker(c, p, s) { if (p.me) (window.speeds ??= {})[Math.round(s.t * 30)] = s.speed; s.oval(c, p.me ? '#ff00ff' : '#00ffff', 30, -40, 9); }}});`;
  const other = "{who: 'walker', x: 200, y: 1000}", me = x => `{who: 'walker', x: ${x}, y: 1200, pose: {me: true}}`, goes = '600 - 60 * s.t', stops = '600 - 200 * Math.min(1, s.t)';
  for (const [cast, x] of [[`[s.t < 2 && ${other}, ${me(goes)}]`, goes], [`[s.t < 2 && ${other}, ${me(stops)}]`, stops], [`[s.t > 2 && ${other}, ${me(stops)}]`, stops], [`[${me(stops)}, s.t < 2 && ${other}]`, stops],
    [`[s.t < 2 && ${other}, ${me(goes)}, ${other}]`, goes]]) {
    const pair = await stage(t, {world: two, scene: `Stage.scene({cast: s => ${cast}});`, keys: [{t: 0, x: 540, y: 1200, zoom: 1, mood: 'day', level: 1}]});
    for (const f of [30, 58, 59, 60, 61, 62, 63, 75]) {
      const face = await pair.find(f / 30, [255, 0, 255], 200), own = 540 + (new Function('s', `return ${x}`)({t: f / 30}) - 540) * 1.045;
      assert.ok(face.n > 150 && face.x < own - 25, `${cast}, frame ${f}: the face is at ${face.x}, the walker at ${own}`);
    }
    if (x === goes) assert.ok((await pair.page.evaluate(() => [58, 59, 60, 61].map(f => window.speeds[f]))).every(v => Math.abs(Math.abs(v) - 60) < 2), `${cast}: it walks on`);
  }
});

test('everybody looks where they go, still does when they stop, and takes a moment to turn round', async t => {
  // The face is the magenta side, the back the cyan one.
  const world = `window.speeds = {}; Stage.world({layers: [${GROUND}], actors: {walker(c, p, s) { window.speeds[s.t.toFixed(2)] = s.speed; s.oval(c, '#ff00ff', 30, -40, 9); s.oval(c, '#00ffff', -30, -40, 9); }}});`;
  const keys = [{t: 0, x: 540, y: 1200, zoom: 1, mood: 'day', level: 1}], looks = async (film, time) => ((await film.find(time, [255, 0, 255], 200)).x - (await film.find(time, [0, 255, 255], 200)).x) / 62.7;
  const film = (cast, more) => stage(t, {world, keys, scene: `Stage.scene({cast: s => [{who: 'walker', y: 1200, ${cast}}]});`, ...more});
  const walk = await film('x: 800 - 200 * s.clamp(s.t - 1)');
  assert.ok(await looks(walk, .5) > .95, 'before the first step to the right, as it was painted');
  assert.ok(await looks(walk, 1.5) < -.95 && await looks(walk, 3) < -.95, 'still to the left after the last step');
  const turn = [];
  for (let f = 24; f <= 36; f++) turn.push(await looks(walk, f / 30));
  assert.ok(turn[0] > .95 && turn.at(-1) < -.95 && turn.slice(1).every((v, i) => turn[i] - v < .5), `it turns within a few frames: ${turn.map(v => v.toFixed(2))}`);
  // Whoever is on the way from the first frame looks there from the first frame, however slowly the way begins.
  for (const x of ['800 - 50 * s.t', '800 - 300 * s.smooth(s.p)', '800 + 6 * s.wave(3) * (1 - s.clamp(s.t)) - 300 * s.smooth(s.p)']) {
    const slow = await film(`x: ${x}`), first = x.includes('wave') ? 1 : 0;
    for (const time of [first, first + 4 / 30, first + .3]) assert.ok(await looks(slow, time) < -.95, `${x} at ${time} s: ${await looks(slow, time)}`);
  }
  // Breathing, rocking or a step back of a hand's width is no way to go.
  const sway = await film('x: 500 + 9 * s.wave(3)');
  for (const time of [.2, .9, 1.6, 2.4]) assert.ok(await looks(sway, time) > .95, `swaying at ${time}`);
  const grows = await film('x: 500 + 9 * s.wave(3), size: s.event(0)');
  for (const time of [1.6, 2, 2.4, 3.4]) assert.ok(await looks(grows, time) > .95, `swaying at ${time}, after it grew out of nothing`);
  // Somebody who has gone far away is small (here half as large), and so are the steps.
  const away = await film('x: 600 - 36 * s.smooth((s.t - 2.5) / 1.5), size: 3 - 2.5 * s.smooth(s.t / 1.5)');
  assert.ok(await looks(away, 1.5) > .45 && await looks(away, 3.9) < -.45, `${await looks(away, 1.5)}, ${await looks(away, 3.9)}`);
  // The scene decides when it wants to: a door slides, and somebody walks backwards.
  const door = await film('x: 800 - 200 * s.clamp(s.t - 1), flip: false');
  assert.ok(await looks(door, 1.5) > .95 && await looks(door, 3) > .95);
  // Somebody who stands elsewhere after a cut did not run there.
  const cut = await film('x: s.t < 2 ? 800 : 300', {keys: [{...keys[0]}, {...keys[0], t: 2, cut: true}]});
  for (const time of [59 / 30, 2]) assert.ok(await looks(cut, time) > .95, `at ${time} s`);
  const speeds = await cut.page.evaluate(() => Object.entries(window.speeds).filter(([t]) => t > 1.8 && t < 2.2));
  assert.ok(speeds.length > 1 && speeds.every(([, v]) => Math.abs(v) < 1), `${speeds}`);
});

test('somebody who shrinks away with a swing is gone, not upside down', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {
    bird(c, p, s) { s.limb(c, '#ff00ff', s.body({h: 300}).legs[0], 30); s.oval(c, '#ff00ff', 0, -100, 90); },
    paper: {flat: true, draw(c, p, s) { const g = c.createRadialGradient(0, -100, 0, 0, -100, 90 + Math.abs(s.speed)); g.addColorStop(0, '#ff00ff'); g.addColorStop(1, '#ff00ff'); c.fillStyle = g; c.fillRect(-80, -180, 160, 160); }}}});`;
  const film = (who, size) => stage(t, {world, proof: true, survey: [], keys: [{t: 0, x: 540, y: 1150, zoom: 1, mood: 'day', level: 1}],
    scene: `const away = u => 1 + 2.70158 * (u - 1) ** 3 + 1.70158 * (u - 1) ** 2; Stage.scene({cast: s => [{who: '${who}', x: 540 - 60 * s.p, y: 1250, size: ${size}}]});`});
  for (const who of ['bird', 'paper']) {
    const shrinks = await film(who, '1 - away(s.event(0))'), seen = [];
    for (let f = 28; f <= 60; f++) seen.push((await shrinks.find(f / 30, [255, 0, 255], 200)).n);
    assert.ok(seen[0] > 20000 && Math.max(...seen.slice(14)) === 0 && seen.every((n, i) => !i || n <= seen[i - 1] + 400), `${who}: ${seen}`);
    // Before it grows out of nothing it has no speed, and nobody asks it to draw.
    const grows = await film(who, 's.event(0)');
    assert.ok((await grows.find(.9, [255, 0, 255], 200)).n === 0 && (await grows.find(3, [255, 0, 255], 200)).n > 20000, who);
    assert.equal((await (await film(who, -1)).find(3, [255, 0, 255], 200)).n, 0, who);
  }
});

test('the measure of the story moves when Studio says so, not with the camera', async t => {
  const film = await stage(t, {levels: [[0, .2], [2.5, .2], [3.3, 1], [3.6, 1], [3.6, 0]], keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'day', level: 1}], scene: "Stage.scene({cast: () => [{who: 'ball', at: 'left'}]});",
    world: `Stage.world({layers: [${GROUND}], actors: {ball(c, p, s) { (window.seen ??= {})[s.t.toFixed(2)] = s.level; c.fillRect(0, 0, 9, 9); }}});`});
  const levelAt = time => film.page.evaluate(at => { window.render(at); return window.seen[at.toFixed(2)]; }, time);
  for (const [time, level] of [[0, .2], [2, .2], [2.5, .2], [2.9, .6], [3.3, 1], [3.5, 1], [3.6, 0], [3.9, 0]]) assert.ok(Math.abs(await levelAt(time) - level) < .001, `at ${time} the level is ${await levelAt(time)} instead of ${level}`);
});

test('a flat thing on the wall slides without turning round', async t => {
  const film = await stage(t, {world: `Stage.world({layers: [${GROUND}], actors: {door: {flat: true, draw(c) { c.fillStyle = '#d02030'; c.fillRect(0, -80, 60, 60); }}}});`, keys: [{t: 0, x: 540, y: 1000, zoom: 1, mood: 'day', level: 1}],
    scene: "Stage.scene({cast: s => [{who: 'door', x: 600 - 200 * s.p, y: 1100}]});"});
  const [before, after] = [await film.find(.1, [208, 32, 48], 120), await film.find(3.9, [208, 32, 48], 120)];
  // Its handle stays on the same side: the picture of it only moves by what it was moved.
  assert.ok(Math.abs(before.x - after.x - 190 * 1.045) < 12, `from ${before.x} to ${after.x}`);
});

test('a thing in a hand or in the air keeps its place in front of what stands behind it', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {wall(c) { c.fillStyle = '#556677'; c.fillRect(-200, -500, 400, 500); }, bird: {flat: true, draw(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 12); }}, bag(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 12); }}});`;
  const film = item => stage(t, {world, keys: [{t: 0, x: 540, y: 1100, zoom: 1, mood: 'day', level: 1}], scene: `Stage.scene({cast: () => [{who: 'wall', x: 540, y: 1200}, {${item}}]});`});
  for (const who of ['bird', 'bag']) {
    assert.equal((await (await film(`who: '${who}', x: 540, y: 1220, dy: -300`)).find(0, [255, 0, 255])).n, 0, 'moved up it stands behind the wall');
    const up = await (await film(`who: '${who}', x: 500, y: 1220, dx: 40, lift: 300`)).find(0, [255, 0, 255], 200), y = 960 + (920 - 1001) * 1.045; // as low as this camera can go
    assert.ok(up.n > 100 && Math.abs(up.x - 540) < 10 && Math.abs(up.y - y) < 10, `${who}: ${JSON.stringify(up)} instead of 540, ${y}`);
  }
  await assert.rejects((await stage(t, {world, scene: "Stage.scene({cast: () => [{who: 'bird', x: 1, y: 2, lift: 'high'}]});", proof: true, survey: []})).render(0), /cast: "bird" needs/);
});

test('whoever is there for a few frames only is drawn in each of them', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {spark: {flat: true, draw(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 9 + 400 * s.clamp(s.t - 1.3)); }}}});`;
  for (const proof of [false, true]) {
    const film = await stage(t, {world, proof, survey: [], scene: "Stage.scene({cast: s => s.t > 1.26 && s.t < 1.49 ? [{who: 'spark', at: 'left'}] : []});", keys: [{t: 0, x: 300, y: 1300, zoom: 2, mood: 'day', level: 1}]});
    for (let f = 38; f <= 44; f++) { // it grows, and nothing of it is cut off
      const {n} = await film.find(f / 30, [255, 0, 255], 200), r = (9 + 400 * Math.max(0, f / 30 - 1.3)) * 2 * 1.045;
      assert.ok(Math.abs(n / (Math.PI * r * r) - 1) < .1, `frame ${f}: ${n} pixels for a radius of ${r}`);
    }
  }
});

test('the second version of a place is shown only to scenes that ask for it', async t => {
  const world = `Stage.world({layers: [${GROUND}, {depth: 1, over: true, set: 2, paint(c) { c.fillStyle = '#ff00ff'; c.fillRect(250, 1250, 80, 80); }}]});`;
  assert.equal((await (await stage(t, {world})).find(0, [255, 0, 255])).n, 0);
  assert.ok((await (await stage(t, {world, set: 2})).find(0, [255, 0, 255])).n > 1000);
});

test('the check before the full render shows other places and reports every fault', async t => {
  const survey = [{spot: 'right', mood: 'night', zoom: 2, level: 0, set: 1}];
  const scene = "Stage.scene({cast: s => [{who: 'ball', at: 'left', pose: {}}]});";
  const world = `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { if (s.t > 1 && s.t < 1.05) throw Error('no such joint'); s.oval(c, '#ff00ff', 0, 0, 9); }}},
    always: s => [{who: 'ball', at: 'right', dy: -40 * s.level}]});`;
  const check = await stage(t, {world, scene, proof: true, survey});
  // Two dashed lines show where the words will stand. They are not in the film.
  const line = async (film, time) => (await film.page.evaluate(at => { window.render(at); const {data} = document.querySelector('canvas').getContext('2d').getImageData(0, 1171, 1080, 1); return data.filter((v, i) => i % 4 === 0 && v > 220).length; }, time));
  assert.ok(await line(check, 0) > 400);
  const view = await check.find(-1, [255, 0, 255]);
  assert.equal(view.n, 0, 'at night the ball has another color');
  assert.ok(await check.light(-1, 100, 1700) < await check.light(0, 100, 1700) * .6);
  await assert.rejects(check.render(31 / 30), /Actor "ball": no such joint/);
  // In the full render a fault in a single frame costs one thing in it, not the clip.
  const film = await stage(t, {world, scene});
  await film.render(31 / 30);
  assert.ok((await film.find(0, [255, 0, 255])).n > 100);
  assert.ok(await line(film, 0) < 40);
});

test('whatever is wrong in a few frames costs one thing in them, and the check names it', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 9); }}, post: {flat: true, draw(c, p, s) { s.oval(c, '#00ffff', 0, 0, 9); }}}});`;
  const keys = DATA.keys.map(key => ({...key, x: 540, y: 1200, zoom: 1, mood: 'day'})), moment = 31 / 30;
  const [ball, post] = [[255, 0, 255], [0, 255, 255]];
  for (const [code, reason, left] of [
    ["{cast: s => [{who: 'post', at: 'right'}, {who: bad(s) ? 'ghost' : 'ball', at: 'left'}]}", /cast: Unknown actor "ghost"\. Actors: ball, post/, false],
    ["{cast: s => [{who: 'post', at: 'right'}, {who: 'ball', at: bad(s) ? 'moon' : 'left'}]}", /cast: There is no spot "moon"/, false],
    ["{cast: s => [{who: 'post', at: 'right'}, {who: 'ball', x: bad(s) ? undefined : 300, y: 1300}]}", /cast: "ball" needs a spot \(at\) or numbers/, false],
    // A list that cannot be made stays as it was: nobody blinks away for a frame.
    ["{cast: s => bad(s) ? 7 : [{who: 'post', at: 'right'}, {who: 'ball', at: 'left'}]}", /cast: this has to be an array/, true],
    ["{cast: s => [{who: 'post', at: 'right'}, {who: 'ball', at: 'left'}], lights: s => [{at: bad(s) ? 'moon' : 'left', r: 200}]}", /scene lights: There is no spot "moon"/, true],
    ["{cast: s => [{who: 'post', at: 'right'}, {who: 'ball', at: 'left'}], lights: s => [{at: 'left', r: 200, color: bad(s) ? 'red' : '#ffcc88'}]}", /scene lights: Use a color like #ff8800 instead of red/, true],
  ]) {
    const given = {world, keys, scene: `const bad = s => s.t > 1.02 && s.t < 1.05; Stage.scene(${code});`};
    await assert.rejects((await stage(t, {...given, proof: true})).render(moment), reason);
    const film = await stage(t, given);
    for (const time of [1, moment, 1.1]) {
      assert.ok((await film.find(time, post)).n > 100, `${reason}: the post is there at ${time}`);
      assert.equal((await film.find(time, ball)).n > 100, time !== moment || left, `${reason}: the ball at ${time}`);
    }
  }
});

test('the check also tries the code that only runs between its pictures', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {ball: {draw(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 9); }, shine(c, p, s) { p.bad && gone.by; }}}});`;
  for (const [code, reason] of [
    ["under(c, s) { now(s) && gone.by; }", /under: gone is not defined/], ["draw(c, s) { now(s) && gone.by; }", /draw: gone is not defined/], ["shine(c, s) { now(s) && gone.by; }", /shine: gone is not defined/],
    ["lights: s => now(s) ? [{at: 'moon', r: 9}] : []", /scene lights: There is no spot "moon"/], ["air: s => now(s) ? [{kind: 'frogs'}] : []", /air: Unknown air "frogs"/],
    ["cast: s => [{who: 'ball', at: 'left', pose: {bad: now(s)}}]", /Actor "ball" shine: gone is not defined/],
  ]) {
    const given = {world, scene: `const now = s => s.t > 1.1 && s.t < 1.5; Stage.scene({${code}});`};
    await assert.rejects((await stage(t, {...given, proof: true})).render(0), reason);
    await (await stage(t, given)).render(0);
  }
});

test('the full render stops when something is missing for more than twelve frames', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { if (s.t > 1 && s.t < 1 + LONG) throw Error('no such joint'); s.oval(c, '#ff00ff', 0, 0, 9); }}}});`;
  const film = long => stage(t, {world: `const LONG = ${long}; ${world}`, scene: "Stage.scene({cast: s => [{who: 'ball', at: 'left'}]});"});
  const run = ({page}) => page.evaluate(() => { for (let f = 0; f < 120; f++) window.render(f / 30); });
  await run(await film(.39)); // eleven frames
  await assert.rejects(run(await film(.6)), /Actor "ball": no such joint/);
});

test('the check of a world with people from photos shows every head alone and large', async t => {
  // One head stands on the joints as they are, one in a picture that the actor made smaller, and the third actor is no person.
  const person = (color, size) => `(c, p, s) => { c.scale(${size}, ${size}); const b = s.body({h: 300}); b.legs.forEach(leg => s.limb(c, '#203040', leg, 30, 20)); s.limb(c, '#203040', [b.hip, b.neck], 60); s.oval(c, '${color}', ...b.head, b.r); }`;
  const world = `Stage.world({layers: [${GROUND}], actors: {tall: ${person('#ff00ff', 1)}, ball: {flat: true, draw(c, p, s) { s.oval(c, '#ffff00', 0, 0, 40); }}, small: ${person('#00ffff', .5)}}});`;
  const check = await stage(t, {world, proof: true, survey: []});
  const [tall, small, figure] = [await check.find(-60, [255, 0, 255]), await check.find(-60, [0, 255, 255]), await check.find(-50, [255, 0, 255])];
  for (const [head, y] of [[tall, 480], [small, 1440]]) assert.ok(Math.abs(head.x - 540) < 20 && Math.abs(head.y - y) < 60 && head.right - head.left > 420, JSON.stringify(head));
  assert.ok(tall.n > 9 * figure.n, `${tall.n} ${figure.n}`);
  assert.equal((await check.find(-60, [255, 255, 0])).n, 0);
  await check.render(1);
  // Of several people in one actor the largest, wherever it stands. One that fails without a pose is missing.
  const family = `{family(c, p, s) { for (const [x, h, color] of [[-300, 90, '#00ffff'], [200, 300, '#ff00ff'], [380, 120, '#00ffff']]) {
    c.save(); c.translate(x, -50); const b = s.body({h}); s.oval(c, color, ...b.head, b.r); c.restore(); } }, broken(c, p) { p.hands[0].push(1); }}`;
  const several = await stage(t, {world: `Stage.world({layers: [${GROUND}], actors: ${family}});`, proof: true, survey: []}), mother = await several.find(-60, [255, 0, 255]);
  assert.ok(Math.abs(mother.x - 540) < 20 && Math.abs(mother.y - 960) < 30 && mother.right - mother.left > 420, JSON.stringify(mother));
  // Nobody of this world stands on joints: an empty picture, not an error.
  const empty = await stage(t, {proof: true, survey: []});
  await empty.render(-60); await empty.render(1);
});

test('the check of the opening scene shows every actor of the world once, also one that no scene has used yet', async t => {
  const actors = `{square(c) { c.fillStyle = '#ff00ff'; c.fillRect(-20, -40, 40, 40); }, tiny: {flat: true, draw(c, p, s) { s.oval(c, '#00ffff', 500, -500, 12); }}, glowing: {shine(c) { c.fillRect(0, 0, 9, 9); }},
    broken(c, p) { c.fillStyle = '#ffff00'; c.fillRect(-20, -40, 40, 40); p.hands[0].push(1); }, hidden() {}, huge: {flat: true, draw(c) { c.fillStyle = '#0000ff'; c.fillRect(-3000, -3000, 6000, 6000); }}}`;
  const check = await stage(t, {world: `Stage.world({layers: [${GROUND}], actors: ${actors}});`, proof: true, survey: []});
  const [square, tiny] = [await check.find(-50, [255, 0, 255]), await check.find(-50, [0, 255, 255])];
  // Two columns in the order of the code: each fills its own place only, and one that fails without a pose does not stop the check.
  assert.ok(square.n > 100000 && Math.abs(square.x - 270) < 20 && Math.abs(square.y - 320) < 20, JSON.stringify(square));
  assert.ok(tiny.n > 4000 && Math.abs(tiny.x - 810) < 60 && Math.abs(tiny.y - 320) < 60, JSON.stringify(tiny));
  const huge = await check.find(-50, [0, 0, 255]);
  assert.ok(huge.n > 300000 && huge.n <= 540 * 640 && Math.abs(huge.x - 270) < 5 && Math.abs(huge.y - 1600) < 5, JSON.stringify(huge));
  await check.render(1);
  // A world without actors has nothing to show, and that is no empty frame.
  const empty = await stage(t, {proof: true, survey: []}), [low, high] = await empty.page.evaluate(() => {
    window.render(-50); const {data} = document.querySelector('canvas').getContext('2d').getImageData(0, 0, 1080, 1920); let low = 255, high = 0;
    for (let i = 0; i < data.length; i += 4) { low = Math.min(low, data[i]); high = Math.max(high, data[i]); }
    return [low, high];
  });
  assert.ok(high - low > 20);
});

test('the last picture of the check says how long the full render will take', async t => {
  const slow = ms => `Stage.world({layers: [${GROUND}], actors: {crowd: {flat: true, draw(c) { for (const end = performance.now() + ${ms}; performance.now() < end;); c.fillRect(0, -9, 9, 9); }}}});`;
  const scene = "Stage.scene({cast: () => [{who: 'crowd', at: 'left'}]});", bar = async (ms, more) => {
    const check = await stage(t, {world: slow(ms), scene, proof: true, survey: [], ...more});
    for (const time of [0, 2, 4 - 1 / 30]) await check.render(time);
    const {n} = await check.find(-99, [255, 255, 255]);
    return n / (1920 * .2) / 1080 * 600;
  };
  const [light, heavy] = [await bar(0), await bar(250)];
  assert.ok(light > 0 && light < 90, `${light} s`);
  // 120 frames with a quarter of a second of work each.
  assert.ok(heavy - light > 26 && heavy - light < 42, `${heavy} s against ${light} s`);
  // The scene that paints the world answers for the longest one: three times as many frames.
  const all = await bar(250, {longest: 12});
  assert.ok(all - light > 84 && all - light < 130, `${all} s against ${light} s`);
  // What the renderer does between two frames counts for every frame, and each picture of a layer once.
  const other = async (world, pause) => {
    const check = await stage(t, {world, proof: true, survey: []});
    for (const time of [0, 2, 4 - 1 / 30]) { await check.render(time); await new Promise(done => setTimeout(done, pause)); }
    return (await check.find(-99, [255, 255, 255])).n / (1920 * .2) / 1080 * 600;
  };
  const layers = ms => `Stage.world({layers: [${GROUND}, {depth: 1, over: true, paint(c) { for (const end = performance.now() + ${ms}; performance.now() < end;); c.fillRect(0, 1900, 9, 9); }}]});`;
  const [quick, waiting, painted] = [await other(layers(0), 0), await other(layers(0), 200), await other(layers(1500), 0)];
  assert.ok(waiting - quick > 20 && waiting - quick < 32, `${waiting} s against ${quick} s`);
  assert.ok(painted - quick > 1.2 && painted - quick < 12, `${painted} s against ${quick} s`);
});

test('the check says whether a frame showed nothing, whatever its own lines and the lens lay over it', async t => {
  const wall = "Stage.world({layers: [{depth: 1, over: true, paint(c) { c.fillStyle = '#8a9a60'; c.fillRect(0, 0, 1080, 1920); }}], actors: {dot: {flat: true, draw(c, p, s) { s.oval(c, '#203040', 0, 0, 40); }}}});";
  for (const [cast, empty] of [["s => [{who: 'dot', at: 'left', front: true}]", false], ["s => s.t < 2 ? [{who: 'dot', at: 'left', front: true}] : []", true]]) {
    const check = await stage(t, {world: wall, scene: `Stage.scene({cast: ${cast}});`, proof: true, survey: [], keys: [{...DATA.keys[0], zoom: 3}]});
    for (const time of [0, 1, 3]) await check.render(time);
    assert.equal(await check.light(-99, 540, 1920 * .85), empty ? 255 : 0);
  }
});

test('a scene on its way to the limit of the sandbox holds every picture for two frames instead of being stopped', async t => {
  const moving = {world: `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { s.oval(c, '#ff00ff', 0, 0, 9); }}}});`,
    scene: "Stage.scene({cast: s => [{who: 'ball', x: 260 + s.t * 20, y: 1300}]});", keys: [{t: 0, x: 300, y: 1300, zoom: 2.4, mood: 'day', level: 1}]};
  // Which frames show the picture before them. Every frame costs this many seconds on the clock of the page, or `later` seconds
  // from the frame `change` on. The pictures of the layers cost a lot more, but only once.
  const pictures = async (seconds, {later = seconds, change = 40, ...more} = {}) => {
    const film = await stage(t, {...moving, duration: 4, ...more});
    return film.page.evaluate(([seconds, later, change]) => {
      let now = 9000; performance.now = () => now;
      const c = document.querySelector('canvas').getContext('2d'), seen = [];
      for (let i = 0; i < 120; i++) {
        window.render(i / 30);
        const {data} = c.getImageData(380, 800, 320, 32); // what moves here tells the frames apart
        seen.push(data.join());
        now += (!i ? 30 : seen[i] === seen[i - 1] ? .02 : i < change ? seconds : later) * 1000; // a picture that is held costs nearly nothing
      }
      return seen.flatMap((picture, i) => picture === seen[i - 1] ? [i] : []);
    }, [seconds, later, change]);
  };
  const sky = {moods: {...MOODS, day: {...MOODS.day, orb: undefined}}};
  assert.deepEqual(await pictures(1.8, sky), []);
  const held = await pictures(2.6, sky);
  assert.ok(held.length > 35 && held.length < 50, `held: ${held}`);
  // Only the beginning was slow: as soon as the rest fits, every frame is drawn again.
  const early = await pictures(4, {...sky, later: .3});
  assert.ok(early.length > 5 && early.at(-1) < 90, `held: ${early}`);
  // But not before there is some time to spare, or frames that cost a little more would bring the next change at once.
  const once = await pictures(2.3, {...sky, later: 2.5, change: 70});
  assert.ok(once.length > 25 && once.at(-1) < 110 && once.every((frame, i) => !i || frame - once[i - 1] === 2), `held: ${once}`);
  // A check is never held: each of its frames is another moment.
  assert.deepEqual(await pictures(2.6, {...sky, proof: true, survey: []}), []);
});

test('the brain may move the picture a little, softly and never past the end of the world', async t => {
  const at = async (shift, more = {}) => {
    const film = await stage(t, {...BALL, scene: `Stage.scene({cast: () => [{who: 'ball', at: 'left'}], shift: ${shift}});`, keys: [{t: 0, x: 300, y: 1300, zoom: 2, mood: 'day', level: 1}], ...more});
    return time => film.find(time, [255, 0, 255]);
  };
  const still = await (await at('[0, 0]'))(1), lifted = await (await at('[-.1, -.1]'))(1), far = await (await at('[-9, 0]'))(1);
  assert.ok(Math.abs(lifted.x - still.x + 108) < 3 && Math.abs(lifted.y - still.y + 192) < 3, `${lifted.x - still.x}, ${lifted.y - still.y}`);
  assert.ok(Math.abs(far.x - still.x + 162) < 3, 'no more than 15 percent');
  const jump = await at('s => [0, s.t > 2 ? -.1 : 0]'), path = [];
  for (let f = 42; f <= 78; f++) path.push((await jump(f / 30)).y);
  assert.ok(path[0] - path.at(-1) > 180);
  assert.ok(Math.max(...path.slice(1).map((y, i) => Math.abs(y - path[i]))) < 20, 'a jump becomes a movement');
  await assert.rejects((await stage(t, {...BALL, scene: 'Stage.scene({shift: 3});', proof: true, survey: []})).render(0), /shift: it has to be \[x, y\]/);
});

test('a scene changes something that is always there by naming it again, and asks for an hour by its name', async t => {
  const world = `Stage.world({layers: [${GROUND}], actors: {lamp: {flat: true, draw(c, p, s) { s.oval(c, p.on === false ? '#00ffff' : '#ff00ff', 0, 0, 20 * (1 - .5 * s.when('night'))); }}}, always: () => [{who: 'lamp', at: 'left'}, {who: 'lamp', at: 'left', dx: 60}]});`;
  const keys = [{t: 0, x: 300, y: 1300, zoom: 2, mood: 'day', level: 1}, {t: 4, x: 300, y: 1300, zoom: 2, mood: 'night', level: 1}];
  const moods = {...MOODS, night: {...MOODS.day, dark: 0}};
  const plain = await stage(t, {world, keys, moods}), own = await stage(t, {world, keys, moods, scene: "Stage.scene({cast: () => [{who: 'lamp', at: 'left', pose: {on: false}}]});"});
  const [both, one, other] = [await plain.find(0, [255, 0, 255]), await own.find(0, [255, 0, 255]), await own.find(0, [0, 255, 255])];
  assert.ok(Math.abs(one.n / both.n - .5) < .05 && Math.abs(other.n / both.n - .5) < .05, `${both.n}: ${one.n} and ${other.n}`);
  assert.ok(Math.abs((await plain.find(2, [255, 0, 255])).n / both.n - .5625) < .05, 'half night: three quarters of the size');
  await assert.rejects((await stage(t, {...BALL, scene: "Stage.scene({cast: s => [{who: 'ball', at: 'left', size: s.when('snow')}]});", proof: true, survey: []})).render(0), /cast: There is no mood "snow"\. Moods: day, night/);
});

test('a scene knows each of its moments and how full the measure is between two marks', async t => {
  const film = await stage(t, {world: `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { const {body} = s; window.head = body({h: 100}).head; }}}});`,
    scene: "window.seen = {}; Stage.scene({cast: s => { window.seen[s.t.toFixed(2)] = [s.event(0), s.event(1, .1), s.level]; return [{who: 'ball', at: 'left'}]; }});"});
  await film.render(1);
  await film.render(1.8);
  const {seen, head} = await film.page.evaluate(() => ({seen: window.seen, head: window.head}));
  assert.deepEqual(seen['1.00'], [0, 0, .75]);
  assert.deepEqual(seen['1.80'].slice(0, 2), [1, 0]);
  assert.ok(head[1] < -80 && Math.abs(head[0]) < 5, `the joints of a body that was taken out of the moment: ${head}`);
});

test('the moment may be copied, and what never changes needs no function', async t => {
  const world = more => `Stage.world({layers: [${GROUND}], ${more ?? ''} actors: {ball: {flat: true, draw(c, p, s) { const {t, ...rest} = s, later = {...s, t: t + 1}; rest.body({h: 90}); rest.oval(c, '#ff00ff', later.wave(1), 0, 9); }}}});`;
  for (const [scene, more] of [
    ["cast: s => { const {t, ...rest} = s; return [{who: 'ball', x: 300 + rest.wave(1) + {...s}.event(0), y: 1300}]; }"], ["cast: s => [{who: 'ball', x: 300 + Object.assign({}, s).event(1), y: 1300}]"], ["under(c, s) { ({...s}).oval(c, '#ff00ff', 300, 1300, 9); }"],
    ["cast: [{who: 'ball', at: 'left'}], lights: [{at: 'left', r: 90}], shake: .2"], ['', "always: [{who: 'ball', at: 'left'}], lights: [{at: 'left', r: 90}],"], ["cast: s => [null, [{who: 'ball', at: 'left'}]]"],
  ]) for (const proof of [false, true]) {
    const film = await stage(t, {world: world(more), scene: `Stage.scene({${scene}});`, proof, survey: [], keys: [{t: 0, x: 300, y: 1300, zoom: 2, mood: 'day', level: 1}]});
    assert.ok((await film.find(1.5, [255, 0, 255], 200)).n > 700, `${scene}${more ?? ''}, ${proof ? 'check' : 'film'}`);
  }
});

test('the check names an event that the scene does not have, and a world that asks for one is only still', async t => {
  const waits = "Stage.scene({cast: s => s.event(2) > 0 ? [{who: 'ball', at: 'left'}] : []});";
  await assert.rejects((await stage(t, {...BALL, scene: waits, proof: true, survey: []})).render(3), /cast: There is no event 2 in this scene\. Events: 0, 1/);
  await (await stage(t, {...BALL, scene: waits})).render(3);
  const world = `Stage.world({layers: [${GROUND}], actors: {ball: {flat: true, draw(c, p, s) { s.oval(c, '#ff00ff', 0, -40 * s.event(2), 9); }}}});`;
  assert.ok((await (await stage(t, {world, scene: "Stage.scene({cast: () => [{who: 'ball', at: 'left'}]});", proof: true, survey: []})).find(0, [255, 0, 255])).n > 100);
});

test('every material, every kind of air and the example of the interface can be drawn', async t => {
  const kinds = ['rain', 'snow', 'dust', 'fireflies', 'petals', 'leaves', 'mist', 'embers', 'sparkle', 'smoke', 'bubbles'];
  const scene = `Stage.scene({cast: () => [{who: 'ball', at: 'left'}], air: [${kinds.map(kind => `{kind: '${kind}', at: 'left'}`)}], shake: () => .4});`;
  const pictures = new Set();
  for (const finish of ['smooth', 'paper', 'paint', 'ink', 'crayon', 'print', 'felt', 'points', 'pixel']) {
    const film = await stage(t, {world: BALL.world.replace('{layers', `{finish: '${finish}', layers`), scene, proof: true, survey: []});
    pictures.add(await film.picture(1));
  }
  assert.equal(pictures.size, 9);
  const [world, example] = readFileSync(path.join(folder, 'stage_example.js'), 'utf8').split(/<\/?script[^>]*>/).filter(text => text.trim());
  const shown = await stage(t, {world, scene: example, proof: true, survey: [{spot: 'right', mood: 'night', zoom: 1.2, level: 1, set: 1}]});
  for (const time of [0, 2, 3.9, -1]) await shown.render(time);
});
