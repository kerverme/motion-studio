'use strict';

function socialCaptionEditor(ep) {
  const names={...SVC,youtube:'YouTube Shorts'};
  const channels=[...ORDER,'youtube'];
  const limits={instagram:2200,facebook:2200,tiktok:2200,twitter:280,youtube:90};
  const path='/app/api/episodes/'+ep.id+'/captions';
  const slot='ms.social-captions:'+ep.id;
  let restored={};
  try{restored=JSON.parse(sessionStorage.getItem(slot)||'{}')||{};}catch{}
  let edits=restored.edits||{}, pending=restored.pending||ep.caption_request_id||null;
  let current=channels.includes(restored.current)?restored.current:channels[0];
  let saving=false, model, timer;
  const node=h('section',{class:'caption-editor','aria-label':'แคปชันสำหรับโพสต์'});
  const modelBox=h('div',{class:'caption-brain'},h('span',{class:'sub'},'กำลังโหลดโมเดล OpenAI…'));
  const note=h('div',{class:'sub caption-status',role:'status'});
  const policy=h('small',{class:'sub'});
  const field=h('textarea',{class:'field',rows:4});
  const count=h('small',{class:'count'});
  const tabs=h('div',{class:'caption-platforms',role:'group','aria-label':'แพลตฟอร์ม'});
  const make=h('button',{class:'btn primary',type:'button',on:{click:()=>generate([current])}});
  const makeAll=h('button',{class:'btn quiet',type:'button',on:{click:()=>generate(channels)}},'สร้างทั้ง 5 ช่อง');
  const saveBtn=h('button',{class:'btn',type:'button',on:{click:()=>save()}},'บันทึกแคปชัน');
  const copy=h('button',{class:'btn quiet',type:'button',on:{click:async()=>{
    try{await navigator.clipboard.writeText(field.value);note.textContent='คัดลอกแคปชัน '+names[current]+' แล้ว';}
    catch{field.focus();field.select();note.textContent='เลือกข้อความแล้ว กดคัดลอกได้เลย';}
  }}},'คัดลอก');
  function remember(){
    try{
      if(pending || Object.keys(edits).length)sessionStorage.setItem(slot,JSON.stringify({edits,pending,current}));
      else sessionStorage.removeItem(slot);
    }catch{}
  }
  function controls(){
    const busy=!!pending || saving;
    const ready=model?.value && model.dataset.catalogSource!=='fallback';
    make.disabled=makeAll.disabled=busy || !ready;
    make.textContent=pending?'กำลังสร้างแคปชัน…':'สร้างแคปชัน '+names[current];
    field.readOnly=busy;
    saveBtn.disabled=busy || !Object.keys(edits).length;
    copy.disabled=!field.value;
    count.textContent=field.value.length+' / '+limits[current];
    count.className='count'+(field.value.length>limits[current]?' over':'');
  }
  function show(){
    for(const button of tabs.children)button.setAttribute('aria-pressed',String(button.dataset.platform===current));
    field.value=edits[current]??ep.captions[current]??'';
    field.setAttribute('aria-label','แคปชัน '+names[current]);
    field.maxLength=limits[current];
    policy.textContent=current==='youtube'?'ชื่อคลิปสำหรับคัดลอกไปใช้ใน YouTube Shorts':'';
    policy.hidden=!policy.textContent;
    controls();
  }
  field.addEventListener('input',()=>{
    if(field.value===(ep.captions[current]??''))delete edits[current];
    else edits[current]=field.value;
    note.textContent='';remember();controls();
  });
  for(const ch of channels)tabs.append(h('button',{type:'button','data-platform':ch,on:{click:()=>{current=ch;show();remember();}}},names[ch]));
  put(node,h('h3',{},'แคปชันสำหรับโพสต์'),modelBox,tabs,policy,
    field,count,h('div',{class:'actions'},make,makeAll),h('div',{class:'actions'},saveBtn,copy),note);
  show();

  async function loadModel(force=false){
    try{
      const data=await api('/app/api/studio/openai-models'+(force?'?refresh=1':''));
      if(!node.isConnected)return;
      const brain=brainControls(data.models,data.default_model,[],null,data.model_catalog,'สมอง OpenAI สำหรับแคปชัน',null,'ms.caption_brain');
      model=brain.modelSel;
      model.addEventListener('change',controls);
      model.addEventListener('catalogchange',controls);
      put(modelBox,h('label',{},'สมอง OpenAI',model),brain.refreshBtn,brain.notice);controls();
    }catch(e){
      if(node.isConnected)put(modelBox,h('span',{class:'err'},'โหลดรายชื่อโมเดลไม่สำเร็จ'),h('button',{type:'button',class:'btn',on:{click:event=>{
        event.currentTarget.disabled=true;loadModel(true);
      }}},'อัปเดตรายชื่อโมเดล'));
    }
  }
  async function save(){
    if(pending || saving){note.textContent='รอให้การสร้างหรือบันทึกแคปชันเสร็จก่อน';return false;}
    if(!Object.keys(edits).length)return true;
    const bad=channels.find(ch=>edits[ch]?.length>limits[ch]);
    if(bad){current=bad;show();note.textContent='แคปชัน '+names[bad]+' ยาวเกินกำหนด';return false;}
    saving=true;controls();
    try{
      const result=await api(path,{method:'PATCH',body:JSON.stringify({captions:edits})});
      Object.assign(ep.captions,result.captions);edits={};remember();
      note.textContent='บันทึกแคปชันแล้ว';return true;
    }catch(e){note.textContent=e.message;return false;}
    finally{saving=false;show();}
  }
  function finish(job){
    if(!node.isConnected)return;
    if(job.state==='submitting' || job.state==='pending'){
      note.textContent=job.error || 'รอแคปชันจาก '+job.model;
      schedule(4500);return;
    }
    pending=ep.caption_request_id=null;
    if(job.state==='done'){
      Object.assign(edits,job.captions);
      note.textContent='สร้างด้วย '+job.model+' แล้ว แก้ไขและบันทึกได้';
    }else note.textContent=job.error || 'สร้างแคปชันไม่สำเร็จ';
    remember();show();
  }
  function schedule(delay){clearTimeout(timer);timer=setTimeout(check,delay);}
  async function check(){
    if(!node.isConnected || !pending)return;
    const id=pending;
    try{const job=await api(path+'/requests/'+id);if(pending===id)finish(job);}
    catch(e){
      if(!node.isConnected || pending!==id)return;
      if(e.status===404){
        pending=ep.caption_request_id=null;remember();show();note.textContent='ไม่พบคำขอเดิม กรุณากดสร้างเมื่อพร้อม';
      }else{
        note.textContent='ยังอ่านผลไม่ได้ กำลังตรวจคำขอเดิม';
        if(e.status!==401)schedule(10000);
      }
    }
  }
  async function generate(selected){
    if(pending || saving || !model?.value)return;
    const selectedModel=model.value;
    // Preserve hand edits before requesting new suggestions so they are also usable as source material.
    if(Object.keys(edits).length && !(await save()))return;
    if(pending || !node.isConnected)return;
    pending=crypto.randomUUID();remember();controls();note.textContent='กำลังส่งคำขอไปยัง OpenAI…';
    try{
      const job=await api(path+'/requests',{method:'POST',body:JSON.stringify({request_id:pending,model:selectedModel,platforms:selected})});
      finish(job);
    }catch(e){
      if(!node.isConnected)return;
      if(e.body?.active_id){pending=e.body.active_id;remember();check();return;}
      if(e.status && e.status<500 || e.status===503 && e.body?.error){pending=null;remember();controls();note.textContent=e.message;}
      else{note.textContent='กำลังตรวจคำขอเดิมหลังการเชื่อมต่อสะดุด';schedule(5000);}
    }
  }
  loadModel();
  if(pending){note.textContent='กำลังตรวจคำขอสร้างแคปชันเดิม';schedule(0);}
  return {node,save};
}
