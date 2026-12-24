// Loaded on demand by Motion Studio. DOM helpers and the owner-only API client live in ui.html.
'use strict';
window.MotionParallax=(()=>{
  const endpoint='/app/api/parallax';
  const number=new Intl.NumberFormat('th-TH',{maximumFractionDigits:2});
  const usd=value=>value==null?'ยังไม่ทราบ':clipMoney(value);
  const layerTier=n=>n<5?'Simple':n<7?'Standard':n<9?'Cinematic':'Hero Shot';
  const bands={30:[5,8],60:[10,14],90:[15,21],120:[20,28],180:[30,42]};
  const cameras={push:'ดันกล้องเข้า',pull:'ถอยเปิดภาพ',pan:'แพนแนวนอน',tilt:'ก้มเงยกล้อง',orbit:'เคลื่อนกล้องเป็นวงเล็ก',truck_left:'เลื่อนซ้าย',truck_right:'เลื่อนขวา',depth:'เคลื่อนผ่านชั้นภาพ',focus:'ย้ายจุดโฟกัส',drift:'เลื่อนช้าสร้างความลุ้น',reveal:'เผยจุดสำคัญ',shake:'สั่นเล็กน้อย',hold:'ตั้งกล้องนิ่ง'};
  const transitions={cut:'ตัดตรง',dissolve:'ละลายภาพ',fade:'เฟดภาพ',match:'เชื่อมรูปทรง',directional:'ต่อทิศทาง',motion:'ต่อการเคลื่อนไหว',depth_wipe:'กวาดตามความลึก',occlusion:'ให้ฉากหน้าบัง',push:'ดันทะลุภาพ',whip:'แพนเร็ว',flash:'แสงวาบ',iris:'เปิดวงกลม',blur:'เบลอโฟกัส',parallax:'เผยชั้นภาพ',time_jump:'ข้ามเวลา',j_cut:'เสียงนำภาพ · J-cut',l_cut:'เสียงต่อเนื่อง · L-cut'};
  const effects={none:'ปิด',smoke:'ควัน',fog:'หมอก',rain:'ฝน',snow:'หิมะ',dust:'ฝุ่น',embers:'สะเก็ดไฟ',fireflies:'หิ่งห้อย',stars:'ดวงดาว',rays:'ลำแสง',flicker:'แสงกะพริบ',water:'เงาน้ำ'};
  const motion={none:'นิ่ง',float:'ลอย',sway:'แกว่ง',drift:'เคลื่อนช้า',breathe:'ขยับตามลมหายใจ'};
  const categories={planning:'ค้นข้อมูลและเขียนบท',painting:'กำกับภาพ',references:'ภาพอ้างอิง',main:'ภาพหลัก',layers:'เลเยอร์',images:'ภาพทั้งหมด',narration:'เสียงบรรยาย',music:'ดนตรี',sfx:'เสียงเหตุการณ์',ambience:'เสียงบรรยากาศ',compute:'เรนเดอร์และประกอบคลิป',repair:'ซ่อมเฉพาะส่วน'};
  const states={NEW:'รอคิวผลิต',RUNNING:'กำลังผลิต',FAILED:'ผลิตไม่สำเร็จ',CANCELLED:'ยกเลิกแล้ว',READY_TO_POST:'พร้อมให้ตรวจคลิป',RECONCILIATION:'ต้องตรวจผลคำขอเดิม',RATE_LIMITED:'รอโควตาผู้ให้บริการ'};
  const live=job=>['NEW','RUNNING'].includes(job?.status);
  const label=(name,input)=>h('label',{class:'control-label'},name,input);
  const option=(value,name,disabled=false)=>h('option',{value,disabled},name);
  const choices=(label,items,value)=>{const s=h('select',{class:'field','aria-label':label},items);s.value=String(value);return s;};
  const fromMap=(names,keys=Object.keys(names))=>keys.map(id=>option(id,names[id]||id));
  const check=(name,checked=true)=>h('input',{type:'checkbox','aria-label':name,checked});
  const toggle=(input,text)=>h('label',{class:'check'},input,h('span',{},text));
  const group=(...parts)=>h('div',{class:'px-grid'},...parts);
  const flow=(...parts)=>h('div',{class:'px-flow'},...parts);
  const hint=text=>h('div',{class:'sub'},text);
  const badge=text=>h('span',{class:'px-badge'},text);
  const button=(name,fn,kind='')=>h('button',{type:'button',class:'btn '+kind,on:{click:fn}},name);
  const request=(url,payload)=>api(url,{method:'POST',body:JSON.stringify(payload)});
  const safeAsset=url=>typeof url==='string'&&/^\/app\/api\/parallax\/[a-f\d-]{36}\/asset\/\d{1,18}$/i.test(url);
  const canVisit=url=>{try{return new URL(url).protocol==='https:';}catch{return false;}};

  async function configure(){
    const caps=await api(endpoint,{cache:'no-store'});
    if(!caps?.enabled)throw Error(caps?.reason||'ยังไม่เปิดโหมด Parallax');
    const duration=choices('ความยาวเป้าหมาย',Object.keys(bands).map(n=>option(n,n+' วินาที')),60);
    const sceneCount=choices('จำนวนฉาก',[],'auto');
    const layers=choices('จำนวนเลเยอร์ต่อฉาก',[option('auto','อัตโนมัติ · 3–12 เลเยอร์'),...Array.from({length:10},(_,i)=>option(i+3,(i+3)+' เลเยอร์ · '+layerTier(i+3)))],'auto');
    const style=choices('สไตล์ภาพ Parallax',caps.styles.map(s=>option(s.id,s.name)),'cinematic');
    const custom=h('textarea',{class:'field',maxlength:1000,rows:3,'aria-label':'แนวภาพที่ต้องการ',placeholder:'เช่น สีน้ำโทนเย็น มีหมอกบางและแสงอาทิตย์ยามเช้า'});
    const customBox=label('แนวภาพที่ต้องการ',custom);
    const quality=choices('ความละเอียดภาพต้นฉบับ',[option('1K','1K · ประหยัด'),option('2K','2K · มาตรฐาน')],'2K');
    const intensity=choices('ระดับการเคลื่อนไหว',fromMap({low:'เบา',medium:'ปานกลาง',high:'ชัดเจน'}),'medium');
    const camera=choices('การเคลื่อนกล้อง',[option('auto','ตามเนื้อเรื่อง'),...fromMap(cameras,caps.cameras)],'auto');
    const fps=choices('เฟรมต่อวินาที',[option(30,'30 fps'),...(caps.fps60?[option(60,'60 fps')]:[])],30);
    const subtitles=choices('คำบรรยายบนภาพ',fromMap({word:'เน้นคำตามเสียง',phrase:'แบ่งตามวลี',off:'ปิด'}),'word');
    const voice=h('input',{class:'field',type:'text',maxlength:100,placeholder:'ใช้เสียงประจำช่อง','aria-label':'ElevenLabs Voice ID'});
    const consistency=check('รักษาตัวละครข้ามฉาก'),air=check('บรรยากาศตามฉาก'),cuts=check('เปลี่ยนฉากตามเรื่อง'),music=check('ดนตรีประกอบ'),sfx=check('เสียงประกอบ');
    const planning=check('อนุมัติเฉพาะการค้นและเขียนบท',false);
    const file=h('input',{type:'file',accept:'image/png,image/jpeg','aria-label':'อัปโหลดภาพอ้างอิง'});
    const status=h('span',{role:'status'}),preview=h('div',{class:'px-ref'});
    let reference,uploading=false;
    const clear=()=>{file.value='';reference=undefined;status.textContent='';put(preview);};
    file.addEventListener('change',async()=>{
      const img=file.files[0];
      if(!img||uploading)return;
      reference=undefined;put(preview);file.disabled=uploading=true;
      try{
        if(!['image/png','image/jpeg'].includes(img.type)||img.size>4194304)throw Error('ใช้ไฟล์ PNG หรือ JPEG ขนาดไม่เกิน 4 MB');
        status.textContent='กำลังตรวจและเก็บภาพ…';
        const data_url=await new Promise((ok,fail)=>{
          const reader=new FileReader();
          reader.onload=()=>ok(reader.result);reader.onerror=()=>fail(Error('อ่านไฟล์ไม่ได้'));reader.readAsDataURL(img);
        });
        const result=await request(endpoint+'/reference',{data_url});
        if(!/^[a-f0-9]{64}$/.test(result?.sha256))throw Error('ตรวจภาพอ้างอิงไม่ได้');
        reference=result.sha256;
        status.textContent='แนบภาพอ้างอิงแล้ว';
        put(preview,h('img',{alt:'ภาพอ้างอิง',src:data_url}),button('นำภาพออก',clear,'quiet'));
      }catch(e){clear();status.textContent=e.message;}
      finally{file.disabled=uploading=false;}
    });
    const metrics=h('div',{class:'px-metrics','aria-live':'polite'});
    function options(){
      const [min,max]=bands[duration.value];
      put(sceneCount,option('auto','อัตโนมัติ · '+min+'–'+max+' ฉาก'),
        Array.from({length:max-min+1},(_,i)=>option(i+min,(i+min)+' ฉาก')));
    }
    function describe(){
      customBox.hidden=style.value!=='custom';
      const n=Number(sceneCount.value)||Number(duration.value)/5,k=Number(layers.value)||4;
      put(metrics,h('strong',{},n+' ฉาก · '+n*k+' เลเยอร์'),
        layers.value==='auto'?hint('ตัวอย่างที่ 4 ชั้นต่อฉาก · AI เลือกตามความลึกของฉากจริง 3–8 ชั้น และเลือก 9–12 ชั้นสำหรับฉากสำคัญที่ซับซ้อน'):null,
        k>6?hint('แยกทีละชั้นเมื่อเกิน 6 เลเยอร์ จำนวนคำขอและเวลาผลิตจะเพิ่มขึ้น'):null,
        hint('คาดว่าจะสร้างภาพหลัก '+n+' ภาพ รวมประมาณ '+n*(k+1)+' ภาพก่อนนับภาพอ้างอิงและงานซ่อม'),
        badge('1080 × 1920 · '+fps.value+' fps'),
        caps.imageCaps?.[quality.value]?hint('กันวงเงินเฉพาะภาพประมาณ '+usd(n*(k+1)*caps.imageCaps[quality.value])+' · ยังไม่รวมการกำกับภาพและเสียง'):
          hint('ยังไม่ยืนยันราคา '+quality.value+' · รอตรวจใบราคาก่อนผลิตภาพและเสียง'));
    }
    duration.addEventListener('change',options);
    for(const input of [duration,sceneCount,layers,style,fps,quality])input.addEventListener('change',describe);
    options();describe();
    const node=flow(
      h('div',{class:'px-banner'},h('div',{},h('strong',{},'Parallax 2.5D'),hint('วางสตอรีบอร์ดด้วยสมองเขียนบท แล้วแยกภาพเป็นชั้นเพื่อสร้างความลึก')),
        badge('Nano Banana 3')),
      h('a',{href:'/app#parallax-trial',target:'_blank',rel:'noopener',class:'btn'},'ดูการทดสอบภาพและเสียงส่วนตัว'),
      caps.production?null:h('div',{class:'px-warning',role:'status'},h('b',{},'ยังผลิตภาพไม่ได้ · '),caps.reason||'กำลังรอยืนยันโมเดลและราคา',' วางแผนและตรวจบทได้ก่อน'),
      group(label('สไตล์ภาพ',style),label('ความยาวเป้าหมาย',duration)),customBox,
      group(label('จำนวนฉาก',sceneCount),label('เลเยอร์ต่อฉาก',layers)),metrics,
      h('details',{class:'px-section'},h('summary',{},'ภาพอ้างอิงและการตั้งค่าขั้นสูง'),
        flow(label('ภาพอ้างอิงสไตล์ · PNG หรือ JPEG ไม่เกิน 4 MB และ 5 ล้านพิกเซล',file),status,preview,
          group(label('ภาพต้นฉบับ',quality),label('วิดีโอ',fps),label('กล้อง',camera),label('การเคลื่อนไหว',intensity),
            label('คำบรรยาย',subtitles),label('ElevenLabs Voice ID',voice)),
          group(toggle(consistency,'รักษาตัวละครข้ามฉาก'),toggle(air,'เพิ่มบรรยากาศตามฉาก'),toggle(cuts,'เปลี่ยนฉากตามเรื่อง'),toggle(music,'ดนตรีประกอบ'),toggle(sfx,'เสียงเหตุการณ์และบรรยากาศ')))),
      toggle(planning,'อนุมัติเฉพาะการค้นข้อมูล เขียนบท และวางสตอรีบอร์ด มีค่าใช้จ่ายตามการใช้งาน แยกจากงบผลิต'));
    node.classList.add('px-panel');
    function value(creative){
      if(uploading)throw Error('รออัปโหลดภาพอ้างอิงให้เสร็จก่อน');
      if(style.value==='custom'&&!custom.value.trim()&&!reference)throw Error('ระบุแนวภาพหรือแนบรูปอ้างอิงสำหรับสไตล์ที่กำหนดเอง');
      const voice_id=voice.value.trim()||undefined;
      if(voice_id&&!/^[a-zA-Z0-9_-]{5,100}$/.test(voice_id))throw Error('ตรวจสอบ ElevenLabs Voice ID');
      if(!(creative.max_usd>0&&creative.max_usd<=1000))throw Error('กรุณาระบุงบผลิตสูงสุดไม่เกิน 1,000 USD');
      if(!planning.checked){planning.focus();throw Error('กรุณาอนุมัติการค้นและเขียนบทก่อนเริ่มร่าง');}
      const count=el=>el.value==='auto'?'auto':Number(el.value);
      return {duration:+duration.value,scene_count:count(sceneCount),layer_count:count(layers),style:style.value,
        custom_style:style.value==='custom'?custom.value.trim():'',resolution:quality.value,intensity:intensity.value,camera:camera.value,
        reference,consistency:consistency.checked,atmosphere:air.checked,transitions:cuts.checked,music:music.checked,sfx:sfx.checked,
        subtitles:subtitles.value,fps:+fps.value,scene_brain:creative.scene_brain,writing_brain:creative.writing_brain,
        voice_id,voice_model:creative.tts_model,max_usd:creative.max_usd};
    }
    return {node,value};
  }

  // Never derive money from an unverified price or count.
  function sceneEstimate(quote,scene){
    const estimate=quote?.estimated_usd==null?null:quote?.scene_usd?.[scene.id];
    return estimate==null?'ดูใบราคา':'วงเงิน '+usd(estimate);
  }
  // The smallest whole-dollar ceiling that covers this plan, when the board allows it.
  const neededCap=quote=>quote?.required_usd!=null&&quote.required_usd>quote.max_usd&&Math.ceil(quote.required_usd)<=1000?Math.ceil(quote.required_usd):null;
  function quoteView(quote,usage,costs,raise){
    const need=raise?neededCap(quote):null;
    const units={painting:'คำขอ',references:'ภาพ',main:'ภาพ',layers:'ภาพ',repair:'ภาพ',narration:'ตัวอักษร',sfx:'วินาที',music:'วินาที',ambience:'วินาที'};
    const u=usage||{};
    const tokens=(u.input_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0);
    return h('section',{class:'px-section px-flow','aria-label':'ใบราคาผลิต'},
      h('div',{class:'px-split'},h('b',{},'ใบราคาผลิต'),badge('เพดาน '+usd(quote.max_usd))),
      costs?hint('ค่าเตรียมบทและค่าเครื่องเรนเดอร์อยู่นอกวงเงินอนุมัติด้านล่าง'):hint('การค้นและเขียนบทคิดแยก · '+usd(quote.planning_usd)+(u.turns?' · '+u.turns+' รอบ · โทเค็นเข้า '+fmtN(tokens)+' ออก '+fmtN(u.output_tokens):'')),
      costs?null:hint('ค่าเครื่องเรนเดอร์โดยประมาณ คิดแยก · '+usd(quote.compute_usd)),
      quote.output_images==null?null:hint('ภาพใหม่ '+quote.output_images+' ภาพ · '+quote.resolution+
        (quote.unit_image_usd!=null?' · ราคาพื้นฐานต่อภาพ '+usd(quote.unit_image_usd):'')+' · วงเงินด้านล่างเผื่อค่าประมวลผลแล้ว'),
      h('table',{class:'px-table'},h('thead',{},h('tr',{},['รายการ','จำนวน','วงเงินสูงสุด'].map(t=>h('th',{scope:'col'},t)))),
        h('tbody',{},quote.items.map(row=>h('tr',{},h('th',{scope:'row'},categories[row.category]||row.category,row.model?hint(row.model):null),
          h('td',{},number.format(row.units),units[row.category]?hint(units[row.category]):null,row.reused?hint('ใช้ซ้ำ '+number.format(row.reused)):null),h('td',{},usd(row.usd))))),
        h('tfoot',{},h('tr',{},h('th',{colspan:2,scope:'row'},'วงเงินเพิ่มรอบนี้'),h('td',{},usd(quote.estimated_usd))))),
      hint('ยอดที่ใช้หรือจองไว้ก่อนหน้านี้ '+usd(quote.previous_usd)+' นับรวมในเพดานทั้งหมด'),
      need?h('div',{class:'px-warning px-budget px-flow'},h('div',{},quote.reason),
        button('ปรับเพดานเป็น '+clipMoney(need).split(' · ')[0]+' แล้วขอราคาใหม่',()=>raise(need),'primary')):
      quote.reason?h('div',{class:'px-warning'},quote.reason):null);
  }
  function progress(job,board){
    const value=Math.min(1,Math.max(0,Number(job.progress)||0));
    const current=String(job.stage||'').toLowerCase();
    const counts=job.counts||{};
    const blocked=['FAILED','RECONCILIATION'].includes(job.status);
    return h('section',{class:'px-section px-flow','aria-label':'ความคืบหน้างาน'},
      h('div',{class:'px-split',role:'status'},h('strong',{},states[job.status]||job.status),badge(Math.floor(value*100)+'%')),
      h('progress',{class:'px-progress',max:1,value,'aria-label':'ความคืบหน้าการผลิต'}),
      h('div',{},[parallaxStage[current]||job.stage,job.scene_id?'ฉาก '+job.scene_id:''].filter(Boolean).join(' · ')),
      job.error?h('div',{class:blocked?'err':'sub',role:'alert'},job.error):null,
      job.retry_after?hint('รอส่งคำขออีกครั้งหลัง '+new Date(job.retry_after).toLocaleString('th-TH')):null,
      job.status==='RECONCILIATION'?hint('ยังยืนยันยอดหรือไฟล์เดิมไม่ได้ ระบบหยุดส่งคำขอซ้ำจนกว่าจะตรวจสอบแล้ว'):null,
      group(h('div',{class:'px-step'},h('span',{},'บทพากย์'),h('b',{class:'px-ok'},'พร้อมแล้ว')),
        h('div',{class:'px-step'},h('span',{},'สตอรีบอร์ด'),h('b',{class:'px-ok'},board.scenes.length+' ฉาก')),
        Object.entries(counts).map(([key,c])=>h('div',{class:'px-step'},
        h('span',{},parallaxStage[key]||key),h('b',{class:c.total>0&&c.done===c.total?'px-ok':''},c.done+' / '+c.total)))),
      hint('อนุมัติ '+usd(job.max_usd)+' · จองแล้ว '+usd(job.reserved_usd)+' · ยอดเรียกเก็บจริง '+usd(job.actual_usd)),
      canVisit(job.folder_url)?h('a',{class:'btn primary',rel:'noopener noreferrer',target:'_blank',href:job.folder_url},'เปิดไฟล์ที่ส่งมอบ ↗'):null);
  }

  function assetStrip(scene,job){
    const assets=(job?.assets||[]).filter(a=>a.scene_id===scene.id&&safeAsset(a.url));
    if(!assets.length)return null;
    return h('div',{class:'px-assets'},assets.map(a=>{
      const name=a.failed?'ภาพซ้อนที่ไม่ผ่าน':({main:'ภาพหลัก',preview:'ภาพซ้อนเลเยอร์',composite:'ภาพซ้อนเลเยอร์',first:'ต้นฉาก',middle:'กลางฉาก',last:'ท้ายฉาก'})[a.kind]||a.kind;
      return h('a',{href:a.url,target:'_blank',rel:'noopener noreferrer'},
        h('img',{loading:'lazy',src:a.url,alt:name+' · '+scene.id}),name);
    }));
  }
  function sceneEditor(scene,index,ctx){
    const {board,job,assets,quote,editable,repair}=ctx;
    const settings=board.settings;
    const field=(object,key,title,rows,maxlength,impact)=>{
      const el=h('textarea',{class:'field',rows,maxlength,disabled:!editable,'aria-label':title+' '+scene.id});
      el.value=object[key]||'';
      el.oninput=()=>{object[key]=el.value;change(impact);};
      return label(title,el);
    };
    const select=(object,key,title,map,impact)=>{
      const el=choices(title+' '+scene.id,fromMap(map),object[key]);
      el.disabled=!editable;
      el.onchange=()=>{object[key]=el.value;change(impact);};
      return label(title,el);
    };
    const names=(scene.references||[]).map(id=>board.characters.find(c=>c.id===id)?.name||'ภาพสไตล์ที่แนบ');
    const imageImpact='ตรวจภาพและเลเยอร์ของฉากนี้ใหม่';
    const motionImpact='จัดการเคลื่อนไหวและประกอบใหม่โดยใช้ไฟล์ภาพเดิมเมื่อข้อมูลตรงกัน';
    const voiceImpact='โปรดตรวจข้อเท็จจริงกับแหล่งข้อมูลอีกครั้ง การแก้บทส่งผลต่อภาพ เสียงของฉากนี้ และจังหวะคำบรรยาย';
    const fxImpact='ตรวจเสียงประกอบและการมิกซ์ใหม่';
    const audioRows=settings.sfx?[field(scene,'sfx','เสียงเหตุการณ์',2,1200,fxImpact),field(scene,'ambience','เสียงบรรยากาศ',2,1200,fxImpact)]:[];
    const impact=h('p',{class:'px-change',role:'status',hidden:true});
    const cameraLabel=badge(cameras[scene.camera]),transitionLabel=badge(transitions[scene.transition]);
    function change(message){
      cameraLabel.textContent=cameras[scene.camera];
      transitionLabel.textContent=transitions[scene.transition];
      impact.hidden=false;impact.textContent=message;
      ctx.dirty();
    }
    const beats={hook:'เปิดเรื่อง',context:'ปูพื้น',curiosity:'ชวนสงสัย',development:'เดินเรื่อง',escalation:'เร่งจังหวะ',reveal:'เฉลย',climax:'จุดสูงสุด',resolution:'คลี่คลาย',cta:'ชวนคิดต่อ'};
    const overlay=choices('รูปแบบข้อความ '+scene.id,fromMap({title:'หัวเรื่อง',fact:'ข้อเท็จจริง',label:'ป้ายกำกับ'}),scene.overlay?.kind||'title');
    const caption=h('input',{class:'field','aria-label':'ข้อความบนภาพ '+scene.id,placeholder:'เว้นว่างเพื่อปิด',maxlength:64,value:scene.overlay?.text||''});
    const occurrence=h('input',{class:'field','aria-label':'จังหวะคำครั้งที่ '+scene.id,type:'number',min:1,max:21,value:1+(scene.keyword_occurrence||0)});
    overlay.disabled=caption.disabled=occurrence.disabled=!editable;
    occurrence.oninput=()=>{scene.keyword_occurrence=Number(occurrence.value)-1;change(motionImpact);};
    caption.oninput=overlay.onchange=()=>{
      if(caption.value.trim())scene.overlay={kind:overlay.value,text:caption.value.trim()};
      else delete scene.overlay;
      change('แก้ข้อความตอนประกอบคลิป โปรดตรวจคำและข้อเท็จจริงก่อนอนุมัติ');
    };
    const actions=[];
    // Layer QA names the layer with most of the change: "most in l3 62%".
    const blamed=job?.scene_id===scene.id&&/^visual_qa\b/.test(job.error||'')?/ most in (l\d+) (\d+%)/.exec(job.error):null;
    const blamedAt=blamed?scene.layers.findIndex(l=>l.id===blamed[1]):-1;
    const suspect=blamedAt<0?null:{id:blamed[1],index:blamedAt,share:blamed[2]};
    if(repair){
      const asset=choices('ส่วนที่ต้องซ่อม '+scene.id,[option('render','เรนเดอร์จากภาพเดิม'),option('audio','เสียงพากย์'),option('main','ภาพหลักและเลเยอร์'),
        option('paint','กำกับภาพใหม่ทั้งฉาก'),
        ...(scene.sfx?[option('sfx','เสียงประกอบ')]:[]),...(scene.ambience?[option('ambience','เสียงบรรยากาศ')]:[]),
        ...(board.settings.music?[option('music','เพลงทั้งเรื่อง')]:[]),
        ...scene.characters.map(k=>option('reference:'+k,'ต้นแบบตัวละคร '+k+' และฉากที่ใช้')),
        ...scene.layers.map((l,i)=>option(l.id,'เลเยอร์ '+(i+1)))],suspect?suspect.id:'render');
      if(suspect)actions.push(h('div',{class:'px-warning'},'ภาพซ้อนไม่ตรงภาพหลัก ส่วนที่ต่างอยู่ใน'+
        (suspect.index?'เลเยอร์ '+(suspect.index+1):'พื้นหลัง (เลเยอร์ 1) หรือวัตถุที่ไม่มีอยู่ในเลเยอร์ใดเลย')+' มากที่สุด '+suspect.share+
        ' เทียบภาพหลักกับภาพซ้อนที่ไม่ผ่านด้านบน แล้วตรวจราคาซ่อมส่วนนี้ก่อน'));
      actions.push(h('div',{class:'px-actions'},asset,button('ตรวจราคาซ่อม',()=>repair(scene.id,asset.value))));
    }
    const marked=job?.scene_id===scene.id;
    const layerBadge=badge(''),layersBox=flow();
    const planeCount=choices('จำนวนเลเยอร์ '+scene.id,
      Array.from({length:10},(_,i)=>option(i+3,(i+3)+' เลเยอร์ · '+layerTier(i+3))),scene.layers.length);
    const renderLayers=()=>{
      layerBadge.textContent=layerTier(scene.layers.length)+' · '+scene.layers.length+' เลเยอร์';
      put(layersBox,...scene.layers.map((l,i)=>group(
        field(l,'description','เลเยอร์ '+(i+1)+(i?' · โปร่งใส':' · ฉากหลังทึบ'),2,1200,imageImpact),
        i?select(l,'motion','การขยับเลเยอร์ '+(i+1),motion,motionImpact):hint('เรียงจากไกลไปใกล้'))));
    };
    renderLayers();
    // Keep the original plate and foreground. Removed planes remain editable until the owner saves.
    const spare=[];
    planeCount.onchange=()=>{
      const layers=scene.layers,target=Number(planeCount.value);
      while(layers.length>target)spare.push(...layers.splice(layers.length-2,1));
      while(layers.length<target)layers.splice(layers.length-1,0,spare.pop()||{
        description:'',anchor:[.5,.5],scale:1,alpha:'rgba',motion:'none',blur:0,safe_bound:.02});
      layers.forEach((l,j)=>Object.assign(l,{id:'l'+(j+1),order:j+1,z:target-j}));
      renderLayers();
      change('ตรวจคำสั่งภาพและระบุวัตถุของทุกชั้นที่เพิ่ม แยกวัตถุทั้งชิ้นจากไกลไปใกล้ แล้วขอราคาใหม่');
      ctx.countLayers();
    };
    const card=h('article',{class:'px-scene'+(marked?' px-current':''),'data-scene':scene.id,'aria-label':'ฉาก '+(index+1)},
      h('div',{class:'px-split'},h('strong',{},'ฉาก '+(index+1)+' · '+(beats[scene.beat]||scene.beat)),
        badge(number.format(scene.start)+'–'+number.format(scene.end)+' วิ · '+number.format(scene.duration)+' วิ')),
      marked?hint(states[job.status]||job.status):null,
      assetStrip(scene,assets),
      field(scene,'text','บทพากย์',2,500,voiceImpact),impact,
      h('div',{class:'px-data'},layerBadge,cameraLabel,transitionLabel),
      hint('ภาพอ้างอิง · '+(names.join(' · ')||'ไม่มี')+' · '+sceneEstimate(quote,scene)),
      h('details',{'data-detail':'visual'},h('summary',{},'ภาพ กล้อง และเลเยอร์'),
        flow(hint(scene.visual),field(scene,'prompt','คำสั่งสร้างภาพ',5,4000,imageImpact),
          group(select(scene,'camera','กล้อง',cameras,motionImpact),
            settings.transitions&&index<board.scenes.length-1?select(scene,'transition','เปลี่ยนไปฉากถัดไป',transitions,motionImpact):null,
            settings.atmosphere?select(scene,'effect','บรรยากาศ',effects,motionImpact):null),
          editable&&settings.layer_count==='auto'?label('จำนวนเลเยอร์เฉพาะฉากนี้',planeCount):null,layersBox)),
      h('details',{'data-detail':'sound'},h('summary',{},'จังหวะคำ ข้อความ และเสียง'),
        flow(group(field(scene,'keyword','คำสำคัญในบท',1,100,motionImpact),label('ใช้คำนี้ครั้งที่',occurrence)),
          group(label('ข้อความบนภาพ',caption),label('รูปแบบข้อความ',overlay)),...audioRows,
          settings.music?field(scene,'music','แนวดนตรี',2,1200,fxImpact):null)),
      ...actions);
    return card;
  }

  async function review(body,draft,titleEl){
    const path=endpoint+'/'+encodeURIComponent(draft.id);
    const panel=body.closest('.drawer')||body;
    const content=flow(),notice=h('div',{class:'px-notice',role:'alert'});
    const shell=flow(notice,content);
    shell.classList.add('px-panel','px-review');
    put(body,shell);put(content,hint('กำลังตรวจสตอรีบอร์ดและใบราคา…'));
    let busy=false,timer,edited=false,last;
    const retry=button('ตรวจสถานะอีกครั้ง',()=>run('refresh'));
    function next(){
      clearTimeout(timer);
      if(live(last?.job)&&shell.isConnected)timer=setTimeout(()=>run('poll'),4000);
    }
    async function run(action='refresh',data={}){
      if(!shell.isConnected||action==='poll'&&(edited||!live(last?.job)))return;
      if(busy){
        if(action!=='poll')toast('กำลังตรวจสถานะล่าสุด โปรดรอสักครู่');
        return;
      }
      const read=action==='initial'||action==='refresh'||action==='poll';
      if(edited&&action!=='save'&&(!read||!confirm('ละทิ้งการแก้ไขที่ยังไม่บันทึกแล้วเปิดข้อมูลล่าสุดหรือไม่')))return;
      if(action==='cancel'&&!confirm('ยกเลิกงานนี้หรือไม่ คำขอที่เริ่มไปแล้วอาจมีค่าใช้จ่าย'))return;
      if(action==='resume'&&!confirm('ทำงานต่อภายในวงเงินเดิมหรือไม่ ระบบจะตรวจผลที่บันทึกไว้ก่อน'))return;
      clearTimeout(timer);busy=true;
      if(action!=='poll'){
        content.inert=true;put(notice,read?'กำลังตรวจสถานะ…':'กำลังบันทึก…');
      }
      try{
        const state=read?await api(path,{cache:'no-store'}):await request(path+'/'+action,data);
        if(!shell.isConnected)return;
        if(!state?.board?.scenes||!state.revision)throw Error('ไม่พบสตอรีบอร์ดที่ยืนยันได้');
        put(notice);
        if(action!=='poll'||JSON.stringify(state.job)!==JSON.stringify(last?.job)||state.revision!==last?.revision){
          edited=false;
          draw(state);
          last=state;
        }
        if(!read){
          toast(({approve:'บันทึกใบอนุมัติแล้ว',save:'บันทึกแล้ว โปรดตรวจใบราคาใหม่',repair:'ตรวจใบราคาซ่อมก่อนอนุมัติ',cancel:'ยกเลิกงานแล้ว',resume:'รับคำขอทำต่อแล้ว',settle:'ปิดคำขอเดิมแล้ว โปรดตรวจใบราคาใหม่'})[action]);
          refreshDraftRows().catch(()=>{});
        }else if(action==='refresh')toast('ตรวจสถานะล่าสุดแล้ว');
      }catch(e){
        if(!shell.isConnected)return;
        if(!last)put(content);
        if(!read&&['approve','cancel','resume','repair','settle'].includes(action)){
          // The POST response may have been lost after commit. A fresh GET must
          // establish the persisted state before any further billable action.
          content.querySelectorAll('button,input,select,textarea').forEach(n=>n.disabled=true);
          last=null;
        }
        put(notice,h('div',{},e.message||'ตรวจสถานะไม่ได้'),e.body?.problems?.length?hint(e.body.problems.join(' · ')):null,retry);
        if(action!=='poll')notice.scrollIntoView({block:'center'});
      }finally{busy=false;content.inert=false;next();}
    }

    function settleBox(call,job){
      const [kind,scene,layer]=String(call.item||'').split(':');
      const name=[({main:'ภาพหลัก',layer:'เลเยอร์',pack:'แยกเลเยอร์',reference:'ภาพอ้างอิงตัวละคร',paint:'สมองวาดฉาก',
        audio:'เสียงพากย์',sfx:'เสียงเหตุการณ์',ambience:'เสียงบรรยากาศ',music:'ดนตรี'})[kind]||kind,
        kind==='reference'?scene:scene?'ฉาก '+scene:'',layer].filter(Boolean).join(' · ');
      const tick=h('input',{type:'checkbox','aria-label':'ยอมรับยอดคำขอเดิม '+name});
      const close=button('ปิดคำขอเดิมและขอใบราคาใหม่',()=>{
        if(tick.checked&&!busy)run('settle',{job_id:job.id,call_id:call.id,confirm:true});
      },'danger');
      close.disabled=true;
      tick.onchange=()=>{close.disabled=!tick.checked;};
      return h('div',{class:'px-warning px-flow px-settle'},
        h('div',{},h('b',{},name),' · ผู้ให้บริการอาจสร้างและคิดเงินแล้ว แต่ระบบรับไฟล์ไม่ได้'+(call.error?' ('+call.error+')':'')),
        h('label',{class:'check px-consent'},tick,h('span',{},h('b',{},'ยังไม่ได้ปิดคำขอเดิม · '),
          'ฉันยอมรับให้นับคำขอนี้เป็นค่าใช้จ่ายเต็มยอดที่จองไว้ '+usd(call.reserved_usd)+' และสร้างชิ้นนี้ใหม่ในใบราคาถัดไป')),
        close,
        hint('ยอดจริงดูได้ในหน้าการใช้งานของ Google AI Studio ระบบนับยอดสูงสุดไว้ก่อนเพื่อไม่ให้เกินเพดาน'));
    }

    function draw(state){
      const {board,job,quote,revision}=state;
      const settings=board.settings;
      const requestQuote=!job;
      const canRepair=job&&['FAILED','CANCELLED','RATE_LIMITED','READY_TO_POST'].includes(job.status);
      const editable=requestQuote||canRepair;
      const title=draft.draft?.title_th||draft.title||draft.topic;
      const visible=new Set([...content.querySelectorAll('details[open]')].map(n=>(n.closest('[data-scene]')?.dataset.scene||'')+n.dataset.detail));
      const scroll=panel.scrollTop;
      titleEl.textContent='Parallax 2.5D · '+(job?states[job.status]||job.status:'รอตรวจสตอรีบอร์ด');
      const repairControls=[];
      const layerTotal=badge('');
      const countLayers=()=>{layerTotal.textContent=board.scenes.reduce((n,s)=>n+s.layers.length,0)+' เลเยอร์';};
      countLayers();
      const banner=flow(
        h('h2',{class:'d-title'},title),
        h('div',{class:'px-data'},badge(board.style_bible.name),badge(settings.resolution),badge(settings.duration+' วินาที'),
          badge(board.scenes.length+' ฉาก'),layerTotal),
        h('details',{'data-detail':'direction'},h('summary',{},'สมองที่ใช้ · สไตล์และตัวละคร'),
          flow(h('div',{class:'lemo-summary'},
            h('div',{},h('strong',{},'สมองเขียนบทและสตอรีบอร์ด'),lemoBrainSummary(settings.writing_brain)),
            h('div',{},h('strong',{},'สมองวาดฉาก'),lemoBrainSummary(settings.scene_brain))),
            hint('สร้างภาพด้วย Nano Banana 3 · เสียงพากย์ '+settings.voice_model+' · '+settings.fps+' fps'),
            hint(board.style_bible.direction),hint(board.style_bible.color),
            board.characters.map(ch=>h('div',{},h('b',{},ch.name),hint(ch.description))))));
      const actions=flow();
      if(job){
        actions.append(progress({...job,max_usd:job.max_usd??quote?.max_usd},board));
        if(job.status==='READY_TO_POST'&&(state.costs||draft.costs))actions.append(clipCostPanel(state.costs||draft.costs));
        const controls=[button('ตรวจสถานะอีกครั้ง',()=>run('refresh'))];
        repairControls.push(controls[0]);
        if(live(job)&&job.stage!=='delivery')controls.push(button('ยกเลิกงาน',()=>run('cancel',{job_id:job.id}),'danger'));
        if(canRepair&&job.status!=='READY_TO_POST'){
          const resume=button('ทำต่อในวงเงินเดิม',()=>run('resume',{job_id:job.id}),'primary');
          const reprice=button('ขอใบราคาใหม่จากงานเดิม',()=>run('save',{revision,board}));
          controls.push(resume,reprice);repairControls.push(resume,reprice);
        }
        if(job.status==='RECONCILIATION')(job.unresolved||[]).forEach(call=>actions.append(settleBox(call,job)));
        if(job.scene_id)controls.push(button('ไปที่ฉาก '+job.scene_id,()=>content.querySelector('.px-current')?.scrollIntoView({block:'center'})));
        actions.append(h('div',{class:'px-actions'},controls));
      }
      const sticky=h('div',{class:'d-sticky px-sticky',hidden:true});
      const impact=h('div',{class:'sub',role:'status'});
      const save=button('บันทึกและขอราคาใหม่',()=>{
        for(const [i,sc] of board.scenes.entries()){
          const j=sc.layers.findIndex(l=>l.description.trim().length<3);
          if(j===-1)continue;
          impact.textContent='ระบุวัตถุอย่างน้อย 3 ตัวอักษรในฉาก '+(i+1)+' เลเยอร์ '+(j+1);
          const detail=content.querySelector('[data-scene="'+sc.id+'"] [data-detail="visual"]');
          detail.open=true;
          detail.querySelector('[aria-label^="เลเยอร์ '+(j+1)+' ·"]').focus();
          return;
        }
        run('save',{revision,board});
      },'primary');
      sticky.append(impact,save);
      const quotePanel=flow();
      if(requestQuote&&quote){
        const ack=check('ยืนยันวงเงินผลิต',false);
        // Items the owner accepts here rather than in server settings, shown in red until ticked.
        const rights=(quote.confirm||[]).includes('music_rights')?check('ยืนยันสิทธิ์ใช้เพลง',false):null;
        const accepted=()=>ack.checked&&(!rights||rights.checked)&&quote.available&&!edited;
        const approve=button('อนุมัติผลิต · ไม่เกิน '+usd(quote.max_usd),()=>{
          if(accepted()&&!busy)run('approve',{revision,confirm:true,...(rights?{music_rights:true}:{})});
        },'primary');
        approve.disabled=true;
        ack.onchange=()=>{approve.disabled=!accepted();};
        if(rights)rights.onchange=ack.onchange;
        if(state.costs)quotePanel.append(clipCostPanel(state.costs,true));
        quotePanel.append(quoteView(quote,state.usage||draft.usage,state.costs,amount=>{
          if(busy||edited)return;settings.max_usd=amount;run('save',{revision,board});}));
        if(quote.available&&quote.max_usd>0&&quote.estimated_usd!=null){
          if(rights)quotePanel.append(h('label',{class:'check px-consent'},rights,
            h('span',{},h('b',{},'ยังไม่ได้ยืนยันสิทธิ์ใช้เพลง · '),quote.music_rights_statement||'ยืนยันสิทธิ์ใช้ดนตรีในเชิงพาณิชย์สำหรับคลิปนี้')));
          quotePanel.append(toggle(ack,'ตรวจบท ภาพ และรายการค่าใช้จ่ายแล้ว รวมถึงข้อเท็จจริงที่แก้ไข ยืนยันวงเงินผลิตไม่เกิน '+usd(quote.max_usd)),approve);
        }else quotePanel.append(hint('ยังอนุมัติการผลิตไม่ได้ ตรวจสอบการตั้งค่าและวงเงินอีกครั้ง'));
        quotePanel.append(button('ตรวจสถานะอีกครั้ง',()=>run('refresh'),'quiet'));
      }
      const dirty=()=>{
        edited=true;quotePanel.hidden=true;sticky.hidden=false;
        impact.textContent='มีการแก้ไข · ต้องตรวจราคาอีกครั้ง';
        repairControls.forEach(el=>el.disabled=true);
      };
      const cap=h('input',{class:'field',type:'number',min:0.01,max:1000,step:0.01,value:settings.max_usd,'aria-label':'วงเงินผลิตรวม USD'});
      cap.oninput=()=>{settings.max_usd=Number(cap.value);dirty();};
      const repair=canRepair?(scene_id,asset)=>run('repair',{revision,scene_id,asset}):null;
      const holder=flow(...board.scenes.map((scene,i)=>sceneEditor(scene,i,
        {board,job,quote,assets:job||state.previous_job,editable,repair,dirty,countLayers})));
      repairControls.push(...holder.querySelectorAll('button'));
      const jump=button('ดูใบราคาและยืนยัน',()=>quotePanel.scrollIntoView({block:'center'}));
      const intro=h('div',{class:'px-split'},h('h3',{},'สตอรีบอร์ด'),requestQuote&&quote?jump:null);
      repairControls.push(jump);
      const sources=(draft.draft?.sources||[]).filter(s=>canVisit(s.url));
      put(content,banner,actions,
        sources.length?h('details',{'data-detail':'sources'},h('summary',{},'ตรวจแหล่งข้อมูล '+sources.length+' รายการ'),
          flow(...sources.map(s=>h('a',{href:s.url,rel:'noopener noreferrer',target:'_blank'},s.title||s.url)))):null,
        (board.warnings||[]).map(w=>h('div',{class:'px-warning'},w)),intro,
        hint('เวลาฉากเป็นค่าประมาณ งานผลิตจะใช้จังหวะของเสียงพากย์จริง'),holder,
        editable?label('วงเงินผลิตรวม (USD)',cap):null,quotePanel,sticky);
      for(const el of content.querySelectorAll('details')){
        el.open=visible.has((el.closest('[data-scene]')?.dataset.scene||'')+el.dataset.detail);
      }
      if(job&&job.id!==last?.job?.id)panel.scrollTop=0;
      else if(!job&&last?.revision&&last.revision!==revision)quotePanel.scrollIntoView({block:'center'});
      else panel.scrollTop=scroll;
    }
    await run('initial');
  }

  async function trial(root){
    const url='/app/api/parallax-trial';
    const stages={restore:'กำลังตรวจเสียงเดิม',voice:'พากย์ภาษาไทย',main:'สร้างภาพหลัก',decompose:'แยกภาพเป็น 4 ชั้น',layers:'ตรวจความตรงของภาพ',render:'ประกอบคลิปและตรวจเสียง',setup:'ตรวจการตั้งค่า'};
    const parts={main:'ภาพต้นฉบับ',composite:'ภาพที่ประกอบจาก 4 ชั้น',l1:'ฉากหลัง',l2:'บ้านริมน้ำ',l3:'เรือกระดาษ',l4:'กออ้อ'};
    const body=flow(),note=h('div',{role:'status',class:'px-notice'});
    const refresh=button('ตรวจสถานะอีกครั้ง',()=>load());
    const back=h('a',{href:'/app',class:'btn quiet',on:{click:e=>{e.preventDefault();location.replace('/app');location.reload();}}},'กลับสตูดิโอ');
    put(root,h('main',{class:'px-panel px-flow',style:'max-width:680px;margin:2vh auto;padding:20px'},
      h('div',{class:'px-split'},badge('Parallax 2.5D · ทดสอบส่วนตัว'),back),
      h('h1',{style:'font-size:26px;margin:0'},'แสงจากเรือกระดาษ'),
      hint('ทดสอบภาพและเสียงหนึ่งฉาก เก็บผลใน Studio เท่านั้น ไม่เผยแพร่และไม่เปิดผลิตทั้งคลิป'),
      note,body,refresh));
    let timer,busy=false;
    async function load(revision,resume){
      if(busy)return;
      clearTimeout(timer);
      busy=refresh.disabled=true;
      note.textContent=revision?'กำลังส่งคำขอทดสอบหนึ่งครั้ง':'';
      try{
        if(revision)await request(url,{confirm:true,revision,resume});
        const r=await api(url,{cache:'no-store'});
        note.textContent='';
        if(!r.job){
          const q=r.quote;
          if(!q){put(body,hint(r.reason));return;}
          const ack=check('ยืนยันการทดสอบหนึ่งครั้ง',false);
          const send=button('ทดสอบภาพและเสียงจริง',()=>{if(ack.checked){send.disabled=true;ack.disabled=true;load(r.revision);}},'primary');
          send.disabled=true;
          ack.onchange=()=>send.disabled=!ack.checked;
          put(body,h('section',{class:'px-section px-flow'},
            h('strong',{},'Nano Banana 3'),q.imageModel?'ภาพหลัก 1K และ 4 เลเยอร์ · รวม 5 ภาพ':hint('ยังใช้ภาพไม่ได้ · '+r.imageReason),
            h('strong',{},'ElevenLabs · Eleven v4'),q.voiceModel?'“'+q.text+'” · '+q.text.length+' ตัวอักษร':hint('ยังใช้เสียงไม่ได้'),
            hint('ไม่มีเพลงหรือเสียงประกอบ ไม่มีการลองใหม่อัตโนมัติ'),
            h('b',{},'กันวงเงินในระบบ '+usd(q.maxUsd)),
            hint('ราคาภาพออกและเสียงประมาณ '+usd((q.imageModel ? .168 : 0)+(q.voiceModel ? .00424 : 0))+' ยังไม่รวมโทเค็นนำเข้าและการคิด ยอดจริงขึ้นกับผู้ให้บริการ')),
            q.maxUsd?toggle(ack,'ยืนยันการทดสอบหนึ่งครั้ง ยอมรับค่าใช้จ่ายจริงตามรายการที่พร้อมข้างต้น'):null,q.maxUsd?send:null);
          return;
        }
        const {job,calls,media}=r,result=job.result||{},v=result.video;
        const running=live(job);
        const summary=running?(stages[job.stage]||'รอคิวทดสอบ'):v?.ok?'ประกอบและตรวจคลิปแล้ว':job.status==='RECONCILIATION'?'ต้องตรวจคำขอเดิมก่อนทำต่อ':'ทดสอบได้ไม่ครบ';
        let recovery;
        if(r.retry?.resume==='render'){
          const send=button('ประกอบคลิปอีกครั้ง',()=>{
            if(busy)return;
            send.disabled=true;
            load(r.retry.revision,'render');
          },'primary');
          recovery=h('section',{class:'px-section px-flow'},
            h('strong',{},'ประกอบคลิปใหม่จากเสียงและภาพเดิม'),
            hint('ใช้เสียง ElevenLabs และภาพทั้ง 5 ภาพที่บันทึกไว้ ไม่ส่งคำขอใหม่ไปยัง Google หรือ ElevenLabs จึงไม่มีค่าใช้จ่ายผู้ให้บริการ'),send);
        }else if(r.retry){
          const ack=check('ยืนยันการลองใหม่เฉพาะภาพ',false);
          const corrected=r.retry.resume==='images-400';
          const send=button('ลองสร้างภาพอีกครั้ง ใช้เสียงเดิม',()=>{
            if(!ack.checked||busy)return;
            send.disabled=ack.disabled=true;
            load(r.retry.revision,r.retry.resume);
          },'primary');
          send.disabled=true;
          ack.onchange=()=>send.disabled=!ack.checked;
          recovery=h('section',{class:'px-section px-flow'},
            h('strong',{},corrected?'แก้รูปแบบคำขอภาพแล้ว ลองใหม่ได้หนึ่งครั้ง':'ลองใหม่หลังเติมเครดิต Google'),
            hint('สร้างภาพหลัก 1K และแยก 4 ชั้น ใช้เสียงจาก ElevenLabs ที่บันทึกไว้ ค่าภาพออกประมาณ 0.168 USD ก่อนรวมโทเค็นอื่น'),
            toggle(ack,'ยืนยันการลองใหม่เฉพาะภาพหนึ่งครั้ง กันวงเงินในระบบ '+usd(r.retry.maxUsd)),
            hint('การยืนยันจะส่งคำขอที่มีค่าใช้จ่ายไปยัง Google ยอดจริงขึ้นกับการใช้งาน'),send);
        }
        const src=part=>url+'/media/'+part;
        const item=(k,name)=>media.includes(k)?h('a',{href:src(k),target:'_blank',rel:'noreferrer',class:'px-flow'},
          h('img',{src:src(k),alt:name,loading:'lazy',style:'width:100%;height:auto;border-radius:10px;background:#ddd'}),name):null;
        put(body,h('section',{class:'px-section px-flow'},
          h('strong',{role:'status'},summary),
          running?h('progress',{class:'px-progress','aria-label':summary,max:1,value:job.progress||null}):null,
          v?hint(v.size.join(' × ')+' · '+v.fps+' fps · '+v.frames+' เฟรม · '+number.format(v.duration)+' วินาที · '+v.integrated_lufs+' LUFS'):null,
          result.layers?hint('ตรวจ 4 เลเยอร์ · ค่าคลาดเคลื่อนเฉลี่ย '+result.layers.mae+' · พื้นที่ต่างชัดเจน '+number.format(result.layers.changed_area*100)+'%'):null,
          (result.layers?.warnings||[]).map(w=>hint(w)),
          Object.entries(result.errors||{}).map(([k,msg])=>{
            if(k==='main'||k==='decompose'){
              if(msg==='http_402')return h('div',{class:'px-warning'},'Google ปฏิเสธการชำระเงิน (402) กรุณาตรวจเครดิตของโปรเจกต์ที่ใช้สร้างภาพ');
              if(/^http_400(_|$)/.test(msg))return h('div',{class:'px-warning'},
                (stages[k]||k)+' ไม่ผ่าน · Google ไม่รับคำขอภาพ (400)'+(r.retry?'':' · ระบบหยุดไว้เพื่อป้องกันการส่งซ้ำ'),
                msg==='http_400'?null:hint('รหัสตรวจสอบ '+msg));
            }
            return h('div',{class:'px-warning'},(stages[k]||k)+' ไม่ผ่าน · '+msg);
          }),
          media.includes('video')?h('video',{controls:true,playsinline:true,preload:'metadata',src:src('video'),style:'display:block;max-height:62vh;width:100%;border-radius:12px;background:#111'}):null,
          media.includes('voice')&&!running?flow(hint(job.quote.text),h('audio',{controls:true,preload:'metadata',src:src('voice'),style:'width:100%'})):null),
          recovery,
          job.quote.render?hint('ประกอบใหม่ครั้งที่ '+job.quote.render.attempt+' จากเสียงและภาพที่บันทึกไว้ ไม่มีคำขอใหม่ไปยังผู้ให้บริการ'):null,
          job.quote.reuse?hint('ใช้เสียงที่บันทึกไว้จากรอบก่อน ไม่มีคำขอพากย์ใหม่ · เก็บประวัติ '+(job.quote.correction?'402 และ 400':'402')+' ไว้แล้ว'):null,
          calls.map(c=>flow(h('b',{},(c.call_key==='voice'&&job.quote.reuse?'ใช้เสียงเดิม':stages[c.call_key.replace(/:refused:.*/,'')]||c.call_key)+' · '+c.model),
            hint(({complete:'ได้รับผลแล้ว',started:'กำลังรอ',uncertain:'ยังยืนยันผลไม่ได้',reconciled:'ตรวจสอบแล้ว'})[c.status]||c.status),
            hint([c.outputs!=null?c.outputs+' ภาพ':null,c.inputs!=null?'โทเค็นเข้า '+c.inputs:null,c.output_tokens!=null?'ออก '+c.output_tokens:null,c.thoughts!=null?'คิด '+c.thoughts:null,
              c.character_cost!=null?'หน่วยเสียงที่รายงาน '+c.character_cost:null,c.actual_usd==null?'รอยืนยันยอดจริง':usd(c.actual_usd)].filter(Boolean).join(' · ')))),
          job.quote.render?null:hint((job.quote.reuse?'วงเงินที่อนุมัติเฉพาะภาพ ':'วงเงินที่อนุมัติ ')+usd(job.quote.maxUsd)+' · เปิดหน้านี้อีกครั้งจะไม่ส่งคำขอซ้ำ'),
          group(item('main',parts.main),item('composite',parts.composite)),
          media.includes('l1')?h('details',{},h('summary',{},'ดูภาพแยกชั้น'),group(['l1','l2','l3','l4'].map(k=>item(k,parts[k])))):null);
        if(running)timer=setTimeout(()=>load(),5000);
      }catch(e){note.textContent='ตรวจผลไม่สำเร็จ · '+e.message+' กดตรวจสถานะอีกครั้งได้โดยไม่ต้องสั่งทดสอบใหม่';}
      finally{busy=refresh.disabled=false;}
    }
    await load();
  }

  return {configure,review,trial};
})();
