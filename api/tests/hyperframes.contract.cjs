// Offline cross-language contract. Requires the verified local bank, ffmpeg and Python 3.12.
const {execFileSync}=require('node:child_process');
const path=require('node:path');
const assert=require('node:assert/strict');
require('tsx/cjs');
const {hfQuote,HF_VERSION}=require('../src/hyperframes.ts');
const features=['classic','lemo','parallax'];
process.env.HF_ESTIMATES_JSON=JSON.stringify(Object.fromEntries(features.map(feature=>[feature,{
  usd_per_shot:.01,source:'test fixture',version:HF_VERSION,checked_at:'2026-01-01',valid_until:'2099-01-01'
}])));
const quotes=features.map(feature=>{
  process.env['HF_'+feature.toUpperCase()+'_ENABLED']='true';
  const scene={seg:'intro',beat:'hook',transition:'cut'};
  const plan={scenes:[scene],accent:{seg:'intro',effect:({classic:'focus',lemo:'data',parallax:'cinematic'})[feature],reason:'จุดเปิดเรื่อง'}};
  const board=feature==='parallax'?{settings:{fps:30},scenes:[{...scene,id:'s01',source_id:'intro'}]}:undefined;
  const q=hfQuote({creative:{engine:feature,settings:{hf_mode:'hybrid'},selection:{plan}}},board);
  assert.equal(q.hf_cost.reason,'');
  return {...q,allocations:{compute:.02}};
});
execFileSync('python3',['-c',String.raw`
import copy, json, os, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from motion_worker import hyperframes as hf

quotes = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as tmp:
    src = Path(tmp) / 'silent.mp4'
    hf.sp.run(['ffmpeg','-nostdin','-v','error','-f','lavfi','-i','color=#203049:s=1080x1920:r=30',
               '-frames:v','30','-c:v','libx264','-pix_fmt','yuv420p','-threads','2',src],
              check=True, env=hf.MEDIA_ENV, timeout=30)
    for q in quotes:
        plan = q['hyperframes']
        feature = plan['feature']
        db = Mock()
        db.one.return_value = dict(quote=q,revision='fixture')
        if feature == 'parallax':
            pkg = {'hyperframes':plan,'production':{'quote':q}}
        else:
            pkg = {'creative':{'settings':{'hf_mode':'hybrid','hyperframes':plan},
                               'revision':'fixture','allocations':q['allocations']}}
        ctx = SimpleNamespace(pkg=pkg,job={'id':'test'},db=db)
        flag = 'HF_'+feature.upper()+'_ENABLED'
        os.environ[flag] = 'true'
        signed = hf.plan_for(ctx, feature)
        out = Path(tmp) / (feature+'.mp4')
        steps = []
        hf.apply(src,out,signed,progress=steps.append)
        assert steps == [0,1] and hf._inspect(out).frames == 30 and out.read_bytes()!=src.read_bytes()
        for field, bad in [('template','other'), ('scene','unknown'), ('max_frames',60), ('audio','new')]:
            changed = copy.deepcopy(plan)
            changed['edit'][field] = bad
            try: hf._plate(changed)
            except ValueError: pass
            else: raise AssertionError(field)
        q['allocations']['compute'] = .009
        try: hf.plan_for(ctx,feature)
        except ValueError: pass
        else: raise AssertionError('cap')
        os.environ.pop(flag)
        assert hf.plan_for(SimpleNamespace(pkg={}),feature) is None
        print(feature,'PASS quote → worker → 30 frames, immutable edit, cap and Legacy')
`],{input:JSON.stringify(quotes),cwd:path.resolve(__dirname,'../../worker'),timeout:120000,
  env:{PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,PYTHONDONTWRITEBYTECODE:'1'},stdio:['pipe','inherit','inherit']});
