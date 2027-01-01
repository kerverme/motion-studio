<script data-part="world">
const hill = [[-80, 1500], [140, 1448], [330, 1392], [560, 1352], [760, 1372], [930, 1440], [1160, 1478]];
const tuft = (c, k, x, y, h, color, seed) => { for (let j = -2; j < 3; j++) k.limb(c, color, [[x + j * 3, y], [x + j * 5 + k.hash(seed) * 4, y - h * .6], [x + j * 9, y - h * (1 - Math.abs(j) * .15)]], 4, 1); };
Stage.world({
  finish: 'paint',
  layers: [
    {depth: .15, paint(c, k) { // mountains: pale, cool, two tones
      k.ground(c, k.fade(c, 0, 820, 0, 1120, '#b9c7d6', '#d9dfe0'), [[-200, 1010], [90, 880], [260, 940], [470, 800], [680, 930], [860, 860], [1280, 1000]]);
      for (const [x, y] of [[470, 800], [90, 880], [860, 860]]) k.blob(c, '#eef3f5', [[x - 60, y + 52], [x - 6, y + 2], [x + 46, y + 40], [x + 12, y + 48], [x - 14, y + 74]]);
    }},
    {depth: .5, paint(c, k) { // fields in stripes with clusters of trees, never in rows
      k.ground(c, k.fade(c, 0, 1080, 0, 1400, '#c9c486', '#8fa267'), [[-300, 1120], [200, 1084], [620, 1116], [1400, 1076]]);
      for (let i = 0; i < 9; i++) k.limb(c, k.mix('#dccf8e', '#7e9660', k.hash(i)), [[-250, 1140 + i * 30], [480, 1118 + i * 34], [1350, 1150 + i * 38]], 7 + i * 2);
      for (let i = 0; i < 34; i++) { const g = Math.floor(i / 7), x = 60 + g * 236 + k.hash(i) * 130, y = 1112 + k.hash(i * 3) * 40, r = 16 + k.hash(i * 5) * 20; k.oval(c, '#5f7f5a', x, y, r * .8, r); k.oval(c, '#87a36d', x - r * .2, y - r * .25, r * .5, r * .6); }
    }},
    {depth: 1, paint(c, k) { // the ground of the story
      k.ground(c, k.fade(c, 0, 1350, 0, 1800, '#a9b765', '#6f8a4e', '#4c6a48'), hill);
      k.limb(c, '#dcc79a', [[250, 1600], [330, 1500], [470, 1410], [596, 1362]], 64, 20); k.limb(c, '#c7ad7c', [[268, 1606], [350, 1502], [486, 1414], [604, 1364]], 18, 5);
      const side = k.fade(c, 560, 0, 740, 0, '#f6ead2', '#e2cfae', '#b49a7c');
      k.poly(c, side, [[588, 1368], [606, 1120], [694, 1120], [716, 1372]]); // light side, body, shadow side in one fade
      for (let i = 0; i < 26; i++) { c.fillStyle = k.rgba('#9c8266', .35); c.fillRect(596 + k.hash(i) * 100, 1136 + k.hash(i * 3) * 220, 16, 4); }
      k.poly(c, '#8c4a3c', [[594, 1126], [650, 1046], [708, 1126]]); k.poly(c, '#6d3730', [[650, 1046], [708, 1126], [672, 1126]]);
      k.blob(c, '#5b4032', [[634, 1368], [634, 1322], [651, 1304], [668, 1322], [668, 1370]]); k.poly(c, '#3f5261', [[640, 1180], [662, 1180], [662, 1212], [640, 1212]]);
      for (let i = 0; i < 7; i++) { const x = 790 + i * 44, y = 1374 + i * 15; k.limb(c, '#7b5c44', [[x, y + 6], [x + 2, y - 46]], 9, 7); if (i < 6) k.limb(c, '#8d6b4f', [[x, y - 32], [x + 46, y - 18]], 6); }
      for (let i = 0; i < 90; i++) { const x = k.hash(i * 2.3) * 1080, y = 1420 + k.hash(i * 5.1) * 420; tuft(c, k, x, y, 16 + k.hash(i * 7) * 26, k.mix('#93a856', '#4f6d45', k.hash(i * 3)), i); }
    }, lit(c, k) { k.poly(c, '#ffd489', [[640, 1180], [662, 1180], [662, 1212], [640, 1212]]); }},
    {depth: 1.4, paint(c, k) { for (const side of [-1, 1]) for (let i = 0; i < 16; i++) tuft(c, k, 540 + side * (380 + k.hash(i * 3) * 320), 2080, 220 + k.hash(i) * 260, '#4a5f3d', i); }},
  ],
  actors: {
    sails: {shadow: false, draw(c, p, s) { c.rotate(p.turn); for (let i = 0; i < 4; i++) { c.rotate(s.TAU / 4); k4(c, s); } s.oval(c, '#4d3a30', 0, 0, 9); }},
    girl(c, p, s) { // a person: far arm, legs, coat over the hips, head with hair and face, near arm
      const b = s.body({h: 150, head: .12, lean: p.lean, hands: [null, [s.lerp(8, 44, p.raise ?? 0), s.lerp(-60, -142, p.raise ?? 0), p.raise ?? 0]]}), [x, y] = b.head, r = b.r, [nx, ny] = b.neck, [hx, hy] = b.hip;
      s.limb(c, '#a9423f', b.arms[0], 15, 11); s.oval(c, '#d9a27e', ...b.arms[0][2], 6);
      b.legs.forEach((leg, i) => { s.limb(c, i ? '#3e4a68' : '#2f3850', leg, 17, 11); s.blob(c, '#4a3027', [[leg[2][0] - 8, leg[2][1] - 11], [leg[2][0] + 6, leg[2][1] - 11], [leg[2][0] + 18, leg[2][1] - 3], [leg[2][0] + 16, leg[2][1]], [leg[2][0] - 9, leg[2][1]]]); });
      s.blob(c, '#d45a4c', [[nx - 13, ny + 2], [nx + 10, ny], [nx + 18, ny + 20], [hx + 27, hy + 4], [hx + 31, hy + 26], [hx, hy + 32], [hx - 29, hy + 25], [hx - 23, hy + 2], [nx - 20, ny + 20]]);
      s.blob(c, '#b5453f', [[nx - 13, ny + 6], [nx - 4, ny + 30], [hx - 12, hy + 30], [hx - 29, hy + 25], [hx - 23, hy]]); s.limb(c, '#f2d9a0', [[nx - 12, ny + 2], [nx, ny + 6], [nx + 13, ny + 1]], 11, 9);
      s.blob(c, '#3a2a2c', [[x - r * 1.15, y + r * .9], [x - r * 1.2, y - r * .5], [x - r * .2, y - r * 1.25], [x + r * .9, y - r * .8], [x + r * .7, y], [x - r * .2, y + r * .2]]);
      s.oval(c, '#eab795', x + r * .18, y + r * .1, r * .84, r * .9); s.blob(c, '#3a2a2c', [[x - r * .7, y - r * .1], [x - r * .5, y - r], [x + r * .5, y - r * 1.02], [x + r * .95, y - r * .45], [x + r * .2, y - r * .5]]);
      const blink = Math.sin(s.T * 1.3 + s.seed) > .985 ? .15 : 1; s.oval(c, '#2a1f26', x + r * .55, y + r * .08, 1.9, 2.9 * blink); s.oval(c, '#e79a84', x + r * .3, y + r * .42, 3.6, 2.3); s.oval(c, '#eab795', x + r * 1.02, y + r * .22, 3, 2.4);
      c.strokeStyle = '#9c4d45'; c.lineWidth = 1.8; c.beginPath(); c.moveTo(x + r * .5, y + r * .55); c.quadraticCurveTo(x + r * .68, y + r * (.55 + .16 * (p.smile ?? .4)), x + r * .84, y + r * .5); c.stroke();
      s.limb(c, '#e06a58', b.arms[1], 16, 12); s.oval(c, '#eab795', ...b.arms[1][2], 6.5);
    },
  },
  always: s => [{who: 'sails', x: 650, y: 1108, shadow: false, pose: {turn: s.T * (.1 + 1.6 * s.level)}}], // what the story measures is always visible
  lights: s => [{x: 651, y: 1196, r: 210, power: s.night, color: '#ffcf86'}],
});
function k4(c, s) { s.limb(c, '#6a4c3a', [[0, 0], [0, -150]], 7, 4); s.poly(c, '#f3e6cb', [[4, -34], [34, -40], [30, -144], [4, -148]]); c.fillStyle = '#c9b48f'; for (let i = 0; i < 5; i++) c.fillRect(4, -46 - i * 21, 29, 2.5); }
</script>
<script data-part="scene">
Stage.scene({
  cast: s => [{who: 'girl', x: s.lerp(360, 560, s.smooth(s.p * 1.5)), y: s.lerp(1478, 1376, s.smooth(s.p * 1.5)), size: .8, pose: {raise: s.event(1, .5), smile: s.event(1)}}],
  air: [{kind: 'dust', amount: .5}],
});
</script>
