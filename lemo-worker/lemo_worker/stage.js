// Trusted stage for a story that stays in one world. Runs after the typography runtime and before the drawing brain's code.
// The brain paints the world once, in plain daylight colours, and says who is where. Camera, parallax, time of day, light,
// air and lens belong to this script, so that they are the same in every scene and the renderer finishes in time.
(() => {
  const data = __STAGE_DATA__, W = 1080, H = 1920, FPS = 30, TAU = Math.PI * 2;
  const {w: WW, h: WH, horizon} = data.world, {spots} = data;
  const AREA = W * H * 2.5; // the most pixels that one cached picture of a layer may have
  const FAR = .8; // layers below this depth are scenery: lamps of the story do not reach them
  const SHAKE = 26, frames = Math.ceil(data.duration * FPS - 1e-6);

  // ---- small helpers, also given to the brain
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v)), lerp = (a, b, u) => a + (b - a) * u;
  const smooth = u => { u = clamp(u); return u * u * (3 - 2 * u); };
  const hash = n => { const v = Math.sin(n * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };
  const noise = x => { const i = Math.floor(x); return lerp(hash(i), hash(i + 1), smooth(x - i)); };
  const rgb = color => {
    const hex = /^#([0-9a-f]{6})$/i.exec(color);
    if (!hex) throw Error(`Use a color like #ff8800 instead of ${color}`);
    return [0, 2, 4].map(i => parseInt(hex[1].slice(i, i + 2), 16));
  };
  const mix = (a, b, u) => { const p = rgb(a), q = rgb(b); return '#' + p.map((v, i) => Math.round(lerp(v, q[i], clamp(u))).toString(16).padStart(2, '0')).join(''); };
  const rgba = (color, alpha) => `rgba(${rgb(color).join()},${clamp(alpha)})`;
  // The darkest night is still a picture. A phone shows nothing below this, and the check of the finished film would miss a frame.
  const visible = (color, least) => { const p = rgb(color), more = least - p.reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0); return more > 0 ? '#' + p.map(v => Math.min(255, Math.ceil(v + more)).toString(16).padStart(2, '0')).join('') : color; };
  const moods = Object.fromEntries(Object.entries(data.moods).map(([id, mood]) => [id, {...mood, sky: mood.sky.map(color => visible(color, 24)), ambient: visible(mood.ambient, 30)}]));
  const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  // A picture that is finished. The browser would copy a canvas for every frame that shows it.
  const still = (w, h, draw) => { const c = new OffscreenCanvas(w, h); draw(c.getContext('2d', {willReadFrequently: true})); return c.transferToImageBitmap(); };
  const spot = id => {
    if (!Object.hasOwn(spots, id)) throw Error(`There is no spot "${id}". Spots: ${Object.keys(spots).join(', ')}`);
    return {x: spots[id][0], y: spots[id][1]};
  };
  function curve(points, closed = false, steps = 12) {
    const n = points.length, at = i => closed ? points[(i + n) % n] : points[clamp(i, 0, n - 1)], out = [];
    for (let i = 0; i < (closed ? n : n - 1); i++) for (let k = 0; k < steps; k++) {
      const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)], u = k / steps;
      out.push([0, 1].map(j => .5 * (2 * b[j] + (c[j] - a[j]) * u + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * u * u + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * u ** 3)));
    }
    if (!closed) out.push(at(n - 1));
    return out;
  }
  const trace = (c, points) => { c.beginPath(); points.forEach((p, i) => i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])); };
  const dots = new Map();
  function dot(color) { // a soft round light, kept per color
    if (!dots.has(color)) {
      dots.set(color, still(192, 192, g => {
        const k = g.createRadialGradient(96, 96, 0, 96, 96, 96);
        for (const [at, a] of [[0, 1], [.12, .74], [.3, .4], [.55, .14], [.8, .03], [1, 0]]) k.addColorStop(at, rgba(color, a));
        g.fillStyle = k; g.fillRect(0, 0, 192, 192);
      }));
    }
    return dots.get(color);
  }
  function glow(c, x, y, r, color = '#ffd28a', alpha = .6) {
    if (!(r > 0) || !(alpha > 0)) return;
    // Screen instead of addition: two lamps near a white wall stay warm and do not burn out.
    c.save(); c.globalCompositeOperation = 'screen'; c.globalAlpha *= clamp(alpha);
    c.drawImage(dot(color), x - r, y - r, 2 * r, 2 * r); c.restore();
  }
  // Two bones from a to b; `bend` says to which side the elbow or the knee goes.
  function bones(a, b, one, two, bend) {
    const dx = b[0] - a[0], dy = b[1] - a[1], far = Math.hypot(dx, dy) || 1e-6, d = Math.min(far, (one + two) * .998), u = [dx / far, dy / far];
    const q = (one * one - two * two + d * d) / (2 * d), h = Math.sqrt(Math.max(0, one * one - q * q)) * bend;
    return [a, [a[0] + u[0] * q - u[1] * h, a[1] + u[1] * q + u[0] * h], [a[0] + u[0] * d, a[1] + u[1] * d]];
  }
  // The joints of a person who looks to the right, feet at y = 0. Walking follows the distance covered, so that no foot slides.
  function body(pose, own) {
    const h = pose.h ?? 100, r = (pose.head ?? .11) * h, leg = (pose.legs ?? .46) * h, trunk = h - leg - 2.05 * r, arm = .36 * h * (pose.arms ?? 1), stride = .2 * h;
    const go = clamp(pose.walk ?? Math.abs(own.speed) / (h * .35)), sit = clamp(pose.sit ?? 0), kneel = clamp(pose.kneel ?? 0) * (1 - sit), phase = own.step / (4 * stride) * TAU;
    const breath = Math.sin(own.T * 1.9 + own.seed) * .004 * h, lean = (pose.lean ?? 0) + .07 * go;
    const turn = (x, y, a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
    const hip = [0, -lerp(lerp(leg * .985 - Math.abs(Math.cos(phase)) * .022 * h * go, (pose.seat ?? .27 * h), sit), .29 * h, kneel)];
    const up = (along, x = 0) => { const q = turn(x, -along, lean); return [hip[0] + q[0], hip[1] + q[1]]; };
    const neck = up(trunk + breath), chest = up(trunk * .62), nod = lean + (pose.nod ?? 0), q = turn(0, -r * 1.06, nod), head = [neck[0] + q[0], neck[1] + q[1]];
    const legs = [Math.PI, 0].map((shift, i) => {
      const u = ((phase + shift) / TAU % 1 + 1) % 1, stance = u < .5, v = stance ? u * 2 : u * 2 - 1;
      const step = [(stance ? 1 - 2 * v : 2 * smooth(v) - 1) * stride, stance ? 0 : -Math.sin(v * Math.PI) * .07 * h], stand = [(i ? .035 : -.045) * h, 0];
      let foot = [lerp(stand[0], step[0], go), lerp(0, step[1], go)];
      foot = [lerp(foot[0], (.27 + .05 * i) * h, sit), lerp(foot[1], 0, sit)]; foot = [lerp(foot[0], (i ? .15 : -.25) * h, kneel), foot[1]];
      return bones(hip, foot, leg * .51, leg * .51, -1);
    });
    const arms = [0, Math.PI].map((shift, i) => {
      const shoulder = up(trunk * .9 + breath, (i ? .01 : -.01) * h), swing = Math.sin(phase + shift + Math.PI / 2) * .15 * h * go;
      let hand = [shoulder[0] + .03 * h + swing + .1 * h * sit, shoulder[1] + arm * (.95 - .05 * go) - Math.abs(swing) * .25 - .1 * h * sit];
      const to = pose.hands?.[i]; if (to) hand = [lerp(hand[0], to[0], clamp(to[2] ?? 1)), lerp(hand[1], to[1], clamp(to[2] ?? 1))];
      return bones(shoulder, hand, arm * .52, arm * .52, 1);
    });
    return {h, r, hip, chest, neck, head, lean, go, legs, arms};
  }
  const kit = Object.freeze({
    w: WW, h: WH, TAU, clamp, lerp, smooth, hash, noise, mix, rgba, spot, curve, glow,
    // A closed, soft shape through these points.
    blob(c, color, points) { trace(c, curve(points, true)); c.closePath(); c.fillStyle = color; c.fill(); },
    // Straight edges: walls, roofs, boards.
    poly(c, color, points) { trace(c, points); c.closePath(); c.fillStyle = color; c.fill(); },
    oval(c, color, x, y, a, b = a, turn = 0) { c.beginPath(); c.ellipse(x, y, a, b, turn, 0, TAU); c.fillStyle = color; c.fill(); },
    // Ground, a hill or water: everything below a soft line from left to right. It goes on far below, and past the sides that it
    // reaches, so that no camera finds its end. A line that starts or ends inside the world is an island.
    ground(c, color, points) {
      const line = curve(points), low = WH + 900, [a, b] = [line[0], line.at(-1)];
      trace(c, [...(a[0] <= 0 ? [[-900, low], [-900, a[1]]] : [[a[0], low]]), ...line, ...(b[0] >= WW ? [[WW + 900, b[1]], [WW + 900, low]] : [[b[0], low]])]); c.closePath(); c.fillStyle = color; c.fill();
    },
    // An arm, a leg, a trunk, a tail: a soft line that gets thinner from a to b.
    limb(c, color, points, a, b = a) {
      const line = curve(points, false, 8); c.fillStyle = color;
      const side = s => line.map((p, i) => { const q = line[Math.min(i + 1, line.length - 1)], o = line[Math.max(i - 1, 0)], l = Math.hypot(q[0] - o[0], q[1] - o[1]) || 1, r = s * lerp(a, b, i / (line.length - 1)) / 2; return [p[0] - (q[1] - o[1]) / l * r, p[1] + (q[0] - o[0]) / l * r]; });
      trace(c, [...side(1), ...side(-1).reverse()]); c.closePath(); c.fill();
      for (const [p, r] of [[line[0], a / 2], [line.at(-1), b / 2]]) { c.beginPath(); c.arc(p[0], p[1], r, 0, TAU); c.fill(); }
    },
    // Colors from (x0,y0) to (x1,y1).
    fade(c, x0, y0, x1, y1, ...colors) { const g = c.createLinearGradient(x0, y0, x1, y1); colors.forEach((k, i) => g.addColorStop(i / Math.max(1, colors.length - 1), k)); return g; },
  });

  // ---- what the brain hands over
  let world, scene, failure, current = 0;
  const missed = new Set(), lists = {};
  addEventListener('error', event => { failure ??= event.message; });
  const list = value => { if (value == null) return []; if (!Array.isArray(value)) throw Error('this has to be an array'); return value.flat(Infinity).filter(Boolean); };
  const told = (from, name, s) => typeof from[name] === 'function' ? from[name](s) : from[name]; // what never changes may be given as it is
  const Stage = window.Stage = Object.freeze({
    kit,
    world(given) {
      if (world) throw Error('The world is already painted. Stage.world is called once in a film');
      if (!Array.isArray(given?.layers) || !given.layers.length) throw Error('Stage.world needs layers: [{depth, paint(c,k)}]');
      const layers = given.layers.map((layer, i) => {
        if (typeof layer?.paint !== 'function' || !(layer.depth >= 0 && layer.depth <= 2)) throw Error(`Layer ${i + 1} needs paint(c,k) and a depth from 0 to 2`);
        return {...layer, i, chunks: null, held: null, lamp: null};
      });
      const actors = Object.fromEntries(Object.entries(given.actors ?? {}).map(([id, actor]) => {
        const made = typeof actor === 'function' ? {draw: actor} : actor;
        if (typeof made?.draw !== 'function' && typeof made?.shine !== 'function') throw Error(`Actor "${id}" needs draw(c,p,s)`);
        return [id, made];
      }));
      if (!layers.some(layer => layer.depth === 1)) throw Error('One layer must have depth 1: the ground on which the story happens');
      if (given.finish != null && !Object.hasOwn(FINISHES, given.finish)) throw Error(`Unknown finish "${given.finish}". Choose from ${Object.keys(FINISHES).join(', ')}`);
      world = {...given, finish: FINISHES[given.finish ?? 'smooth'], layers, actors};
    },
    scene(given) {
      if (!given || typeof given !== 'object') throw Error('Stage.scene needs an object');
      if (!data.proof) { scene = given; return; }
      // The check says so when a scene waits for something that never happens. The world serves many scenes and may ask for any event.
      const own = s => typeof s?.event !== 'function' ? s : {...s, event(i, seconds) {
        if (!Object.hasOwn(data.events, i)) throw Error(`There is no event ${i} in this scene. Events: ${Object.keys(data.events).join(', ') || 'none'}`);
        return s.event(i, seconds);
      }};
      scene = Object.fromEntries(Object.entries(given).map(([name, value]) => [name, typeof value === 'function' ? (...args) => value.apply(given, args.map(own)) : value]));
    },
  });

  // Code that forgets a restore, asks for a negative radius or rolls dice must not spoil the picture.
  const proto = CanvasRenderingContext2D.prototype, {save, restore, arc, ellipse, createRadialGradient} = proto, depth = new WeakMap();
  proto.save = function () { depth.set(this, (depth.get(this) ?? 0) + 1); return save.call(this); };
  proto.restore = function () { depth.set(this, Math.max(0, (depth.get(this) ?? 0) - 1)); return restore.call(this); };
  proto.arc = function (x, y, r, ...rest) { return arc.call(this, x, y, Math.max(0, r), ...rest); };
  proto.ellipse = function (x, y, a, b, ...rest) { return ellipse.call(this, x, y, Math.max(0, a), Math.max(0, b), ...rest); };
  proto.createRadialGradient = function (a, b, r, c, d, q) { return createRadialGradient.call(this, a, b, Math.max(0, r), c, d, Math.max(0, q)); };
  // The code of the world runs again for every scene and every new render. Its dice have to fall the same way each time.
  let thrown = 0;
  const dice = Math.random = () => hash(++thrown * 1.37 + 7.3);
  function brain(label, seed, c, work) {
    let n = 0; Math.random = () => hash(seed * 31.7 + ++n * 1.37);
    const level = c && (depth.get(c) ?? 0);
    try {
      if (c) { c.save(); c.globalAlpha = 1; c.globalCompositeOperation = 'source-over'; c.lineCap = c.lineJoin = 'round'; c.fillStyle = c.strokeStyle = '#000000'; c.lineWidth = 2; }
      return work();
    } catch (error) {
      // The check before the full render reports every fault. Afterwards a fault in a few frames costs one thing in them, not the clip.
      if (data.proof || missed.add(current).size > 12) throw Error(`${label}: ${error.message}`);
    } finally {
      Math.random = dice;
      if (c) while ((depth.get(c) ?? 0) > level) c.restore();
    }
  }
  // A list that cannot be made for a frame stays as it was, so that nobody blinks away. Of a list that can, only what is wrong is left out.
  const listOf = (label, seed, give) => lists[label] = brain(label, seed, null, () => list(give())) ?? lists[label] ?? [];
  const eachOf = (label, items, make) => items.flatMap((item, i) => brain(label, 10, null, () => [make(item, i)]) ?? []);

  // ---- camera, time of day and the one thing that changes, all from the approved plan
  const runs = [];
  data.keys.forEach((key, i) => { if (!i || key.cut) runs.push([]); runs.at(-1).push(key); });
  const column = (run, get) => run.map((key, i) => {
    const v = get(key), before = i ? (v - get(run[i - 1])) / (key.t - run[i - 1].t) : null, after = i + 1 < run.length ? (get(run[i + 1]) - v) / (run[i + 1].t - key.t) : null;
    // No overshoot: the camera turns where a key says so, and it keeps moving at both ends of a shot.
    const m = before == null ? (after ?? 0) * .6 : after == null ? before * .6 : before * after <= 0 ? 0 : Math.sign(after) * Math.min(Math.abs(before + after) / 2, 3 * Math.min(Math.abs(before), Math.abs(after)));
    return {v, m};
  });
  const tracks = runs.map(run => ({run, x: column(run, k => k.x), y: column(run, k => k.y), z: column(run, k => Math.log(k.zoom))}));
  function moment(t) {
    const track = tracks.findLast(({run}) => run[0].t <= t + 1e-6) ?? tracks[0], run = track.run;
    const i = clamp(run.findLastIndex(key => key.t <= t + 1e-6), 0, run.length - 1);
    const a = run[i], b = run[i + 1] ?? a, span = b.t - a.t, u = span > 0 ? clamp((t - a.t) / span) : 0;
    const hermite = line => {
      if (!(span > 0)) return line[i].v;
      const p = line[i], q = line[i + 1], u2 = u * u, u3 = u2 * u;
      return (2 * u3 - 3 * u2 + 1) * p.v + (u3 - 2 * u2 + u) * span * p.m + (3 * u2 - 2 * u3) * q.v + (u3 - u2) * span * q.m;
    };
    return {a, b, u: smooth(u), rest: span > 0 ? 0 : t - a.t, run: track, x: hermite(track.x), y: hermite(track.y), z: hermite(track.z)};
  }
  // Only the brain knows where a face is. It may move the picture a little, so that nobody stands behind the words. What it asks for
  // can jump, so it is smoothed within each shot.
  const NUDGE = .15;
  let moved;
  function shift(t) {
    if (!scene?.shift) return [0, 0];
    if (!moved) {
      const shots = Array.from({length: frames}, (_, f) => moment(f / FPS).run);
      moved = shots.map((_, f) => {
        return brain('shift', 4, null, () => {
          const given = told(scene, 'shift', state(f / FPS));
          if (!Array.isArray(given) || given.length !== 2 || !given.every(Number.isFinite)) throw Error('it has to be [x, y] in parts of the picture, for example [0, -0.1]');
          return given.map(v => clamp(v, -NUDGE, NUDGE));
        }) ?? [0, 0];
      });
      for (let pass = 0; pass < 2; pass++) moved = moved.map((_, f) => {
        const near = moved.slice(Math.max(0, f - 8), f + 9).filter((_, i) => shots[Math.max(0, f - 8) + i] === shots[f]);
        return [0, 1].map(i => near.reduce((sum, v) => sum + v[i], 0) / near.length);
      });
    }
    return moved[clamp(Math.round(t * FPS), 0, frames - 1)];
  }
  function camera(t) {
    const m = moment(t), T = data.start + t, [right, down] = shift(t);
    // A shot without a next key keeps creeping closer, and the whole camera breathes a little.
    const z = Math.exp(m.z + Math.max(0, m.rest) * .014) * 1.045, half = [W / 2 / z, H / 2 / z];
    const sway = (noise(T * .31 + 7) - .5) * 15, lift = (noise(T * .27 + 40) - .5) * 13;
    // The subject stands above the middle: the words have their place below it.
    return {z, x: clamp(m.x + (sway - right * W) / z, half[0], WW - half[0]), y: clamp(m.y + (.075 * H + lift - down * H) / z, half[1], WH - half[1]), run: m.run};
  }
  function mood(a, b, u) {
    const p = moods[a], q = moods[b] ?? p;
    if (a === b || u <= 0) return {...p, orbs: p.orb ? [[p.orb, 1]] : []};
    const colour = key => mix(p[key], q[key], u), number = key => lerp(p[key] ?? 0, q[key] ?? 0, u);
    return {sky: p.sky.map((c, i) => mix(c, q.sky[i], u)), ambient: colour('ambient'), light: colour('light'), haze: colour('haze'), dark: number('dark'), fog: number('fog'), stars: number('stars'),
      orbs: [...(p.orb ? [[p.orb, 1 - u]] : []), ...(q.orb ? [[q.orb, u]] : [])]};
  }
  // How full the measure of the story is. Studio knows from the plan and the voice when it moves: see levels() in stage.py.
  function levelAt(t) {
    const i = Math.max(0, data.levels.findLastIndex(([at]) => at <= t + 1e-6)), [begin, a] = data.levels[i], [end, b] = data.levels[i + 1] ?? [begin, a];
    return end > begin ? lerp(a, b, smooth((t - begin) / (end - begin))) : a;
  }
  function state(t, fixed) {
    const m = moment(t), T = data.start + t, now = fixed ? mood(fixed.mood, fixed.mood, 0) : mood(m.a.mood, m.b.mood, m.u);
    const s = {
      ...kit, t, T, p: clamp(t / data.duration), dur: data.duration, level: fixed?.level ?? levelAt(t), set: fixed?.set ?? data.set, mood: now, night: now.dark,
      step: 0, speed: 0, seed: 0,
      // 0 to 1 within `seconds` after event i of this scene.
      event: (i, seconds = .7) => smooth((t - (data.events[i] ?? 1e9)) / Math.max(.03, seconds)),
      wave: (speed = 1, phase = 0) => Math.sin(T * speed + phase),
      // 0 to 1: how much of this time of day or weather there is now.
      when(id) {
        if (!Object.hasOwn(moods, id)) throw Error(`There is no mood "${id}". Moods: ${Object.keys(moods).join(', ')}`);
        return fixed ? +(fixed.mood === id) : (m.a.mood === id ? 1 - m.u : 0) + (m.b.mood === id ? m.u : 0);
      },
    };
    s.body = pose => body(pose ?? {}, s);
    return s;
  }
  // The moment as one actor knows it. `body` works alone too: const {body} = s. Everything is its own, so that a copy knows it all.
  const actorOf = (s, own) => { const me = {...s, ...own}; me.body = pose => body(pose ?? {}, me); return me; };

  // ---- layers: painted once, then only moved
  const view = (cam, d) => ({k: cam.z ** d, x: WW / 2 + (cam.x - WW / 2) * d, y: WH / 2 + (cam.y - WH / 2) * d});
  const seen = v => [v.x - (W / 2 + SHAKE) / v.k, v.y - (H / 2 + SHAKE) / v.k, v.x + (W / 2 + SHAKE) / v.k, v.y + (H / 2 + SHAKE) / v.k];
  function cover(layer) { // stretches of the scene that one picture of this layer can serve
    const out = [];
    let open;
    for (let f = 0; f < frames; f++) {
      const cam = camera(f / FPS), v = view(cam, layer.depth), r = seen(v);
      const box = open && open.run === cam.run ? {r: [Math.min(open.r[0], r[0]), Math.min(open.r[1], r[1]), Math.max(open.r[2], r[2]), Math.max(open.r[3], r[3])], k: Math.max(open.k, v.k)} : null;
      if (box && (box.r[2] - box.r[0]) * (box.r[3] - box.r[1]) * box.k ** 2 <= AREA) Object.assign(open, box, {to: f});
      else out.push(open = {r, k: v.k, to: f, run: cam.run});
    }
    return out;
  }
  // Small pictures that repeat without a seam. They are made when a finish needs them.
  const tiles = {};
  const tile = (name, size, draw) => tiles[name] ??= still(size, size, g => draw(g, size));
  const marks = (name, count, mark, size = 256) => () => tile(name, size, (g, n) => {
    for (let i = 0; i < count; i++) {
      const x = hash(i * 3.1) * n, y = hash(i * 7.7 + 2) * n;
      for (const dx of [-n, 0, n]) for (const dy of [-n, 0, n]) { g.save(); g.translate(x + dx, y + dy); mark(g, i, x / n * TAU, y / n * TAU); g.restore(); }
    }
  });
  const grain = () => tile('grain', 256, (g, n) => {
    const image = g.createImageData(n, n);
    for (let i = 0; i < n * n; i++) { const v = hash(i * .731 + 3), c = v < .5 ? 0 : 255; image.data.set([c, c, c, Math.abs(v - .5) * 150], i * 4); }
    g.putImageData(image, 0, 0);
  });
  // Short, broad touches of a brush. Their direction turns slowly from place to place, so that no pattern shows.
  const strokes = marks('strokes', 520, (g, i, x, y) => {
    g.rotate(1.1 * Math.sin(x + 1) + .9 * Math.cos(y * 2 + x * 3) + (hash(i * 5.3) - .5) * 1.1); g.fillStyle = `rgba(${i % 2 ? '255,250,238' : '18,14,30'},${.02 + hash(i * 9.1) * .035})`;
    g.beginPath(); g.ellipse(0, 0, 8 + hash(i * 2.3) * 17, 2.6 + hash(i * 4.4) * 5.4, 0, 0, TAU); g.fill();
  });
  // Pigment that ran while it was wet: soft clouds without an edge to recognise, lighter and darker.
  const washes = () => tile('washes', 256, (g, n) => {
    const image = g.createImageData(n, n), value = (x, y, cells, seed) => {
      const u = x / n * cells, v = y / n * cells, i = Math.floor(u), j = Math.floor(v), at = (a, b) => hash((a % cells) * 17.3 + (b % cells) * 91.7 + seed), s = smooth(u - i);
      return lerp(lerp(at(i, j), at(i + 1, j), s), lerp(at(i, j + 1), at(i + 1, j + 1), s), smooth(v - j));
    };
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const v = value(x, y, 4, 1) * .5 + value(x, y, 9, 7) * .28 + value(x, y, 21, 3) * .15 + value(x, y, 60, 5) * .07 - .5, c = v < 0 ? [26, 22, 48] : [255, 252, 244];
      image.data.set([...c, Math.min(1, Math.abs(v) * 2.6) * 110], (y * n + x) * 4);
    }
    g.putImageData(image, 0, 0);
  });
  const dabs = marks('dabs', 1500, (g, i) => { // small touches of other colors next to each other
    const [color, alpha] = [['255,244,214', .3], ['24,20,64', .22], ['255,166,92', .2], ['92,150,255', .2], ['255,255,255', .22]][i % 5]; g.fillStyle = `rgba(${color},${alpha * (.5 + hash(i * 9.1) * .5)})`;
    g.beginPath(); g.ellipse(0, 0, 2.6 + hash(i * 4.4) * 1.8, 2 + hash(i * 2.2) * 1.4, hash(i) * 3, 0, TAU); g.fill();
  });
  const fibres = marks('fibres', 620, (g, i) => {
    g.rotate(hash(i * 6.1) * TAU); g.strokeStyle = `rgba(${i % 2 ? '255,255,255' : '0,0,0'},${.1 + hash(i * 3.7) * .14})`; g.lineWidth = .8 + hash(i) * .7;
    g.beginPath(); g.arc(0, 9, 9 + hash(i * 1.9) * 8, -2.2, -.9); g.stroke();
  });
  const wax = marks('wax', 900, (g, i, x) => {
    g.rotate(-.9 + .25 * Math.sin(x) + (hash(i * 5.3) - .5) * .3); g.strokeStyle = `rgba(${i % 3 ? '255,250,240' : '20,14,30'},${.07 + hash(i * 9.1) * .16})`; g.lineWidth = .7 + hash(i * 4.4) * 1.5; g.setLineDash([2 + hash(i) * 5, 1 + hash(i * 2) * 4]);
    const l = 8 + hash(i * 2.3) * 24; g.beginPath(); g.moveTo(-l, 0); g.lineTo(l, 0); g.stroke();
  });
  const screen = () => tile('screen', 64, (g, n) => { // printed dots at 45 degrees
    g.fillStyle = 'rgba(24,14,44,.3)';
    for (let y = -1; y < 17; y++) for (let x = -1; x < 9; x++) { g.beginPath(); g.arc((x + (y & 1) / 2) * 8 + 2, y * 4 + 2, 1.55, 0, TAU); g.fill(); }
  });
  // texture: [picture, size of one of its pixels in world units, strength]; then what the material does to edges and colors.
  const FINISHES = {
    smooth: {texture: []},
    paper: {texture: [[grain, .55, .34], [washes, 2.3, .35]], shadow: [11, 13, .38], rim: .34, glass: [grain, .1]},
    paint: {texture: [[strokes, .6, .9], [strokes, 2.1, .6]], glass: [grain, .05]},
    ink: {texture: [[washes, 1.3, .8], [washes, 3.7, .7], [grain, .5, .26]], filter: 'saturate(.62) contrast(1.06) drop-shadow(0px 0px 1.5px rgba(22,18,44,.55))', glass: [grain, .09]},
    crayon: {texture: [[wax, .5, .9], [wax, 1.5, .5], [grain, .7, .3]], glass: [grain, .08]},
    print: {texture: [[screen, .8, 1], [grain, .7, .35]], filter: 'contrast(1.08) saturate(.9)', glass: [grain, .1]},
    felt: {texture: [[fibres, .6, 1], [fibres, 1.7, .55]], shadow: [7, 9, .32]},
    points: {texture: [[dabs, .9, 1], [dabs, 2.4, .7]], glass: [grain, .04]},
    pixel: {texture: [], block: 5},
  };
  function texture(g, k, x, y, w, h, give = 1) { // (x,y) is the world point at the corner of g
    for (const [make, unit, strength] of world.finish.texture) {
      // Fixed to the world. Where it would be too fine or too coarse to be seen as a material it fades.
      const size = unit * k, alpha = strength * give * smooth((size - .25) / .5) * (1 - smooth((size - 4) / 5));
      if (alpha < .02) continue;
      const p = g.createPattern(make(), 'repeat'); p.setTransform(new DOMMatrix([size, 0, 0, size, -x * k, -y * k]));
      g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-atop'; g.globalAlpha = Math.min(1, alpha); g.fillStyle = p; g.fillRect(0, 0, w, h); g.restore();
    }
  }
  const sheet = canvas(1, 1), sheetCtx = sheet.getContext('2d', {willReadFrequently: true});
  function paint(layer, box) {
    const {r, k} = box, {finish} = world, front = layer.depth > 1;
    // Far things lose their sharpness when the camera is close to the story. What stands in front of the lens is never sharp.
    const near = Math.log(Math.max(1, k ** (1 / Math.max(.2, layer.depth))));
    const soft = front ? clamp(2.4 * k * layer.depth, 4, 14) : Math.min(7, (1 - layer.depth) * near * 2.4), edge = soft > .6 ? Math.ceil(soft * 3) : 2;
    const w = Math.ceil((r[2] - r[0]) * k) + 2 * edge, h = Math.ceil((r[3] - r[1]) * k) + 2 * edge, x = r[0] - edge / k, y = r[1] - edge / k;
    const draw = (paint, seed) => {
      sheet.width = w; sheet.height = h; sheetCtx.setTransform(k, 0, 0, k, -x * k, -y * k);
      brain(`Layer ${layer.i + 1} (depth ${layer.depth})`, seed, sheetCtx, () => paint.call(layer, sheetCtx, kit)); sheetCtx.setTransform(1, 0, 0, 1, 0, 0);
    };
    draw(layer.paint, layer.i + 1);
    if (!front) texture(sheetCtx, k, x, y, w, h);
    const filters = front ? ['brightness(.5)'] : finish.filter ? [finish.filter] : [], q = Math.min(k, 2.2);
    if (soft > .6) filters.push(`blur(${soft.toFixed(1)}px)`);
    if (!front && finish.rim) filters.push(`drop-shadow(0px ${-1.4 * q}px 0px rgba(255,252,242,${finish.rim}))`);
    if (!front && finish.shadow) filters.push(`drop-shadow(0px ${finish.shadow[0] * q}px ${finish.shadow[1] * q}px rgba(12,8,24,${finish.shadow[2]}))`);
    let pixels;
    layer.held?.picture.close(); layer.lamp?.picture.close(); layer.lamp = null;
    const picture = still(w, h, g => { g.filter = filters.join(' ') || 'none'; g.drawImage(sheet, 0, 0); pixels = g.getImageData(0, 0, w, h).data; });
    // Where the picture starts, and from which row down nothing behind it can be seen.
    const rows = pixels => at => {
      let least = 255, most = 0;
      for (let i = (at * w + edge) * 4 + 3, end = ((at + 1) * w - edge) * 4; i < end; i += 12) { const a = pixels[i]; if (a < least) least = a; if (a > most) most = a; }
      return [least, most];
    };
    const row = rows(pixels);
    let top = 0, solid = h - edge;
    while (top < h && !row(top)[1]) top += 2;
    while (solid > top && row(solid - 1)[0] > 253) solid -= 2;
    // Open at the bottom: it hides nothing. Otherwise it starts to hide where both rows that share a pixel of the frame are opaque.
    solid = solid === h - edge ? h * 9 : solid + 2;
    layer.held = {picture, box, x, y, k, w, h, top: Math.max(0, top - 2), end: h, solid};
    if (typeof layer.lit === 'function' && !front) { // windows, lanterns, neon: what glows by itself when it gets dark
      draw(layer.lit, layer.i + 101);
      const picture = still(w, h, g => {
        g.filter = `blur(${(9 * q).toFixed(1)}px)`; g.globalAlpha = .75; g.drawImage(sheet, 0, 0); g.filter = soft > .6 ? `blur(${soft.toFixed(1)}px)` : 'none'; g.globalAlpha = 1; g.drawImage(sheet, 0, 0);
        pixels = g.getImageData(0, 0, w, h).data;
      }), lit = rows(pixels);
      let from = 0, to = h; while (from < h && !lit(from)[1]) from += 2; while (to > from && !lit(to - 1)[1]) to -= 2;
      const shines = column => { for (let i = (from * w + column) * 4 + 3, end = to * w * 4; i < end; i += w * 8) if (pixels[i]) return true; return false; };
      let left = 0, right = w; while (left < w && !shines(left)) left += 2; while (right > left && !shines(right - 1)) right -= 2;
      layer.lamp = {picture, box, x, y, k, w, h, top: Math.max(0, from - 2), end: Math.min(h, to + 2), left: Math.max(0, left - 2), right: Math.min(w, right + 2)};
    }
  }

  // ---- who is where
  const extents = {}, pool = [], cuts = [];
  const sized = (c, w, h) => { if (c.width < w || c.height < h) { c.width = Math.max(c.width, Math.ceil(w / 64) * 64); c.height = Math.max(c.height, Math.ceil(h / 64) * 64); } return c; };
  const place = (item, name) => {
    const from = item.at ? spot(item.at) : item, x = from.x + (item.dx ?? 0), y = from.y + (item.dy ?? 0), size = item.size ?? 1, lift = item.lift ?? 0;
    if (![x, y, size, lift].every(Number.isFinite)) throw Error(`"${name}" needs a spot (at) or numbers for x and y. dx, dy, lift and size are numbers too`);
    return {...item, x, y, size, lift};
  };
  function listed(s, survey) {
    const standing = item => {
      if (!Object.hasOwn(world.actors, item.who)) throw Error(`Unknown actor "${item.who}". Actors: ${Object.keys(world.actors).join(', ')}`);
      return place(item, item.who);
    };
    const always = eachOf('always', listOf('always', 5, () => told(world, 'always', s)), standing), own = survey ? [] : eachOf('cast', listOf('cast', 6, () => told(scene, 'cast', s)), standing);
    // A scene changes something that is always there by naming it again at the same place.
    return [...always.filter(item => !own.some(other => other.who === item.who && Math.hypot(other.x - item.x, other.y - item.y) < 2)), ...own];
  }
  // Who of these items is who of those a moment before: -1 is somebody new. Of several that are drawn by the same actor the order of the
  // list decides, and when one of them came or left in between, the places do.
  function again(before, items) {
    const same = items.map(() => -1);
    for (const who of new Set(items.map(item => item.who))) {
      const [a, b] = [before, items].map(list => list.flatMap((item, i) => item.who === who ? [i] : [])), fewer = a.length < b.length, [few, many] = fewer ? [a, b] : [b, a];
      const pair = (i, j) => fewer ? [few[i], many[j]] : [many[j], few[i]], far = (i, j) => { const [p, q] = pair(i, j); return Math.hypot(before[p].x - items[q].x, before[p].y - items[q].y); };
      const sum = [Array(many.length + 1).fill(0)]; // the shortest ways of the first i of the few to i of the first j of the many
      few.forEach((_, i) => { sum[i + 1] = [Infinity]; many.forEach((_, j) => sum[i + 1].push(Math.min(sum[i + 1][j], sum[i][j] + far(i, j)))); });
      for (let i = few.length, j = many.length; i; j--) if (sum[i][j] < sum[i][j - 1]) { const [p, q] = pair(--i, j - 1); same[q] = p; }
    }
    return same;
  }
  // Everybody on stage in every frame, each with a number that stays the same from coming to leaving.
  let rows;
  function whole() {
    if (rows) return rows;
    let count = 0; rows = Array.from({length: frames}, (_, f) => ({run: moment(f / FPS).run, items: listed(state(f / FPS))}));
    rows.forEach((row, f) => { const last = rows[f - 1], same = again(last?.items ?? [], row.items); row.ids = same.map(i => last?.ids[i] ?? count++); });
    return rows;
  }
  const rowOf = t => whole()[clamp(Math.round(t * FPS), 0, frames - 1)];
  // Everybody looks where they go, and still does when they stop; a flat thing, such as smoke or a picture on a wall, never turns by
  // itself. Swaying, or a step of less than STEP, is no way to go, and who stands elsewhere from one frame to the next did not walk
  // there. Turning round makes somebody narrow and wide again within TURN frames before and after, like a paper figure. 1 looks to
  // the right, -1 to the left.
  const STEP = 30, JUMP = 140, TURN = 3;
  let sides;
  function looks(id, t) {
    if (!sides) {
      sides = new Map([...new Set(whole().flatMap(({ids}) => ids))].map(id => {
        const path = rows.map(({items, ids}) => items[ids.indexOf(id)]), side = path.map(() => 1), tall = path.map((_, f) => Math.max(...path.slice(Math.max(0, f - FPS), f + FPS + 1).map(item => item?.size ?? 0))); // not the size of the moment: somebody may grow out of nothing
        let way = 0, low = 0, high = 0; // where it has been farthest to the left and to the right on this way
        path.forEach((item, f) => {
          if (!item) return;
          if (!path[f - 1] || Math.abs(item.x - path[f - 1].x) > JUMP * item.size) { way = 0; low = high = f; }
          if (item.x <= path[low].x) low = f;
          if (item.x >= path[high].x) high = f;
          const left = way >= 0 && path[high].x - item.x > STEP * tall[f], right = way <= 0 && item.x - path[low].x > STEP * tall[f];
          if (left || right) {
            const start = left ? high : low; let since = f; way = left ? -1 : 1;
            while (Math.abs(path[since].x - path[start].x) > STEP / 5 * Math.max(0, tall[f])) since--;
            while (since > start && (path[since].x - path[since - 1].x) * way > 0) since--; // the way may begin slowly
            side.fill(way, since, f); low = high = f;
          }
          side[f] = way || 1;
        });
        path.forEach((item, f) => { if (item?.flip != null || world.actors[item?.who]?.flat) side[f] = item.flip ? -1 : 1; });
        return [id, side.map((_, f) => {
          const near = side.slice(Math.max(0, f - TURN), f + TURN + 1).filter((_, i) => { const g = Math.max(0, f - TURN) + i; return path[g] && rows[g].run === rows[f].run; });
          return near.reduce((sum, v) => sum + v, 0) / near.length;
        })];
      }));
    }
    return sides.get(id)?.[clamp(Math.round(t * FPS), 0, frames - 1)];
  }
  function cast(s, survey) {
    const back = survey || s.t + .05 > data.duration || moment(s.t + .05).run !== moment(s.t).run, h = back ? -.05 : .05; // the next moment of the same shot
    const now = listed(s, survey), next = survey ? now : listed(state(s.t + h)), soon = again(now, next), row = survey ? null : rowOf(s.t), same = row ? again(row.items, now) : [];
    return now.map((item, i) => {
      const id = row?.ids[same[i]], twin = next[soon.indexOf(i)] ?? item, far = (twin.x - item.x) / item.size, up = (twin.y - twin.lift - item.y + item.lift) / item.size, way = Math.hypot(far, up);
      const side = survey ? NaN : looks(id, s.t), turn = Number.isFinite(side) ? side : item.flip ? -1 : 1, left = turn < 0;
      return {...item, id, turn: Math.max(.12, Math.abs(turn)) * (left ? -1 : 1), own: actorOf(s, {speed: way > 2 * JUMP ? 0 : way / .05 * (left ? -1 : 1) * (Math.sign(far / h) || 1), step: item.x / item.size * (left ? -1 : 1), seed: i * 2.7})};
    }).filter(item => item.size > 0).sort((a, b) => a.y - b.y); // a swing may take the size below 0 for a moment
  }
  function lightsAt(s, survey) {
    const lamps = listOf('lights', 7, () => told(world, 'lights', s)), lit = first => (given, i) => {
      const light = place({...given, size: 1}, 'light'), color = given.color ?? s.mood.light, n = first + i, flicker = given.flicker ? 1 + given.flicker * (.5 * (noise(s.T * 8 + n * 9) - .5) + .12 * Math.sin(s.T * 23 + n)) : 1;
      rgb(color); // the fault of this lamp, not of the picture
      return {x: light.x, y: light.y, r: Math.max(0, +given.r || 0) * flicker, power: clamp(given.power ?? 1), color, mirror: given.mirror};
    };
    return [...eachOf('lights', lamps, lit(0)), ...(survey ? [] : eachOf('scene lights', listOf('scene lights', 8, () => told(scene, 'lights', s)), lit(lamps.length)))].filter(light => light.r > 1 && light.power > .01);
  }
  // How far each actor really reaches, in its own units. Looked at once per scene, so that nobody has to declare a size.
  const PROBE = 200, REACH = 1000;
  let probe;
  function feel(who, pose, own, e = [1e9, 1e9, -1e9, -1e9]) { // e grows by what this drawing covers
    const g = probe ??= canvas(PROBE, PROBE).getContext('2d', {willReadFrequently: true}), u = PROBE / 2 / REACH;
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, PROBE, PROBE); g.setTransform(u, 0, 0, u, PROBE / 2, PROBE * .7);
    brain(`Actor "${who}"`, 11, g, () => world.actors[who].draw(g, pose, own));
    const px = g.getImageData(0, 0, PROBE, PROBE).data;
    for (let y = 0; y < PROBE; y++) for (let x = 0; x < PROBE; x++) if (px[(y * PROBE + x) * 4 + 3]) { e[0] = Math.min(e[0], x); e[1] = Math.min(e[1], y); e[2] = Math.max(e[2], x + 1); e[3] = Math.max(e[3], y + 1); }
    return e;
  }
  function measure(survey) {
    const n = survey ? 1 : Math.ceil(data.duration * 4) + 1, met = new Set();
    const look = item => {
      const actor = world.actors[item.who], pose = item.pose ?? {};
      if (actor.draw) extents[item.who] = feel(item.who, pose, item.own, extents[item.who]);
      if (actor.shine && data.proof && !survey) brain(`Actor "${item.who}" shine`, 14, probe ??= canvas(PROBE, PROBE).getContext('2d', {willReadFrequently: true}), () => actor.shine(probe, pose, item.own));
    };
    // Whoever comes and leaves between two of these looks is looked at in each of its few frames.
    if (!survey) {
      for (let i = 0; i < n; i++) for (const {id} of cast(state(data.duration * i / (n - 1)))) met.add(id);
      whole().forEach(({ids}, f) => { if (ids.some(id => !met.has(id))) for (const item of cast(state(f / FPS))) if (!met.has(item.id)) look(item); });
    }
    for (let i = n; i--;) { // backwards: the lists of the first moment are the last ones, and a fault in the first frame falls back on them
      const s = state(survey ? 0 : data.duration * i / (n - 1), survey);
      cast(s, survey).forEach(look);
      if (data.proof && !survey) rehearse(s);
    }
  }
  // The pictures of a check are about a second apart. What the scene only does in between is tried as well, or a slip in it would
  // come out in the full render and stop it.
  function rehearse(s) {
    lightsAt(s);
    for (const [name, seed] of [['under', 12], ['draw', 13], ['shine', 15]]) if (scene[name]) brain(name, seed, main, () => scene[name](main, s));
    brain('air', 16, main, () => air(s, camera(s.t)));
  }
  const reach = e => {
    if (!e || e[2] <= e[0]) return null;
    const u = 2 * REACH / PROBE, size = [(e[0] - 1 - PROBE / 2) * u, (e[1] - 1 - PROBE * .7) * u, (e[2] + 1 - PROBE / 2) * u, (e[3] + 1 - PROBE * .7) * u];
    return Object.assign(size, {on: [e[0] <= 0, e[1] <= 0, e[2] >= PROBE, e[3] >= PROBE]}); // on: a rope or a train goes on where the look ends
  };

  // ---- one frame
  let page, main; // the canvas of the page, once there is a page
  const shade = canvas(W / 4, H / 4), shadeCtx = shade.getContext('2d'), rays = canvas(W / 4, H / 4), raysCtx = rays.getContext('2d'), far = canvas(W, H), farCtx = far.getContext('2d'), spare = canvas(W, H), spareCtx = spare.getContext('2d');
  let glass;
  function lens() { // edges of the lens, and the surface on which the picture is made
    if (glass) return glass;
    return glass = still(W, H, g => {
      const k = g.createRadialGradient(W / 2, H * .47, H * .3, W / 2, H * .47, H * .69), [make, strength] = world.finish.glass ?? [grain, .035];
      k.addColorStop(0, 'rgba(3,4,12,0)'); k.addColorStop(1, 'rgba(3,4,12,.6)'); g.fillStyle = k; g.fillRect(0, 0, W, H);
      g.globalAlpha = strength; g.fillStyle = g.createPattern(make(), 'repeat'); g.fillRect(0, 0, W, H);
    });
  }
  // The answer says where the person is in the picture and puts it on another canvas: a window behind it has to know what hides it.
  function person(item, slot, s, cam, lights) {
    const actor = world.actors[item.who], e = reach(extents[item.who]); if (!actor.draw || !e) return;
    const q = cam.z * item.size, X = W / 2 + (item.x - cam.x) * cam.z, low = H / 2 + (item.y - cam.y) * cam.z, Y = low - item.lift * cam.z, f = item.turn, alpha = clamp(item.alpha ?? 1);
    const [l, r] = f > 0 ? [e[0], e[2]] : [-e[2], -e[0]], span = Math.max(r - l, e[3] - e[1]) * .08, on = f > 0 ? e.on : [e.on[2], e.on[1], e.on[0], e.on[3]];
    const limits = more => [X + (l - more) * q, Y + (e[1] - more) * q, X + (r + more) * q, Y + (e[3] + more) * q].map((v, i) => on[i] ? (i < 2 ? -1e6 : 1e6) : v);
    if (actor.flat && alpha === 1 && !(item.mirror > 0)) { // no light side and no shadow: straight into the picture
      const put = c => { c.setTransform(f * q, 0, 0, q, X, Y); brain(`Actor "${item.who}"`, 11, c, () => actor.draw(c, item.pose ?? {}, item.own)); c.setTransform(1, 0, 0, 1, 0, 0); };
      put(main); return {put, box: limits(3 * span)};
    }
    const edges = limits(span), x0 = Math.max(0, Math.floor(edges[0])), y0 = Math.max(0, Math.floor(edges[1])), x1 = Math.min(W, Math.ceil(edges[2])), y1 = Math.min(H, Math.ceil(edges[3]));
    const w = x1 - x0, h = y1 - y0; if (w < 2 || h < 2) return;
    // The strongest light decides which side is warm and where the shadow falls. By day that is the sun.
    let best = null; const mid = {x: item.x, y: item.y - item.lift + (e[1] + e[3]) / 2 * item.size};
    for (const light of lights) { const d = Math.hypot(light.x - mid.x, light.y - mid.y), v = light.power * clamp(1.15 - d / (light.r * 1.2)); if (d > 6 && v > (best?.v ?? .04)) best = {v, x: (light.x - mid.x) / d, y: (light.y - mid.y) / d, color: light.color}; }
    const sun = s.mood.orbs[0]?.[0], day = 1 - s.mood.dark;
    if (!best || best.v < day * .4) best = {v: .3 + .35 * day, x: sun ? clamp((sun.x - .5) * 2.4, -1, 1) : -.7, y: -.7, color: s.mood.light};
    if (item.shadow !== false && !actor.flat) {
      const a = (r - l) * q * .62, b = a * .24;
      main.save(); main.globalCompositeOperation = 'source-atop'; main.globalAlpha = .42 * clamp(1 - item.lift / ((e[3] - e[1]) * item.size * 4)); main.drawImage(dot('#0a0614'), X + (l + r) / 2 * q - a - best.x * a * .35, low - b * .9, 2 * a, 2 * b); main.restore();
    }
    const c = sized(pool[slot] ??= canvas(1, 1), w, h);
    const g = c.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, w, h); g.setTransform(f * q, 0, 0, q, X - x0, Y - y0);
    brain(`Actor "${item.who}"`, 11, g, () => actor.draw(g, item.pose ?? {}, item.own));
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (!actor.flat) {
      if (world.finish.texture.length) texture(g, q, -(X - x0) / q, -(Y - y0) / q, w, h, .8);
      const R = Math.max(r - l, e[3] - e[1]) * q * .5, cx = X + (l + r) / 2 * q - x0, cy = Y + (e[1] + e[3]) / 2 * q - y0, k = g.createLinearGradient(cx + best.x * R, cy + best.y * R, cx - best.x * R, cy - best.y * R);
      k.addColorStop(0, rgba(mix(best.color, '#ffffff', .25), .16 * best.v)); k.addColorStop(.5, rgba(best.color, 0)); k.addColorStop(.5, rgba(s.mood.ambient, 0)); k.addColorStop(1, rgba(mix(s.mood.ambient, '#140a20', .4), .52 * clamp(best.v + .15)));
      g.globalCompositeOperation = 'source-atop'; g.fillStyle = k; g.fillRect(0, 0, w, h); g.globalCompositeOperation = 'source-over';
    }
    const put = to => {
      if (item.mirror > 0) { // standing at the edge of water or on it
        const strip = Math.max(4, Math.round(5 * cam.z)), foot = Math.min(h, Math.ceil(low - y0));
        for (let y = foot; y > 0; y -= strip) {
          const n = Math.min(strip, y), away = (foot - y) / strip, fade = clamp(item.mirror) * (1 - .6 * away * strip / Math.max(1, foot)); if (fade <= 0) break;
          to.save(); to.globalAlpha = alpha * fade; to.transform(1, 0, 0, -1, Math.sin(s.T * 2.6 + away * .8) * (1 + away * .16) * cam.z, 2 * low); to.drawImage(c, 0, y - n, w, n, x0, y0 + y - n, w, n); to.restore();
        }
      }
      to.globalAlpha = alpha; to.drawImage(c, 0, 0, w, h, x0, y0, w, h); to.globalAlpha = 1;
    };
    put(main); return {put, box: [x0, y0, x1, item.mirror > 0 ? H : y1], own: item.mirror > 0 ? null : g};
  }

  const AIR = {
    rain: {n: 150, move: (i, T) => [hash(i) + T * .05, hash(i * 1.7) + T * (1.5 + hash(i * 3) * .7)], draw: (c, x, y, d) => { c.strokeStyle = 'rgba(214,230,255,.34)'; c.lineWidth = 1.6 * d; c.beginPath(); c.moveTo(x, y); c.lineTo(x - 4 * d, y - 62 * d); c.stroke(); }},
    snow: {n: 130, move: (i, T) => [hash(i) + Math.sin(T * .6 + i) * .02, hash(i * 1.7) + T * (.05 + hash(i * 3) * .06)], draw: (c, x, y, d, a) => { c.fillStyle = `rgba(255,255,255,${.5 + .4 * a})`; c.beginPath(); c.arc(x, y, (2 + 4 * a) * d, 0, TAU); c.fill(); }},
    dust: {n: 70, glow: true, move: (i, T) => [hash(i) + Math.sin(T * .2 + i * 2) * .03, hash(i * 1.7) - T * .008], draw: (c, x, y, d, a, color, T, i, dark) => { const r = (5 + 9 * a) * d; c.globalAlpha = (.18 + .3 * noise(T * .7 + i * 5)) * lerp(.45, 1, dark); c.drawImage(dot(color), x - r, y - r, 2 * r, 2 * r); }},
    fireflies: {n: 34, glow: true, color: '#e6ff9a', move: (i, T) => [hash(i) + noise(T * .16 + i * 7) * .16, .35 + hash(i * 1.7) * .6 + noise(T * .2 + i * 3) * .1], draw: (c, x, y, d, a, color, T, i) => { const r = (16 + 18 * a) * d; c.globalAlpha = clamp(noise(T * .9 + i * 11) * 1.7 - .55); c.drawImage(dot(color), x - r, y - r, 2 * r, 2 * r); }},
    petals: {n: 30, color: '#ffc2d1', move: (i, T) => [hash(i) + T * .03 + Math.sin(T * .9 + i) * .03, hash(i * 1.7) + T * (.05 + hash(i * 3) * .04)], draw: (c, x, y, d, a, color, T, i) => { c.save(); c.translate(x, y); c.rotate(T * (1 + a) + i); c.scale(1, .35 + .65 * Math.abs(Math.sin(T * 1.6 + i))); c.fillStyle = color; c.globalAlpha = .85; c.beginPath(); c.ellipse(0, 0, 13 * d, 7 * d, 0, 0, TAU); c.fill(); c.restore(); }},
    leaves: {n: 20, color: '#d98a3c', move: (i, T) => [hash(i) + T * .05 + Math.sin(T * .7 + i) * .05, hash(i * 1.7) + T * (.07 + hash(i * 3) * .05)], draw: (c, x, y, d, a, color, T, i) => { c.save(); c.translate(x, y); c.rotate(Math.sin(T * 1.3 + i) * 1.2 + i); c.fillStyle = color; c.globalAlpha = .9; c.beginPath(); c.moveTo(-17 * d, 0); c.quadraticCurveTo(0, -12 * d, 17 * d, 0); c.quadraticCurveTo(0, 12 * d, -17 * d, 0); c.fill(); c.restore(); }},
    mist: {n: 6, wide: true, move: (i, T) => [hash(i * 2.3) + T * (.012 + hash(i) * .012), .52 + hash(i * 1.7) * .34], draw: (c, x, y, d, a, color) => { c.globalAlpha = .2; c.drawImage(dot(color), x - 560, y - 120, 1120, 240); }},
  };
  // What rises from one place in the world: [x, y, radius, alpha] at the age u of a particle.
  const RISING = {
    embers: {n: 46, life: 2.2, glow: true, color: '#ffb057', at: (u, i, T) => [(hash(i * 5) - .5) * 60 + Math.sin(u * 7 + i) * 34 * u, -u * (150 + 330 * hash(i * 9)), 7 * (1 - u * .7), (1 - u) * (.6 + .4 * Math.sin(T * 14 + i * 5))]},
    sparkle: {n: 26, life: 1.5, glow: true, color: '#fff0bd', at: (u, i) => [(hash(i * 5) - .5) * 260, (hash(i * 7) - .6) * 260 - u * 30, 11 * Math.sin(u * Math.PI), Math.sin(u * Math.PI)]},
    smoke: {n: 11, life: 4.5, color: '#9aa0ae', at: (u, i) => [Math.sin(u * 3 + i) * 46 * u + 60 * u * u, -u * 420, 30 + 120 * u, .22 * Math.sin(Math.min(1, u * 1.15) * Math.PI)]},
    bubbles: {n: 18, life: 3.6, ring: true, color: '#d9f4ff', at: (u, i) => [(hash(i * 5) - .5) * 190 + Math.sin(u * 9 + i) * 12, -u * (260 + 300 * hash(i * 9)), 4 + 11 * hash(i * 2), .75 * Math.sin(Math.min(1, u * 1.1) * Math.PI)]},
  };
  function air(s, cam) {
    for (const item of list(told(scene, 'air', s))) {
      const amount = clamp(item.amount ?? .6), free = AIR[item.kind], up = RISING[item.kind];
      if (!free && !up) throw Error(`Unknown air "${item.kind}". Choose from ${[...Object.keys(AIR), ...Object.keys(RISING)].join(', ')}`);
      main.save(); if ((free ?? up).glow) main.globalCompositeOperation = 'lighter';
      if (free) {
        const color = item.color ?? free.color ?? (free.wide ? s.mood.haze : s.mood.light);
        for (let i = 0; i < free.n * amount; i++) {
          // Two distances, both tied to the camera: the air belongs to the world, not to the glass.
          const near = hash(i * 4.9), d = .7 + near * 1.1, [u, v] = free.move(i, s.T), span = free.wide ? 1.9 : 1.12;
          const x = ((((u - cam.x * d / W * .5) % 1) + 1) % 1 * span - (span - 1) / 2) * W, y = free.wide ? v * H : ((((v - cam.y * d / H * .5) % 1) + 1) % 1 * 1.1 - .05) * H;
          free.draw(main, x, y, d * lerp(1, cam.z, .25), near, color, s.T, i, s.night);
        }
      } else {
        const from = place(item, item.kind), X = W / 2 + (from.x - cam.x) * cam.z, Y = H / 2 + (from.y - cam.y) * cam.z, q = cam.z * from.size, color = item.color ?? up.color;
        for (let i = 0; i < up.n * amount; i++) {
          const u = (s.T / (up.life * (.75 + hash(i) * .5)) + hash(i * 3.3)) % 1, [x, y, r, a] = up.at(u, i, s.T); if (!(a > .01) || !(r > .2)) continue;
          main.globalAlpha = clamp(a);
          if (up.ring) { main.strokeStyle = color; main.lineWidth = 1.6 * q; main.beginPath(); main.arc(X + x * q, Y + y * q, r * q, 0, TAU); main.stroke(); } else main.drawImage(dot(color), X + (x - r) * q, Y + (y - r) * q, 2 * r * q, 2 * r * q);
        }
      }
      main.restore();
    }
  }
  function sky(s, cam, rows) {
    const m = s.mood; if (rows < 2) return;
    main.save(); main.beginPath(); main.rect(0, 0, W, rows); main.clip(); main.globalCompositeOperation = 'destination-over';
    for (const [orb, a] of m.orbs) { // it sinks as it goes and rises as it comes
      const x = orb.x * W - (cam.x - WW / 2) * .06, y = orb.y * H + (1 - a) * 260 - (cam.y - WH / 2) * .06, r = orb.r * W;
      main.globalAlpha = a; main.fillStyle = orb.color; main.beginPath(); main.arc(x, y, r, 0, TAU); main.fill(); main.globalAlpha = a * .75; main.drawImage(dot(orb.color), x - r * 5, y - r * 5, r * 10, r * 10);
    }
    if (m.stars > .02) for (let i = 0; i < 150; i++) {
      const x = hash(i * 1.3) * (W + 120) - 60 - (cam.x - WW / 2) * .05, y = hash(i * 2.7) ** 1.3 * H * .8 - (cam.y - WH / 2) * .05; if (y > rows) continue;
      const r = 1.2 + hash(i * 7.1) ** 3 * 2.6; main.globalAlpha = m.stars * (.35 + .65 * noise(s.T * 1.4 + i * 13)); main.fillStyle = '#f4f2ff'; main.fillRect(x - r / 2, y - r / 2, r, r);
    }
    for (const [make, unit, strength] of world.finish.texture) {
      const p = main.createPattern(make(), 'repeat'); p.setTransform(new DOMMatrix([unit * 1.3, 0, 0, unit * 1.3, -cam.x * .05, -cam.y * .05])); main.globalAlpha = Math.min(1, strength * .5); main.fillStyle = p; main.fillRect(0, 0, W, rows);
    }
    main.globalAlpha = 1; const low = H / 2 + (horizon - (WH / 2 + (cam.y - WH / 2) * .1)) * cam.z ** .1, g = main.createLinearGradient(0, Math.min(0, low - H), 0, low);
    m.sky.forEach((color, i) => g.addColorStop(i / (m.sky.length - 1), color)); main.fillStyle = g; main.fillRect(0, 0, W, rows); main.restore();
  }

  let measured = false;
  function draw(t, survey) {
    const s = state(t, survey), frame = clamp(Math.round(t * FPS), 0, frames - 1), cam = survey ? survey.cam : camera(t), {dark, fog, ambient, haze} = s.mood;
    const layers = world.layers.filter(layer => !layer.set || layer.set === s.set);
    if (!measured || survey) { measure(survey); measured = !survey; }
    const jolt = survey || !scene.shake ? 0 : clamp(+brain('shake', 9, null, () => told(scene, 'shake', s)) || 0) * SHAKE;
    if (jolt) { cam.x += (noise(s.T * 19) - .5) * 2 * jolt / cam.z; cam.y += (noise(s.T * 23 + 50) - .5) * 2 * jolt / cam.z; }
    for (const layer of layers) {
      const v = view(cam, layer.depth);
      let box;
      if (survey) box = {r: seen(v), k: v.k}; else { layer.chunks ??= cover(layer); box = layer.chunks.find(chunk => frame <= chunk.to); }
      if (layer.held?.box !== box) { const from = performance.now(); paint(layer, box); if (!survey) spent.layers.push(performance.now() - from); }
      const q = layer.q = v.k / layer.held.k; layer.k = v.k; layer.left = W / 2 + (layer.held.x - v.x) * v.k; layer.up = H / 2 + (layer.held.y - v.y) * v.k; layer.opaque = layer.up + layer.held.solid * q;
    }
    const back = layers.filter(layer => layer.depth <= 1 && !layer.over).sort((a, b) => a.depth - b.depth), behind = back.filter(layer => layer.depth < FAR), near = back.filter(layer => layer.depth >= FAR);
    const over = layers.filter(layer => layer.depth <= 1 && layer.over), front = layers.filter(layer => layer.depth > 1).sort((a, b) => a.depth - b.depth);
    const stamp = (c, layer, held, rows, from = 0) => { // only the rows that can be seen
      const a = Math.max(held.top, Math.floor((from - layer.up) / layer.q)), b = Math.min(held.end, Math.ceil((rows - layer.up) / layer.q) + 1);
      if (b > a) c.drawImage(held.picture, 0, a, held.w, b - a, layer.left, layer.up + a * layer.q, held.w * layer.q, (b - a) * layer.q);
    };
    const pile = (c, group, limit) => group.forEach((layer, i) => {
      const rows = Math.min(limit, ...group.slice(i + 1).map(next => next.opaque)), veil = fog * (1 - layer.depth) * .62, top = Math.max(0, layer.up + layer.held.top * layer.q); stamp(c, layer, layer.held, rows);
      if (veil > .01 && rows > top) { c.globalCompositeOperation = 'source-atop'; c.fillStyle = rgba(haze, veil); c.fillRect(0, top, W, rows - top); c.globalCompositeOperation = 'source-over'; }
    });
    // What glows in a layer gets its light after the darkness. Everything in front of it hides it: the nearer layers and then `before`, a
    // list of {put, box}. Only the part of the picture with light in it is worked on, on canvases that nobody needs at this moment.
    const lamps = (c, group, limit, before = [], [light, mask] = [spareCtx]) => {
      const shown = dark > .05 ? group.slice(Math.max(0, group.findIndex(layer => layer.lamp))) : [], area = [W, limit, 0, 0];
      shown.forEach((layer, i) => {
        const {lamp, q, left, up} = layer, low = Math.min(limit, ...shown.slice(i + 1).map(next => next.opaque)); if (!lamp || up + lamp.top * q >= low) return;
        area.splice(0, 4, Math.min(area[0], left + lamp.left * q), Math.min(area[1], up + lamp.top * q), Math.max(area[2], left + lamp.right * q), Math.max(area[3], Math.min(low, up + lamp.end * q)));
      });
      const x = Math.max(0, Math.floor(area[0])), y = Math.max(0, Math.floor(area[1])), w = Math.min(W, Math.ceil(area[2])) - x, h = Math.min(limit, Math.ceil(area[3])) - y; if (w < 1 || h < 1) return;
      const hiding = before.filter(({box}) => !box || box[0] < x + w && box[2] > x && box[1] < y + h && box[3] > y), power = clamp(dark * 1.5 - .05);
      if (shown.length === 1 && !hiding.length) { c.globalAlpha = power; stamp(c, shown[0], shown[0].lamp, limit); c.globalAlpha = 1; return; }
      const open = g => { g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip(); g.clearRect(x, y, w, h); };
      const hide = work => { light.globalCompositeOperation = 'destination-out'; work(); light.globalCompositeOperation = 'source-over'; };
      open(light);
      shown.forEach((layer, i) => { if (i) hide(() => stamp(light, layer, layer.held, y + h, y)); if (layer.lamp) stamp(light, layer, layer.lamp, y + h, y); });
      if (hiding.length) { open(mask); for (const {put} of hiding) put(mask); mask.restore(); hide(() => light.drawImage(mask.canvas, x, y, w, h, x, y, w, h)); }
      light.restore(); c.globalAlpha = power; c.drawImage(light.canvas, x, y, w, h, x, y, w, h); c.globalAlpha = 1;
    };
    const stand = c => c.setTransform(cam.z, 0, 0, cam.z, W / 2 - cam.x * cam.z, H / 2 - cam.y * cam.z), flat = c => c.setTransform(1, 0, 0, 1, 0, 0);
    while ((depth.get(main) ?? 0) > 0) main.restore();
    flat(main); main.globalAlpha = 1; main.globalCompositeOperation = 'source-over'; main.clearRect(0, 0, W, H);
    // The place of the story with everybody in it.
    pile(main, near, H);
    const lights = lightsAt(s, survey), items = cast(s, survey), own = survey ? null : scene;
    const drawn = (label, seed, work) => { const put = c => { stand(c); brain(label, seed, c, () => work(c, s)); flat(c); }; put(main); return {put}; };
    const standing = new Map(), people = front => items.flatMap((item, i) => {
      const there = !item.front === !front && person(item, i, s, cam, lights); if (!there) return [];
      if (!world.actors[item.who].flat) standing.set(item, there);
      return there;
    });
    const behindOver = [...(own?.under ? [drawn('under', 12, (c, s) => scene.under(c, s))] : []), ...people(false)];
    for (const layer of over) stamp(main, layer, layer.held, H);
    const beforeOver = [...people(true), ...(own?.draw ? [drawn('draw', 13, (c, s) => scene.draw(c, s))] : [])];
    // Darkness takes the colour away, light gives it back. Only what was drawn gets dark: the sky has its own colours.
    if (dark > .02) {
      const g = shadeCtx, k = .25; g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'copy'; g.fillStyle = rgba(ambient, dark); g.fillRect(0, 0, W * k, H * k);
      g.globalCompositeOperation = 'destination-out';
      for (const light of lights) {
        const x = (W / 2 + (light.x - cam.x) * cam.z) * k, y = (H / 2 + (light.y - cam.y) * cam.z) * k, r = light.r * cam.z * k; if (x + r < 0 || y + r < 0 || x - r > W * k || y - r > H * k) continue;
        const e = g.createRadialGradient(x, y, 0, x, y, r);
        for (const [at, v] of [[0, 1], [.16, .95], [.34, .78], [.52, .5], [.7, .24], [.86, .07], [1, 0]]) e.addColorStop(at, `rgba(0,0,0,${v * light.power})`);
        g.fillStyle = e; g.fillRect(x - r, y - r, 2 * r, 2 * r);
      }
      main.globalCompositeOperation = 'source-atop'; main.drawImage(shade, 0, 0, W, H); main.globalCompositeOperation = 'source-over';
    }
    const railing = over.map(layer => ({put: c => stamp(c, layer, layer.held, H), box: [layer.left, layer.up + layer.held.top * layer.q, layer.left + layer.held.w * layer.q, layer.up + layer.held.end * layer.q]}));
    lamps(main, near, H, [...behindOver, ...railing, ...beforeOver], [spareCtx, farCtx]);
    lamps(main, over, H, beforeOver, [spareCtx, farCtx]);
    // Scenery behind the story, then the sky behind that.
    const open = Math.min(H, Math.max(0, Math.ceil(Math.min(H, ...near.map(layer => layer.opaque)))));
    if (open > 1 && behind.length) {
      const c = farCtx; c.globalAlpha = 1; c.globalCompositeOperation = 'source-over'; c.clearRect(0, 0, W, open); pile(c, behind, open);
      if (dark > .02) { c.globalCompositeOperation = 'source-atop'; c.fillStyle = rgba(ambient, dark * .94); c.fillRect(0, 0, W, open); c.globalCompositeOperation = 'source-over'; }
      lamps(c, behind, open);
      main.globalCompositeOperation = 'destination-over'; main.drawImage(far, 0, 0, W, open, 0, 0, W, open); main.globalCompositeOperation = 'source-over';
    }
    sky(s, cam, Math.min(H, ...back.map(layer => layer.opaque)));
    // The colour of the lamps. Laid over what is painted it makes light things lighter and leaves dark ones dark, as light does: black
    // hair stays black. Only a little of it hangs in the air as a glow. One small map of all lamps, however many there are.
    const g = raysCtx, area = [W, H, 0, 0]; g.globalAlpha = 1; g.clearRect(0, 0, W, H);
    for (const light of lights) {
      const r = light.r * cam.z * .8, x = W / 2 + (light.x - cam.x) * cam.z, y = H / 2 + (light.y - cam.y) * cam.z; if (x + r <= 0 || x - r >= W || y + r <= 0 || y - r >= H) continue;
      g.globalAlpha = light.power; g.drawImage(dot(light.color), (x - r) / 4, (y - r) / 4, r / 2, r / 2);
      area.splice(0, 4, Math.min(area[0], Math.max(0, Math.floor((x - r) / 4) * 4)), Math.min(area[1], Math.max(0, Math.floor((y - r) / 4) * 4)), Math.max(area[2], Math.min(W, x + r)), Math.max(area[3], Math.min(H, y + r)));
    }
    const wide = area[2] - area[0], tall = area[3] - area[1];
    if (wide > 0 && tall > 0) for (const [pass, a] of [['overlay', dark], ['screen', .06 + .2 * dark]]) if (a > .02) {
      main.globalCompositeOperation = pass; main.globalAlpha = a; main.drawImage(rays, area[0] / 4, area[1] / 4, wide / 4, tall / 4, area[0], area[1], wide, tall);
    }
    main.globalAlpha = 1; main.globalCompositeOperation = 'source-over';
    for (const light of lights) if (Number.isFinite(light.mirror)) { // its path on the water
      const x = W / 2 + (light.x - cam.x) * cam.z;
      for (let i = 0; i < 22; i++) {
        const u = i / 22, v = H / 2 + (light.mirror + u * light.r * .9 - cam.y) * cam.z, wide = (34 + light.r * .24 * u) * (.5 + noise(s.T * 2.2 + i * 5)) * cam.z, tall = (15 + 20 * u) * cam.z;
        main.save(); main.globalCompositeOperation = 'screen'; main.globalAlpha = clamp(light.power * (.14 + .8 * dark) * (1 - u) * (.35 + .65 * noise(s.T * 3.1 + i * 9))); main.drawImage(dot(light.color), x - wide + Math.sin(s.T * 1.7 + i) * 5 * cam.z, v - tall, 2 * wide, 2 * tall); main.restore();
      }
    }
    // The light of an actor falls behind everybody who stands in front of it. So they are all put aside as they are now, and then, from the
    // back to the front, each of them goes back on top of the light so far before its own light falls. Who stands before a fire is a
    // dark shape in front of its glow.
    const aside = ({put, box, own}, i) => {
      const [x, y, r, b] = box.map((v, i) => Math.min(i % 2 ? H : W, Math.max(0, (i < 2 ? Math.floor : Math.ceil)(v)))), w = r - x, h = b - y; if (w < 1 || h < 1) return () => {};
      const g = own ?? sized(cuts[i] ??= canvas(1, 1), w, h).getContext('2d');
      if (!own) { flat(g); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, w, h); g.setTransform(1, 0, 0, 1, -x, -y); put(g); flat(g); }
      g.globalCompositeOperation = 'source-in'; g.drawImage(page, x, y, w, h, 0, 0, w, h); g.globalCompositeOperation = 'source-over';
      return own ? () => put(main) : () => main.drawImage(g.canvas, 0, 0, w, h, x, y, w, h);
    };
    const turn = item => ({item, there: standing.get(item), light: world.actors[item.who].shine ? clamp(item.alpha ?? 1) : 0});
    const turns = [...items.filter(item => !item.front).map(turn), ...railing.map(there => ({there})), ...items.filter(item => item.front).map(turn)];
    const first = turns.findIndex(({light}) => light), lit = first < 0 ? [] : turns.slice(first);
    lit.forEach((turn, i) => { if (i && turn.there) turn.back = aside(turn.there, i); });
    for (const {item, light, back} of lit) {
      back?.(); if (!light) continue;
      const c = light < 1 ? farCtx : main; // somebody who fades takes their light along
      if (c !== main) { flat(c); c.globalAlpha = 1; c.globalCompositeOperation = 'source-over'; c.clearRect(0, 0, W, H); }
      c.setTransform(item.turn * cam.z * item.size, 0, 0, cam.z * item.size, W / 2 + (item.x - cam.x) * cam.z, H / 2 + (item.y - item.lift - cam.y) * cam.z); c.globalAlpha = 1;
      brain(`Actor "${item.who}" shine`, 14, c, () => world.actors[item.who].shine(c, item.pose ?? {}, item.own)); flat(c); c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
      if (c !== main) { main.globalCompositeOperation = 'screen'; main.globalAlpha = light; main.drawImage(far, 0, 0); main.globalAlpha = 1; main.globalCompositeOperation = 'source-over'; }
    }
    if (own) {
      if (scene.shine) { stand(main); brain('shine', 15, main, () => scene.shine(main, s)); flat(main); }
      brain('air', 16, main, () => air(s, cam));
    }
    // A camera that goes close passes by what stands in front.
    for (const layer of front) { main.globalAlpha = clamp(1.5 - .35 * layer.k); if (main.globalAlpha > .02) stamp(main, layer, layer.held, H); main.globalAlpha = 1; }
    if (judged) spent.empty ||= nothing();
    main.globalAlpha = lerp(.5, 1, smooth(dark * 1.6)); main.drawImage(lens(), 0, 0); main.globalAlpha = 1;
    const {block} = world.finish;
    if (block) {
      const w = Math.round(W / block), h = Math.round(H / block); farCtx.globalAlpha = 1; farCtx.globalCompositeOperation = 'copy'; farCtx.drawImage(page, 0, 0, w, h); farCtx.globalCompositeOperation = 'source-over';
      main.imageSmoothingEnabled = false; main.drawImage(far, 0, 0, w, h, 0, 0, W, H); main.imageSmoothingEnabled = true;
    }
  }

  // A check also finds out how long the full render will take on this machine: every picture of a layer once, and for each frame
  // its drawing and what the renderer does between two frames. The frames of a check are all that leaves the renderer, so the last
  // one tells it: the white bar reaches across the picture at ten minutes. Nobody can make the world lighter later, so the scene that
  // paints it answers for the longest one. A white field below says that a frame showed nothing at all.
  const spent = {layers: [], frames: [], between: [], empty: false}, small = canvas(54, 96).getContext('2d', {willReadFrequently: true});
  let ended, judged = false;
  function nothing() {
    small.drawImage(page, 0, 0, 54, 96); const {data: p} = small.getImageData(0, 0, 54, 96); let low = 255, high = 0;
    for (let i = 0; i < p.length; i += 4) { const v = .3 * p[i] + .59 * p[i + 1] + .11 * p[i + 2]; low = Math.min(low, v); high = Math.max(high, v); }
    return high - low < 8;
  }
  function weigh(t) {
    const time = () => { const from = performance.now(); draw(t); main.getImageData(0, 0, 1, 1); return performance.now() - from; };
    spent.frames.push(Math.min(time(), time()));
  }
  function bill() {
    const mean = list => list.reduce((sum, v) => sum + v, 0) / Math.max(1, list.length), pictures = world.layers.reduce((sum, layer) => sum + (layer.chunks?.length ?? 0), 0);
    const counted = Math.max(frames, Math.ceil((data.longest ?? 0) * FPS)), seconds = (pictures * mean(spent.layers) + counted * (mean(spent.frames) + mean(spent.between))) / 1000;
    main.setTransform(1, 0, 0, 1, 0, 0); main.globalAlpha = 1; main.globalCompositeOperation = 'source-over';
    main.fillStyle = '#000000'; main.fillRect(0, 0, W, H); main.fillStyle = '#ffffff'; main.fillRect(0, H * .4, Math.min(1, seconds / 600) * W, H * .2);
    if (spent.empty) main.fillRect(0, H * .8, W, H * .1);
  }
  // The sandbox stops a scene after 300 s, and everything that was paid for it is lost. A scene on its way there holds every picture
  // for two frames from then on, like a film drawn on twos. A check never does: each of its frames is another moment.
  const LIMIT = 270000, LATELY = 15, pace = [];
  let asked = 0, drawn = true, twos = false;
  function held(t) {
    if (data.proof) return false;
    const now = performance.now(), i = Math.round(t * FPS);
    if (asked && drawn) pace.push(now - asked);
    asked = now;
    // What the usual frame costs lately, because the first ones also paint the pictures of the layers. When the rest fits again, with
    // some time to spare, every frame is drawn again.
    if (i >= FPS && i % 10 === 0) twos = now + (frames - i) * pace.slice(-LATELY).sort((a, b) => a - b)[LATELY >> 1] > LIMIT * (twos ? .93 : 1);
    drawn = !(twos && i % 2 === 1); return !drawn;
  }
  // Where Studio will put the words, for the eyes of the brain.
  function band() {
    main.setTransform(1, 0, 0, 1, 0, 0);
    for (const [color, offset] of [['rgba(0,0,0,.75)', 2], ['rgba(255,255,255,.9)', 0]]) {
      main.strokeStyle = color; main.lineWidth = 3; main.setLineDash([26, 20]); main.beginPath();
      for (const part of data.words) { main.moveTo(0, part * H + offset); main.lineTo(W, part * H + offset); }
      main.stroke();
    }
    main.setLineDash([]);
  }

  // Times below zero are views of the whole world for the check of the opening scene: another place, time of day and level each.
  function survey(n) {
    const view = data.survey[n % data.survey.length] ?? {}, z = (view.zoom ?? 1) * 1.045, p = view.spot ? spot(view.spot) : {x: view.x ?? WW / 2, y: view.y ?? WH / 2};
    return {mood: view.mood ?? Object.keys(moods)[0], level: view.level ?? .5, set: view.set ?? 1, cam: {z, x: clamp(p.x, W / 2 / z, WW - W / 2 / z), y: clamp(p.y + .075 * H / z, H / 2 / z, WH - H / 2 / z), run: null}};
  }
  // Every actor alone in the order of the code, in daylight and without a pose. Later scenes need them and cannot repaint them, so the
  // check of the opening scene is the only look at those that it does not use itself.
  function alone() {
    const day = Object.keys(moods).sort((a, b) => moods[a].dark - moods[b].dark)[0], s = state(0, {mood: day, level: 1, set: 1});
    return Object.keys(world.actors).filter(who => world.actors[who].draw).map((who, i) => ({who, own: actorOf(s, {seed: i * 2.7})}));
  }
  // A place for each of them in one picture. `box` tells which part of an actor, in its own units, fills the place, at most this many
  // times as large.
  function lineUp(list, most, box) {
    const columns = Math.max(1, Math.round(Math.sqrt(list.length * W / H))), w = W / columns, h = H / Math.ceil(Math.max(1, list.length) / columns);
    while ((depth.get(main) ?? 0) > 0) main.restore();
    main.setTransform(1, 0, 0, 1, 0, 0); main.globalAlpha = 1; main.globalCompositeOperation = 'source-over'; main.setLineDash([]);
    main.fillStyle = '#a4a9b0'; main.fillRect(0, 0, W, H); main.strokeStyle = '#e6e9ee'; main.lineWidth = 6; main.strokeRect(3, 3, W - 6, H - 6);
    list.forEach((item, i) => {
      const x = i % columns * w, y = Math.floor(i / columns) * h;
      main.save(); main.beginPath(); main.rect(x, y, w, h); main.clip();
      try {
        const e = box(item), q = Math.min((w - 30) / (e[2] - e[0]), (h - 30) / (e[3] - e[1]), most);
        main.setTransform(q, 0, 0, q, x + w / 2 - (e[0] + e[2]) / 2 * q, y + h / 2 - (e[1] + e[3]) / 2 * q);
        brain(`Actor "${item.who}"`, 11, main, () => world.actors[item.who].draw(main, {}, item.own));
      } catch { // it fails without a pose: a cross
        main.setTransform(1, 0, 0, 1, 0, 0); main.beginPath(); main.moveTo(x, y); main.lineTo(x + w, y + h); main.moveTo(x + w, y); main.lineTo(x, y + h); main.stroke();
      }
      main.restore(); main.strokeRect(x, y, w, h);
    });
  }
  const actors = () => lineUp(alone(), 12, ({who, own}) => reach(feel(who, {}, own)) ?? [-50, -50, 50, 50]);
  // And their heads alone. In the picture above a face is as small as a thumb, and nobody can say whether it looks like a photo. Where
  // a head is, the joints say that the actor asked for, in whatever size and place it draws on them: of several people the largest.
  function heads() {
    lineUp(alone().flatMap(item => {
      const joints = item.own.body, u = PROBE / 2 / REACH; let head;
      item.own.body = pose => {
        const b = joints(pose), m = probe.getTransform(), [x, y] = b.head, r = b.r * Math.hypot(m.a, m.b) / u;
        if (!(head?.r >= r)) head = {r, x: (m.a * x + m.c * y + m.e - PROBE / 2) / u, y: (m.b * x + m.d * y + m.f - PROBE * .7) / u};
        return b;
      };
      try { feel(item.who, {}, item.own); } catch { return []; } // the picture of all actors shows that it fails
      item.own.body = joints;
      return head?.r > 0 ? [{...item, box: [head.x - 1.8 * head.r, head.y - 1.8 * head.r, head.x + 1.8 * head.r, head.y + 1.8 * head.r]}] : [];
    }), 40, item => item.box);
  }
  const begin = () => {
    page = document.querySelector('canvas') ?? document.body.appendChild(canvas(W, H));
    page.width = W; page.height = H; page.style.cssText = 'display:block;width:100vw;height:100vh';
    document.documentElement.style.cssText = document.body.style.cssText = 'margin:0;background:#000;overflow:hidden';
    main = page.getContext('2d');
    window.render = t => {
      current = t;
      // A page that never gets ready loses its reason. So it always gets ready, and the first frame says what is wrong.
      if (failure) throw Error(failure);
      if (!world) throw Error('The world is missing: Stage.world was not called');
      if (!scene && t >= 0) throw Error('The scene is missing: Stage.scene was not called');
      if (t <= -99) return bill();
      if (t <= -60) return heads();
      if (t <= -50) return actors();
      if (t < 0) return draw(0, survey(Math.round(-t) - 1));
      if (held(t)) return;
      if (ended) spent.between.push(performance.now() - ended);
      judged = data.proof; draw(t); judged = false;
      if (data.proof) { weigh(t); band(); ended = performance.now(); }
    };
    window.READY = true;
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', begin); else begin();
})();
