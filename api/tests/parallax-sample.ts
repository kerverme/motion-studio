import {CreativeSettings,chooseStyle} from '../src/creative.js';
import {ParallaxSettings} from '../src/parallax-board.js';
import {Storyboard} from '../src/storyboard.js';

/** Self-contained fictional story. No account data, file reads or live sources. */
export function sampleRow(){
  const writing_brain={provider:'openai',model:'gpt-6.3-astra',reasoning:'medium'};
  const scene_brain={provider:'openai',model:'gpt-6.3-astra',reasoning:'xhigh'};
  const parallax={settings:ParallaxSettings.parse({writing_brain,scene_brain,duration:30,scene_count:6,layer_count:3,resolution:'1K',max_usd:10})};
  const topic='ถ้าหมู่บ้านในหุบเขาเก็บแสงดาวไว้ได้';
  const lines=[
    ['hook','สมมติว่าหมู่บ้านนี้ เก็บแสงดาวไว้ได้','ดวงดาวเต็มท้องฟ้าเหนือหมู่บ้าน','curiosity','push','แสงดาว','effects','A single soft bell sparkle'],
    ['info','ทุกคืนก่อนนอน แสงดาวเล็กเล็กจะลอยลงมา แล้วค่อยค่อยสะสมในโคมแก้ว ที่แขวนอยู่ริมลำธาร','โคมแก้วใสอยู่เหนือสายน้ำ','calm','pan','ลำธาร','ambience','Soft running stream with crickets'],
    ['rehook','แต่แล้วคืนหนึ่ง พายุฝนก็พัดผ่านหุบเขา กิ่งไม้ไหวแรงจนโคมแก้วหลุดจากตะขอ','ฝนตก กิ่งไม้เอนไปข้างโคมแก้ว','suspense','drift','พายุฝน','ambience','Gentle sustained rain on leaves'],
    ['info','โคมใบนั้นกลิ้งลงเนิน ผ่านสะพานไม้ ก่อนจะหยุดตรงแอ่งน้ำพอดี แสงข้างในค่อยค่อยริบหรี่','สะพานข้ามแอ่งน้ำข้างโคม','suspense','tilt','กลิ้ง','effects','Short glass rattle on wet wood'],
    ['payoff','พอเมฆเปิด แสงจันทร์สะท้อนลงในน้ำ ทั้งลำธารก็สว่างขึ้น เหมือนมีทางเดินทำจากดวงดาว','แสงจันทร์ส่องลงบนทางน้ำ','wonder','pull','สว่าง','effects','A gentle ascending chime'],
    ['cta','ถ้าคุณมีโคมเก็บแสงดาวสักใบ คุณอยากแขวนไว้ที่บ้าน หรือจะแขวนไว้ให้แสงส่องทางกลับหมู่บ้าน','ทางเดินเรืองแสงกลับสู่หมู่บ้าน','calm','hold','โคม','silence','']
  ];
  const script=lines.map(([beat,text],i)=>({id:'chapter'+(i+1),text,beat}));
  const shots=lines.map(([,,visual,,camera],i)=>({
    seg:script[i].id,visual,action:'แสงดาวเปลี่ยนทิศ',camera:'Camera '+camera,characters:[]
  }));
  const scenes=lines.map(([,,visual,emotion,camera,word,decision,prompt],i)=>({
    seg:script[i].id,objective:visual,shot:'Medium tableau',camera,composition:'Light source at the upper third',
    elements:['background: indigo hills and village','subject: a drifting glass lantern','foreground: leaves at the edges'],
    emotion,location:i<3?'ริมลำธาร':'ใกล้สะพาน',characters:[],transition:i===4?'dissolve':'cut',
    events:[{at:0,action:visual},{at:.6,action:'แสงเคลื่อนตามจังหวะเรื่อง'}],
    sound:{decision,reason:'Support this moment in the story',cues:prompt?[{
      id:'chime'+i,word,occurrence:0,offset:0,action:visual,prompt,duration:decision==='effects'?2:5,gain:.2}]:[]}
  }));
  const storyboard=Storyboard.parse({story_mode:'general',script,shots,character_notes:'No recurring characters in this fictional tale.',
    creative:{
      analysis:{genre:'Fantasy',arc:'Night to dawn',tone:'Wonder',audience:'Families',hook:topic,factual_density:'Fiction',
        complexity:'Simple',characters:'None',locations:'A valley',metaphors:'Light and hope',pacing:'Gentle',
        identity:'Glass, leaves and light',brand:'Studio',budget:'Three planes per shot',capabilities:'Layered motion'},
      candidates:[{id:'firefly-pointillism',scores:{relevance:.9,storytelling:.8,emotion:.9,characters:.7,continuity:.9,feasibility:.8},
        confidence:.9,reasons:['เหมาะกับเรื่องเล่าที่มีแสงเป็นตัวเอก'],suitable:true}],
      identity:{direction:'Warm lights in a night valley',palette:['#24354A','#FFAF69'],typography:'Kanit',camera:'Slow camera',
        motion:'Lights only',characters:'No humans',locations:'Valley stream',props:'Round glass lantern',lighting:'Warm amber',transitions:'Cut on light'},scenes}
  });
  const draft={title_th:topic,angle:'นิทานสมมติ',sources:[],claims:[{text:topic,kind:'assumption',source_ids:[]}],
    captions:{facebook:topic,tiktok:topic,instagram:topic,youtube:topic,twitter:topic},research_seen:[],script:storyboard.script};
  const settings=CreativeSettings.parse({engine:'lemo',brain_mode:'linked',writing_brain,scene_brain,max_usd:10});
  const selection=chooseStyle(storyboard.creative,settings,storyboard.script);
  return {topic,model:writing_brain.model,reasoning:writing_brain.reasoning,parallax,storyboard,draft,
    creative:{engine:'lemo',settings,selection,parallax},usage:{turns:2,input_tokens:1400,output_tokens:1200}};
}
