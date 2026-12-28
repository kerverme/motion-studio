import {createHash} from 'node:crypto';

/** How a Classic scene moves follows from what happens in it: one verb per scene, and from the verb its cut, words, cards and camera.
 * Every name here is drawn by worker/engine (cuts, moves, acts, gauges); worker/tests/test_motion_vocabulary.py compares the lists. */
export const CUTS = ['iris','cut','whip','pan','climb','fall','shove','dive','leave','quake','flash','shatter','frost','burn','dissolve','blink','heartbeat','bubble','lens','melt','splash','bands','flaps','clock','scan','curtain','turn','page','tear','glitch','spin','ripple','tiles','meet'] as const;
export const MOVES = ['pop','slam','drop','rise','climb','slide','dash','push','swing','flip','turn','unfold','sink','drift','shiver','spin','grow','beat','deal','zoom','melt','swim','shimmer','glitch','halves','reveal','smash','gather','burst','wave','flaps','walk','type'] as const;
export const CAMERAS = ['still','push','pull','left','right','up','down','hand','drift','sway','breathe','crash','shake'] as const;
export const ACTS = ['stand','walk','run','climb','jump','fall','faint','sleep','doze','shiver','stagger','push','pull','lift','hold','cheer','dance','wave','point','think','shrug','wai','look','swim','fly','hit','hide','cry','eat','type','sit','phone'] as const;
export const GAUGES = ['bar','stamina','tube','battery','hearts','ring','dial','thermo','stack','signal'] as const;

type Cut = typeof CUTS[number]; type Move = typeof MOVES[number]; type Camera = typeof CAMERAS[number];
type Verb = {th:string; enter:Cut[]; text:Move[]; items:Move[]; camera:Camera[]; says:RegExp};

// The first name of a list is the most literal one. Every list has two or more, so that neighbours with the same verb still differ, and
// at least one that is not LOUD. A Thai word counts from where it begins; the look-arounds keep "ตกใจ" (startled) out of falling (ตก).
export const VERBS = {
  climb:   {th:'ปีน ไต่ขึ้น', enter:['climb','pan'], text:['climb','rise'], items:['climb','rise'], camera:['up','hand'], says:/ปีน|ไต่(?!ร|ส)|ขึ้นเขา|ขึ้นยอด|บันได|\bclimb|\bascend|\bsummit|\bladder/gi},
  fall:    {th:'ตก ล้ม', enter:['fall','shove'], text:['drop','smash'], items:['drop','slam'], camera:['down','crash'], says:/(?<!ตะวัน|อาทิตย์|ฝน|หิมะ|แดด)ตก(?!ใจ|ตะลึง|ประหม่า|หลุมรัก|แต่ง|ต่าง|ค้าง|อยู่|งาน|เป็น|ผลึก|ตะกอน|ทอด|ค่ำ|ดึก|เย็น|บ่าย|ดิน|ปลา|เบ็ด|รถ|รุ่น|ข่าว|ไข่|ลง(?!มา|ไป|พื้น|เข้า))|ร่วง|หล่น|ล้ม|ดิ่ง|พลัดตก|ลื่น(?!ไหล)|\bfall(?!s? asleep|ing asleep)|\btumbl|\bplung|\bslip(s|ped|ping)?\b/gi},
  run:     {th:'วิ่ง รีบ', enter:['whip','pan'], text:['dash','slide'], items:['dash','slide'], camera:['right','hand'], says:/วิ่ง|รีบ|เร่ง|พุ่ง(?!ขึ้น|ชน)|หนี(?!บ)|ไล่(?!ออก|เลี่ย|เรียง|สี|ที่)|ปั่นจักรยาน|\brun(s|ning)?\b|\brush|\bdash|\bchas(e|ing)|\bhurr|\bsprint|\bescap/gi},
  walk:    {th:'เดิน เดินทาง', enter:['pan','leave'], text:['walk','slide'], items:['walk','deal'], camera:['right','left'], says:/เดิน(?!เซ|หน้าต่อ)|ก้าว(?!ร้าว|ก่าย|เซ)|(?<!อ)ย่างเท้า|ข้ามถนน|\bwalk|\bstroll|\bstep(s|ping)\b|\btravel|\bjourney|\bmarch(es|ing)\b/gi},
  stagger: {th:'โซเซ มึนงง', enter:['spin','ripple'], text:['swing','swim'], items:['swing','spin'], camera:['sway','hand'], says:/โซเซ|เดินเซ|ก้าวเซ|เซไป|เซแล้ว|เซล้ม|มึน|เวียนหัว|งง|สับสน|เบลอ|คลื่นไส้|\bstagger|\bdizz|\bconfus|\bwobbl|\bblurr/gi},
  push:    {th:'ผลัก แบก สู้', enter:['shove','whip'], text:['push','slam'], items:['push','slide'], camera:['push','hand'], says:/ผลัก|(?<!ความ|กด)ดัน(?!ทุรัง|ไป|เจ|ลืม|มา)|เข็น|แบก|ยก(?!ตัวอย่าง|เลิก|เว้น|ระดับ|มือ|นิ้ว|โทษ|ให้|แก้ว|ย่อง|ฟ้อง|ทัพ)|ต่อสู้|ฝ่า(?!ย|มือ|เท้า|พระบาท)|ต้าน|ลากขึ้น|\bpush|\bshov(e|ing)|\bstruggl|\bfight|\bresist|\blift(s|ing)\b/gi},
  hit:     {th:'ชน กระแทก', enter:['quake','whip','cut'], text:['slam','smash','push'], items:['slam','drop'], camera:['crash','shake','push'], says:/พุ่งชน|ชนกัน|ชนเข้า|โดนชน|ถูกชน|กระแทก|ต่อย(?!อด)|เตะ(?!ตา|ฝุ่น)|ทุบ|ฟาด|ปะทะ|ประทับ(?=ตรา|รอย|ลง)|ตอกย้ำ|\bhit(s|ting)?\b|\bpunch|\bcrash|\bslam|\bkick|\bbump|\bstrik(e|es|ing)\b|\bstamp/gi},
  break:   {th:'แตก ระเบิด', enter:['shatter','quake','tiles'], text:['burst','smash','drop'], items:['burst','drop'], camera:['shake','crash','hand'], says:/แตก(?!ต่าง|แยก|ฉาน|ตื่น|เงิน|พาน|หน่อ|ใบ|แขนง|ฝูง)|ระเบิด|พัง(?!งา|ก์|พอน|ผืด|เพย)|ทลาย|(?<!ก้าว)ร้าว|\bbreak(s|ing)\b|\bshatter|\bexplo(d|s)|\bsmash|\bcrack|\bcollaps/gi},
  shock:   {th:'ตกใจ ชะงัก', enter:['flash','quake','blink'], text:['zoom','slam'], items:['zoom','pop'], camera:['crash','shake','push'], says:/ตกใจ|ช็อก(?!โก)|ตะลึง|สะดุ้ง|อึ้ง|ผงะ|ชะงัก|ประหลาดใจ|เซอร์ไพรส์|\bshock|\bstartl|\bsurpris|\bgasp|\bstunned|\bjolt/gi},
  freeze:  {th:'หนาวสั่น แข็งตัว', enter:['frost','dissolve'], text:['shiver','drift'], items:['shiver','shimmer'], camera:['hand','drift'], says:/หนาว|น้ำแข็ง|หิมะ|เยือก|เย็นจัด|เย็นเฉียบ|ติดลบ|แข็งตัว|ตัวสั่น|สั่นสะท้าน|\bfreez|\bfrozen|\bcold\b|\bshiver|\bsnow|\bicy?\b|\btrembl/gi},
  burn:    {th:'ร้อน ลุกไหม้', enter:['burn','flash','ripple'], text:['shimmer','rise'], items:['shimmer','rise'], camera:['breathe','push'], says:/ไหม้|เผา|ลุกเป็นไฟ|เปลวไฟ|(?<!เดือด|ใจ)ร้อน(?!ใจ|รน)|เดือด(?!ร้อน)|ปะทุ|ลาวา|\bburn|\bflame|\bon fire\b|\bboil|\bheat(s|ed|ing)?\b|\bscorch/gi},
  melt:    {th:'อ่อนแรง ลดลง', enter:['melt','ripple'], text:['melt','sink'], items:['melt','sink'], camera:['down','sway'], says:/ละลาย|หมดแรง|เหนื่อย|อ่อนล้า|อ่อนแรง|หมดพลัง|เพลีย|ลด(?=ลง|ระดับ|ต่ำ)|(?:หด|น้อย|ต่ำ|ช้า|เบา|อ่อน|ดับ)ลง|แถบ.{0,12}ลด|\bmelt|\bexhaust|\btired|\bdrain|\bweaken|\bfatigue|\bshrink|\bdecreas/gi},
  sleep:   {th:'หลับ งีบ', enter:['blink','dissolve'], text:['sink','drift'], items:['sink','drift'], camera:['breathe','sway'], says:/หลับ(?!หูหลับตา)|(?<!แน่|ห|ห้อง)นอน|งีบ|ง่วง|หาว|ปิดตา(?!ย)|ขดตัว|\bsleep|\bnap(s|ping)?\b|\basleep|\bdoz(e|es|ing)|\byawn|\bdrows|\bclos(e|es|ing) (his|her|their|the) eyes/gi},
  dream:   {th:'ฝัน นึกภาพ', enter:['dissolve','ripple'], text:['drift','shimmer'], items:['drift','shimmer'], camera:['drift','sway'], says:/ฝัน|จินตนาการ|สมมติ(?!ฐาน)|สมมุติ(?!ฐาน)|นึกภาพ|ความทรงจำ|คิดถึง|\bdream|\bimagin|\bremember|\bmemor(y|ies)|\bfantas/gi},
  love:    {th:'รัก อุ่นใจ', enter:['heartbeat','curtain'], text:['beat','grow'], items:['beat','pop'], camera:['push','breathe'], says:/(?<!น่า)รัก(?!ษ|บี้|แร้)|ตกหลุมรัก|(?<!ผ่าตัด|โรค|กล้ามเนื้อ)หัวใจ(?!วาย|หยุด|ล้มเหลว|ขาดเลือด|สำคัญ)|อบอุ่น|อุ่นใจ|กอด(?!อก|เข่า)|ซึ้ง|ผูกพัน|\blov(e|es|ing)\b|\bheart|\bhug|\baffection|\btender/gi},
  talk:    {th:'พูดคุย ถาม', enter:['bubble','cut'], text:['pop','type'], items:['pop','type'], camera:['push','still'], says:/พูด|คุย|(?<!กระ)บอก|ถาม|ตอบ(?!แทน|สนอง)|แชต|แชท|โทร(?!ม|ทัศน์|ทรรศน์|จัน|ศัพท์(?!หา))|ทัก(?!ษ|ซิโด)|ตะโกน|กระซิบ|คอมเมนต์|\btalk|\bsay(s|ing)?\b|\bask(s|ing)?\b|\banswer|\bchat|\brepl(y|ies)|\bshout|\bwhisper|\bgreet/gi},
  search:  {th:'ค้นหา สงสัย', enter:['lens','scan'], text:['reveal','type'], items:['reveal','unfold'], camera:['push','right'], says:/ค้น|ตามหา|มองหา|หาคำตอบ|สำรวจ|สืบ(?!พันธุ์|ทอด|สาน|เนื่อง|สกุล|ต่อ)|ส่อง(?!แสง|สว่าง)|เพ่ง|สังเกต|สงสัย|เบาะแส|\bsearch|\blook(s|ing)? for\b|\binvestigat|\binspect|\bmagnif|\bexplor|\bcurious|\bclue/gi},
  count:   {th:'นับ ตัวเลข', enter:['flaps','tiles'], text:['flaps','deal'], items:['flaps','deal'], camera:['still','pull'], says:/(?<!ส)นับ(?!ถือ|แต่|ตั้งแต่|ถอยหลัง|ว่า|วัน)|คิดเงิน|คิดเลข|ขานชื่อ|จำนวน|ตัวเลข|กี่คน|สถิติ|เปอร์เซ็นต์|คำนวณ|เข้าแถว|\bcount(s|ing)?\b|\bnumber|\bpercent|\bcalculat|\bstatistic|\btall(y|ies)/gi},
  wait:    {th:'รอ จับเวลา', enter:['clock','turn'], text:['turn','flip'], items:['turn','flaps'], camera:['still','push'], says:/รอ(?=คอย|เวลา|คิว|อยู่|นาน)|นั่งรอ|ยืนรอ|เฝ้า|รถติด|ต่อแถว|จับเวลา|นาฬิกา|เข็มหมุน|หมดเวลา|นับถอยหลัง|\bwait|\bclock|\btimer|\bcountdown|\bdeadline/gi},
  breathe: {th:'หายใจ', enter:['ripple','dissolve'], text:['wave','drift'], items:['swim','drift'], camera:['breathe','sway'], says:/หายใจ|ออกซิเจน|ปอด|สูดอากาศ|\bbreath|\boxygen|\binhal|\bexhal|\blungs?\b/gi},
  swim:    {th:'ว่าย ลอย จม', enter:['ripple','splash'], text:['swim','wave'], items:['swim','drift'], camera:['sway','drift'], says:/ว่าย|ดำน้ำ|(?<!พ|ป)ลอย(?!ท)|(?<!อาหาร)ทะเล(?!าะ|ทราย)|คลื่น(?!ไส้|เหียน|วิทยุ|เสียง|ความถี่|สมอง|ไฟฟ้า)|(?<!เลือด|น้ำตา|ลื่น)ไหล(?!เวียน)|จมน้ำ|ใต้น้ำ|น้ำท่วม|\bswim|\bfloat|\bocean|\bunderwater|\bflood|\bdrown/gi},
  eat:     {th:'กิน ดื่ม เท', enter:['splash','bands'], text:['pop','wave'], items:['swim','pop'], camera:['push','right'], says:/เท(?=น้ำ|นม|เหรียญ|ลง|ใส่|ออก|เข้า)|หยด|ริน(?=น้ำ|ลง|ใส่)|ดื่ม|จิบ|กิน(?!เวลา|ใจ|ขาด|แรง|เนื้อที่|พื้นที่|นร|รี|เนส)|ซด|(?<!คด)เคี้ยว|ชิม(?!แปนซี|ลาง)|ต้ม|อร่อย|\bpour|\bdrink|\beat(s|ing)?\b|\bsip|\bspill|\bsplash|\bswallow|\btast(e|es|ing)/gi},
  spin:    {th:'หมุน วน', enter:['spin','clock'], text:['spin','turn'], items:['spin','turn'], camera:['sway','push'], says:/หมุน|วนรอบ|วนไป|วงล้อ|ปั่น(?!จักรยาน|ป่วน|หุ้น|ราคา|หัว)|\bspin|\brotat|\bwhirl|\bswirl|\borbit/gi},
  test:    {th:'ทดลอง ตรวจ', enter:['scan','lens'], text:['reveal','unfold'], items:['unfold','reveal'], camera:['push','left'], says:/ทดลอง|ทดสอบ|ตรวจ|พิสูจน์|สแกน(?!ดิเน)|ผ่าตัด|สาธิต|\btest(s|ing)?\b|\bexperiment|\bscan|\bmeasur|\bexamin|\bprov(e|es|ing)\b|\bdemonstrat/gi},
  compare: {th:'เปรียบเทียบ', enter:['meet','tear'], text:['halves','slide'], items:['push','halves'], camera:['still','pull'], says:/เทียบ(?!ท่า|เชิญ|เรือ)|ต่างกัน|แตกต่าง|สองฝั่ง|ข้างกัน|คู่กัน|\bversus\b|\bvs\b|\bcompar|\bside by side|\bcontrast|\bdifference/gi},
  build:   {th:'สร้าง ประกอบ', enter:['tiles','bands'], text:['gather','unfold'], items:['deal','unfold'], camera:['pull','up'], says:/(?<!โครง)สร้าง(?!สรรค์)|(?<!ส่วน)ประกอบ(?!ด้วย|อาชีพ|ธุรกิจ|การ)|ก่อสร้าง|ซ่อม|รวบรวม|เรียงต่อ|เก็บออม|\bbuild|\bassembl|\bconstruct|\bput together|\bpil(e|es|ing) up/gi},
  read:    {th:'อ่าน เอกสาร', enter:['page','scan'], text:['type','unfold'], items:['unfold','flip'], camera:['left','down'], says:/อ่าน|เปิดหนังสือ|เขียน|จดบันทึก|พลิกหน้า|คลี่|พับ(?!เพียบ|ลิช)|\bread(s|ing)\b|\bwrit(e|es|ing)\b|\bunfold|\bpages?\b/gi},
  part:    {th:'แยก ฉีก', enter:['tear','meet'], text:['halves','slide'], items:['halves','slide'], camera:['pull','still'], says:/(?<!สี่|สาม|ทาง)แยก(?!แยะ|เขี้ยว)|เลิกกัน|ฉีก|ตัดขาด|อกหัก|ทะเลาะ|\btear(s|ing)? (apart|off|up)|\bseparat|\bdivorc|\bsplit/gi},
  leave:   {th:'จากไป ลา', enter:['leave','dissolve'], text:['slide','drift'], items:['slide','drift'], camera:['pull','left'], says:/(?<!หลัง)จากไป|ลาก่อน|กลับบ้าน|ออกไป|หายไป|โบกมือลา|ย้าย|ไล่ออก|ลาออก|\bleav(e|es|ing)\b|\bgoodbye|\bfarewell|\bdisappear|\bdepart/gi},
  enter:   {th:'เข้าไปข้างใน', enter:['dive','curtain'], text:['zoom','rise'], items:['zoom','deal'], camera:['push','down'], says:/เข้าไป|เปิดประตู|มุด|เจาะ(?!จง)|(?:ใส่|ลง|เข้า)(?:ซอง|กล่อง|หีบ|กระเป๋า)|\benter(s|ed|ing)?\b|\b(go|goes|going|look|looks|looking) (in|into|inside)\b|\bzoom in|\bopen(s|ing)? (the|a|his|her|their) door|\bthrough the door/gi},
  turn:    {th:'ย้อน พลิก เปลี่ยน', enter:['turn','page'], text:['flip','turn'], items:['flip','turn'], camera:['left','pull'], says:/ย้อน|พลิก|กลับ(?=ด้าน|ตัว|คำ|ข้าง|ทาง)|เปลี่ยน|กลายเป็น|\brewind|\brevers|\bflip|\bturn(s|ing)? (into|around|back)|\bchang|\btransform|\bbecom/gi},
  glitch:  {th:'ผิดพลาด หลอก', enter:['glitch','tear','tiles'], text:['glitch','flip'], items:['glitch','flip'], camera:['hand','shake'], says:/ผิดพลาด|พลาด|รวน|เสียหาย|ปลอม|หลอก|โกหก|เท็จ(?!จริง)|(?<!ห)ลวง|ไม่จริง|\berror|\bglitch|\bfake|\bwrong|\bmistak|\bmalfunction|\bhack|\bmyth/gi},
  play:    {th:'เล่น สนุก', enter:['bands','spin'], text:['swing','wave'], items:['swing','deal'], camera:['sway','push'], says:/(?<!ชื่อ)เล่น(?!งาน)|สนุก|เต้นรำ|แกว่ง|โยก|ร้องเพลง|เกม|หัวเราะ(?!เยาะ)|ขำ|ตลก|\bplay|\bdanc|\bgames?\b|\blaugh|\bfunny|\bjok(e|es|ing)/gi},
  cheer:   {th:'ดีใจ ฉลอง', enter:['curtain','bands'], text:['burst','grow'], items:['burst','grow'], camera:['push','up'], says:/ดีใจ|ฉลอง|เชียร์|ปรบมือ|โห่ร้อง|ชนะ|(?<!ไม่)สำเร็จ(?!รูป)|ภูมิใจ|ถึงยอด|\bcheer|\bcelebrat|\bwin(s|ning)?\b|\bvictor|\bsuccess|\bproud|\bhooray/gi},
  show:    {th:'เผย เฉลย', enter:['curtain','page'], text:['reveal','burst'], items:['unfold','rise'], camera:['pull','push'], says:/เผย|เฉลย|กาง(?!เกง|เขน)|ชี้(?!แจง|ขาด)|เปิด(?:ฝา|กล่อง|ให้เห็น)|(?:ฝา|กล่อง)\S{0,6}เปิด|แกะ(?=กล่อง|ห่อ|ซอง|ของ|ออก)|โชว์|โผล่|ที่แท้|ความจริง(?!ใจ|จัง)|\breveal|\bunveil|\bopen(s|ing)? the|\bunbox|\bdiscover|\buncover|\bappear/gi},
  give:    {th:'ยื่นให้ ซื้อขาย', enter:['pan','turn'], text:['slide','swing'], items:['deal','slide'], camera:['right','push'], says:/ยื่น(?!ออก|ฟ้อง)|ส่ง(?=ให้|มอบ|ต่อ|ถึง|ธง|เงิน|งาน|ของ|จดหมาย|พัสดุ)|โอนเงิน|ต่อรอง|แลกเปลี่ยน|มอบ|ของขวัญ|ซื้อ|จ่าย|(?<!ยอด)ขาย(?!หน้า)|\bgiv(e|es|ing)\b|\bhand(s|ing)? (over|him|her|them|it)|\bgift|\boffer|\bdeliver|\bbuy|\bpay(s|ing)?\b|\bsell/gi},
  grow:    {th:'เติบโต เพิ่มขึ้น', enter:['lens','climb'], text:['grow','rise'], items:['grow','climb'], camera:['pull','up'], says:/เติบโต|โตขึ้น|เพิ่มขึ้น|พุ่งขึ้น|สูงขึ้น|ขยาย|ทะยาน|งอก|แตกหน่อ|แตกใบ|ปลูก(?!ฝัง)|\bgrow|\bincreas|\bexpand|\bbigger|\bsprout/gi},
  fear:    {th:'กลัว ระวังภัย', enter:['blink','glitch'], text:['shiver','reveal'], items:['shiver','sink'], camera:['hand','crash'], says:/กลัว|ซ่อน|หลบ|แอบ|ผี(?!เสื้อ)|มืด|ระทึก|แตกตื่น|ขาสั่น|ไฟดับ|(?<!ปลอด)อันตราย|เสี่ยง|\bfear|\bscar(ed|y)|\bhid(e|es|ing)\b|\bdark|\bghost|\bdanger|\bthreat|\bcreep/gi},
  sad:     {th:'เศร้า เสียใจ', enter:['ripple','melt'], text:['sink','melt'], items:['sink','drift'], camera:['down','sway'], says:/เศร้า|ร้องไห้|เสียใจ|ผิดหวัง|สิ้นหวัง|ไม่สำเร็จ|หัวเราะเยาะ|งานศพ|น้ำตา(?!ล)|เหงา|\bsad\b|\bcr(y|ies|ying)\b|\btears\b|\blonel|\bgrief|\bregret/gi},
  think:   {th:'คิด ตัดสินใจ', enter:['bubble','dissolve'], text:['type','unfold'], items:['flip','unfold'], camera:['push','still'], says:/(?<!กว่าที่|กว่า)คิด(?!ถึง|เงิน|เลข|ค้น)|ไตร่ตรอง|ลังเล|ตัดสินใจ|วางแผน|เลือก(?!ตั้ง)|ทาย(?!าท)|\bthink|\bponder|\bdecid|\bchoos|\bguess|\bhesitat/gi},
  tell:    {th:'เล่าเรื่อง', enter:['cut','pan','iris'], text:['slide','pop','rise'], items:['slide','pop','deal'], camera:['push','still','right'], says:/(?!)/g},
} satisfies Record<string,Verb>;
export type VerbName = keyof typeof VERBS;
export const VERB_NAMES = Object.keys(VERBS) as VerbName[];
export const isVerb = (name:unknown): name is VerbName => typeof name==='string' && Object.hasOwn(VERBS,name);

export type SceneMotion = {verb:VerbName; enter:Cut; text:Move; items:Move; camera:Camera};
const PARTS = {enter:CUTS,text:MOVES,items:MOVES,camera:CAMERAS} as const;
type Part = keyof typeof PARTS;
/** Cuts, words and cameras that shout. Two of them in a row tire the viewer, so after one the verb takes a quieter choice; only a wish of the
 * drawing brain comes before that. */
export const LOUD = new Set<string>(['quake','flash','shatter','glitch','spin','burn','tear','whip','slam','smash','burst','crash','shake']);
// Only for a scene whose words name no movement at all.
const BY_BEAT:Record<string,VerbName> = {hook:'show',payoff:'show',cta:'talk',rehook:'turn'};

type Plan = {script?:{id:string;text?:string;beat?:string}[]; cast?:Record<string,any>[]; storyboard?:{shots?:Record<string,any>[]; creative?:{scenes?:Record<string,any>[]}}; scenes:Record<string,any>[]};
const text = (value:unknown) => typeof value==='string' ? value : '';

type Names = {all:string[]; likeActions:string[]};
/** The names in a clip. Some read like an action: the clip about somebody called ฝัน (dream) or ทะเล (sea) is not a dream in every scene. */
function namesIn(d:Plan):Names {
  const names=[...(d.cast ?? []).map(c=>c?.name),...(d.storyboard?.shots ?? []).flatMap(s=>Array.isArray(s.characters)?s.characters:[])].map(name=>text(name).trim().toLowerCase());
  const all=[...new Set(names)].filter(Boolean);
  return {all,likeActions:all.filter(name=>VERB_NAMES.some(verb=>name.match(VERBS[verb].says)))};
}

const THAI_WORDS=new Intl.Segmenter('th',{granularity:'word'});
// "หรือไม่" only asks, and in Thai a space ends the phrase: "รู้หรือไม่ นอนน้อย…" (did you know: sleeping little …) is about sleep.
const NOT=/(?:(?<!หรือ)ไม่(?:เคย|ได้|ค่อย|ยอม|กล้า|ทัน|ต้อง)?|อย่า|ห้าม|\b(?:not|never)\s*|n't\s*)$/;
/** Where the words of a verb stand in a text. Thai writes no spaces between words, so a match has to begin where a word begins ("แต่งงาน", to
 * marry, holds "งง", dizzy) and cannot end before a vowel or tone sign. What does not happen does not count: "ไม่เคยชนะ" is no victory. */
function finds(words:string, starts:Set<number>, says:RegExp) {
  return [...words.matchAll(says)].filter(x => starts.has(x.index) && !/^[\u0e30-\u0e3a\u0e47-\u0e4e]/.test(words.slice(x.index+x[0].length)) &&
    !NOT.test(words.slice(0,x.index)));
}

/** What the plan says about a scene; the action itself counts most. */
function said(d:Plan, seg:string):[string,number][] {
  const shot=d.storyboard?.shots?.find(s=>s.seg===seg), film=d.storyboard?.creative?.scenes?.find(s=>s.seg===seg);
  const list=(items:unknown)=>Array.isArray(items)?items.map(x=>text(x?.action)).join(' / '):'';
  return [[text(shot?.action),3],[list(shot?.motion_beats),2],[text(d.script?.find(s=>s.id===seg)?.text),2],
    [text(film?.transition),1],[list(film?.events),1],[text(shot?.visual),1],[text(film?.emotion),1]];
}

/** The verb of a scene from the words of its plan. Verbs that the clip already used count a little less; of two equal ones the first counts. */
function verbOf(d:Plan, seg:string, beat:string|undefined, before:VerbName[], names:Names):VerbName {
  const sources=said(d,seg).map(([said,weight])=>{
    const words=names.likeActions.reduce((rest,name)=>rest.replaceAll(name,' '),said.toLowerCase());
    const starts=new Set([...THAI_WORDS.segment(words)].map(word=>word.index));
    // No dictionary knows the nicknames: in "บอยกลัวผี" (Boy fears ghosts) it reads "ยก" (lift). Behind a name a word begins, too.
    for(const name of names.all) for(let at=words.indexOf(name);at>=0;at=words.indexOf(name,at+1)) starts.add(at+name.length);
    return {words,weight,starts};
  });
  let best:VerbName=BY_BEAT[beat || ''] ?? 'tell', score=1.5, first=Infinity;
  for(const name of VERB_NAMES) {
    let found=0, at=Infinity;
    sources.forEach(({words,weight,starts},i)=>{
      const hits=finds(words,starts,VERBS[name].says);
      found+=weight*Math.min(2,new Set(hits.map(x=>x[0])).size);
      if(hits.length) at=Math.min(at,i*1e6+hits[0].index);
    });
    const value=found-1.5*before.filter(v=>v===name).length;
    if(found && (value>score || value===score && at<first)) {best=name;score=value;first=at;}
  }
  return best;
}

/** Complete movements for every scene, in the order of the narration. A valid choice of the drawing brain is kept unless the scene before
 * moves the same way; everything else is filled in from the verb. Nothing here refuses a plan: an unknown name counts as not given.
 * The result depends on nothing but the draft itself. */
export function sceneMotions(d:Plan):Map<string,SceneMotion> {
  const order=(d.script?.length ? d.script.map(s=>s.id) : d.scenes.map(s=>s.seg)).filter(seg=>d.scenes.some(s=>s.seg===seg));
  const seed=createHash('sha256').update(JSON.stringify(d.script?.map(s=>s.text) ?? order)).digest('hex');
  const names=namesIn(d), verbs:VerbName[]=[], used:Record<Part,string[]>={enter:[],text:[],items:[],camera:[]}, result=new Map<string,SceneMotion>();
  for(const seg of order) {
    const asked=d.scenes.find(s=>s.seg===seg)?.motion, wish:Record<string,unknown>=asked && typeof asked==='object' ? asked : {};
    const verb=isVerb(wish.verb) ? wish.verb : verbOf(d,seg,d.script?.find(s=>s.id===seg)?.beat,verbs,names);
    const pick=(part:Part):string=>{
      const last=used[part].at(-1), names:readonly string[]=PARTS[part], own=wish[part];
      if(typeof own==='string' && names.includes(own) && own!==last) return own;
      const cost=(name:string,i:number)=>(name===last?100:0)+3*used[part].filter(x=>x===name).length+(last && LOUD.has(last) && LOUD.has(name)?50:0)
        +i+2*parseInt(createHash('sha256').update(`${seed} ${seg} ${part} ${name}`).digest('hex').slice(0,8),16)/2**32;
      return (VERBS[verb][part] as string[]).map((name,i)=>[cost(name,i),name] as const).sort((a,b)=>a[0]-b[0])[0][1];
    };
    const motion={verb,enter:pick('enter'),text:pick('text'),items:pick('items'),camera:pick('camera')} as SceneMotion;
    verbs.push(verb); for(const part of Object.keys(PARTS) as Part[]) used[part].push(motion[part]);
    result.set(seg,motion);
  }
  return result;
}

/** The draft with the movements written into its scenes, so that the preview, the approval and the finished clip all move alike.
 * `shown` = the scenes of a preview that the owner has already looked at: then they stay exactly as they were seen. */
export function withMotion<T extends Plan>(d:T, shown?:Record<string,any>[]):T {
  const chosen=shown ? new Map(shown.map(s=>[s.seg,s.motion])) : sceneMotions(d);
  return {...d,scenes:d.scenes.map(({motion,...scene})=>chosen.get(scene.seg) ? {...scene,motion:chosen.get(scene.seg)} : scene)};
}

/** For the drawing brain. Short on purpose: the engine does the moving, the brain names the verb and lets the figures act. */
export function motionPrompt():string {
  return `## Movement — every scene moves the way its story moves
Before drawing a scene, name the ONE verb of what happens in it and return motion:{verb} in draw_scene. The engine then moves everything in the manner of that verb: the cut into the scene, the headline and subtitle words, the cards and numbers, the camera (climbing lifts picture and words, cold shivers and frosts the glass, sleep closes the eyelids, a blow shakes the frame). Verbs: ${VERB_NAMES.join(', ')}. Choose it from the narrated action, not from habit; neighbouring scenes need different verbs. enter, text, items and camera are optional, only for a deliberate effect. Never draw a scene transition, a camera shake or a moving headline yourself.
Inside the drawing, show the verb:
- Figures do what the narration says (act in c.person), timed with c.cue. Standing and waving is only for greetings.
- Wherever strength, energy, oxygen, money, time, heat, love or risk changes, let a c.meter show it at that word (bad="high" when more of it is worse). Pick the kind that fits the subject and do not repeat a kind in the clip.
- Every important prop gets its own timed movement with key(); two things in a scene never move alike.`;
}

/** What the page shows the owner beside a scene, e.g. {peak:'ปีน ไต่ขึ้น'}. Drafts from before the movements have none. */
export function motionLabels(scenes:unknown):Record<string,string> {
  return Object.fromEntries((Array.isArray(scenes)?scenes:[]).flatMap(s=>isVerb(s?.motion?.verb)?[[s.seg,VERBS[s.motion.verb as VerbName].th]]:[]));
}
