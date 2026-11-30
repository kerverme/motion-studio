'use strict';

// X uses the same official weighted counter as the publish route, including t.co links and emoji sequences.
function captionCounter(node, channel, text, rule) {
  const p = channel(),
    value = text(),
    r = rule?.(),
    limit = r ? Math.min(r.studio.limit, r.official.length ?? Infinity) : null;
  clearTimeout(node.captionTimer);
  if (p !== 'twitter') {
    const length = p === 'tiktok' ? value.length : Array.from(value).length;
    node.textContent = length + (limit ? ' / ' + limit : ' ตัวอักษร');
    node.className = 'count' + (limit && length > limit ? ' over' : '');
    return;
  }
  node.textContent = 'กำลังนับตามกฎ X…';
  node.captionTimer = setTimeout(async () => {
    try {
      const data = await api('/app/api/caption-rules/measure', {
        method: 'POST',
        body: JSON.stringify({ captions: { twitter: value } }),
      });
      if (node.isConnected && channel() === p && text() === value) {
        node.textContent = data.twitter.length + ' / ' + data.twitter.limit;
        node.className = 'count' + (data.twitter.length > data.twitter.limit ? ' over' : '');
      }
    } catch {
      if (channel() === p && text() === value) node.textContent = 'ยังนับความยาวของ X ไม่สำเร็จ';
    }
  }, 220);
}
function socialCaptionEditor(ep) {
  const names = { ...SVC, youtube: 'YouTube Shorts' },
    channels = [...ORDER, 'youtube'];
  const path = '/app/api/episodes/' + ep.id + '/captions',
    slot = 'ms.social-captions:' + ep.id;
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(slot) || sessionStorage.getItem(slot) || '{}') || {};
  } catch {}
  let edits = saved.edits || {},
    offers = saved.offers || {},
    lineage = saved.lineage || {},
    seen = saved.seen || null,
    batch = saved.batch || null,
    receipts = saved.receipts || {};
  let pending = saved.pending || ep.caption_request_id || batch?.id || null;
  let current = channels.includes(saved.current) ? saved.current : channels[0];
  let saving = false,
    model,
    guide,
    timer,
    sourceImage = null,
    initialReads = 0;
  const node = h('section', { class: 'caption-editor', 'aria-label': 'แคปชันสำหรับโพสต์' });
  const modelBox = h(
    'div',
    { class: 'caption-brain' },
    h('span', { class: 'sub' }, 'กำลังโหลดโมเดล OpenAI…')
  );
  const languages = { th: 'ไทย', en: 'English' };
  const languageGroup = h(
    'fieldset',
    { class: 'caption-language' },
    h('legend', {}, 'ภาษาแคปชัน'),
    Object.entries(languages).map(([value, label]) =>
      h(
        'label',
        {},
        h('input', {
          type: 'radio',
          name: 'caption-language-' + ep.id,
          value,
          checked: value === (saved.language === 'en' ? 'en' : 'th'),
        }),
        label
      )
    )
  );
  const selectedLanguage = () => languageGroup.querySelector('input:checked').value;
  languageGroup.addEventListener('change', remember);
  const note = h('div', { class: 'sub caption-status', role: 'status' }),
    policy = h('small', { class: 'sub' });
  const field = h('textarea', { class: 'field', rows: 4 }),
    count = h('small', { class: 'count' });
  const tabs = h('div', { class: 'caption-platforms', role: 'group', 'aria-label': 'แพลตฟอร์ม' });
  const make = h('button', {
    class: 'btn primary',
    type: 'button',
    on: { click: () => generate([current]) },
  });
  const all = h(
    'button',
    { class: 'btn quiet', type: 'button', on: { click: () => generate(channels) } },
    'สร้างทั้ง 5 ช่อง'
  );
  const saveBtn = h(
    'button',
    { class: 'btn', type: 'button', on: { click: () => save(true) } },
    'บันทึกแคปชัน'
  );
  const useBatch = h('button', {
    class: 'btn primary',
    type: 'button',
    hidden: true,
    on: { click: applyBatch },
  });
  const batchInfo = h('small', { class: 'sub', hidden: true });
  const tagInfo = h('div', { class: 'caption-tag-evidence', hidden: true });
  const copy = h(
    'button',
    {
      class: 'btn quiet',
      type: 'button',
      on: {
        click: async () => {
          try {
            await navigator.clipboard.writeText(field.value);
            note.textContent = 'คัดลอกแคปชัน ' + names[current] + ' แล้ว';
          } catch {
            field.focus();
            field.select();
            note.textContent = 'เลือกข้อความแล้ว กดคัดลอกได้เลย';
          }
        },
      },
    },
    'คัดลอก'
  );
  const style = h('input', { class: 'field', maxlength: 400, placeholder: 'เช่น เล่าเหมือนคุยกับเพื่อน' });
  style.value = saved.style || '';
  const audience = h(
    'select',
    { class: 'field' },
    [
      ['regular', 'ผู้ชมประจำของช่อง'],
      ['teens', 'วัยรุ่น'],
      ['adults', 'วัยทำงาน'],
      ['older', 'ผู้ชมสูงวัย'],
    ].map(([v, t]) => h('option', { value: v }, t))
  );
  audience.value = saved.audience || 'regular';
  const source = h('div', { class: 'caption-source' }),
    ruleSummary = h('summary', {}, 'กฎและตัวอย่างการเขียน'),
    details = h('div', { class: 'caption-details' });
  const proposal = h('div', { class: 'caption-proposal', hidden: true });
  const settings = h(
    'details',
    {},
    h('summary', {}, 'สไตล์ ผู้ชม และภาพอ้างอิง'),
    h(
      'div',
      { class: 'caption-details' },
      h('label', {}, 'สไตล์ที่อยากได้', style),
      h('label', {}, 'กลุ่มผู้ชม', audience),
      source
    )
  );
  const evidence = h('details', {}, ruleSummary, details);
  function remember() {
    const state = {
      edits,
      pending,
      current,
      offers,
      lineage,
      seen,
      batch,
      receipts,
      language: selectedLanguage(),
      style: style.value,
      audience: audience.value,
    };
    try {
      localStorage.setItem(slot, JSON.stringify(state));
      sessionStorage.removeItem(slot);
    } catch {}
  }
  style.addEventListener('input', remember);
  audience.addEventListener('change', remember);
  function controls() {
    const busy = !!pending || saving;
    languageGroup.disabled = busy;
    make.disabled = all.disabled = busy || !model?.value || model.dataset.catalogSource === 'fallback';
    make.textContent = pending ? 'กำลังสร้างแคปชัน…' : 'สร้างแคปชัน ' + names[current];
    field.readOnly = saving;
    saveBtn.disabled = busy || !Object.keys(edits).length;
    copy.disabled = !field.value;
    const remaining = Object.keys(batch?.captions || {});
    useBatch.hidden = batchInfo.hidden = !remaining.length;
    if (useBatch.parentElement) useBatch.parentElement.hidden = !remaining.length;
    useBatch.disabled = busy;
    useBatch.textContent =
      remaining.length === 5
        ? 'ใช้และบันทึกทั้ง 5 ช่อง'
        : 'ใช้และบันทึกที่เหลือ ' + remaining.length + ' ช่อง';
    const overwrites = remaining.filter(
      (p) => (edits[p] !== undefined && edits[p] !== batch.captions[p]) || offers[p]
    );
    batchInfo.textContent = overwrites.length
      ? 'แทนที่ฉบับที่แก้ใน ' + overwrites.map((p) => names[p]).join(', ')
      : 'บันทึกลงคลิปได้ทันที';
    captionCounter(
      count,
      () => current,
      () => field.value,
      () => guide?.rules?.[current]?.rules
    );
  }
  function applyOffer() {
    const o = offers[current];
    if (!o) return;
    edits[current] = o.text;
    lineage[current] = o.id;
    delete offers[current];
    remember();
    show();
  }
  function show() {
    for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.dataset.platform === current));
    field.value = edits[current] ?? ep.captions[current] ?? '';
    field.setAttribute('aria-label', 'แคปชัน ' + names[current]);
    policy.textContent =
      current === 'youtube' ? 'ชื่อคลิปพร้อมแฮชแท็ก สำหรับคัดลอกไปใช้ใน YouTube Shorts' : '';
    policy.hidden = !policy.textContent;
    const o = offers[current];
    proposal.hidden = !o;
    if (o)
      put(
        proposal,
        h('strong', {}, 'แคปชันใหม่จาก AI'),
        h('p', { class: 'cap' }, o.text),
        h(
          'div',
          { class: 'actions' },
          h('button', { type: 'button', class: 'btn', on: { click: applyOffer } }, 'ใช้ข้อความนี้'),
          h(
            'button',
            {
              type: 'button',
              class: 'btn quiet',
              on: {
                click: () => {
                  lineage[current] = offers[current].id;
                  edits[current] = field.value;
                  if (batch?.id === offers[current]?.id) {
                    delete batch.captions[current];
                    batch.skipped[current] = true;
                  }
                  delete offers[current];
                  remember();
                  show();
                },
              },
            },
            'เก็บฉบับที่แก้'
          )
        )
      );
    showEvidence();
    controls();
  }
  field.addEventListener('input', () => {
    if (field.value === (ep.captions[current] ?? '')) delete edits[current];
    else edits[current] = field.value;
    remember();
    controls();
  });
  for (const ch of channels)
    tabs.append(
      h(
        'button',
        {
          type: 'button',
          'data-platform': ch,
          on: {
            click: () => {
              current = ch;
              show();
              remember();
            },
          },
        },
        names[ch]
      )
    );
  const refreshRules = h(
    'button',
    { type: 'button', class: 'btn quiet', on: { click: () => refresh('rules') } },
    'ตรวจแหล่งกฎอีกครั้ง'
  );
  const refreshTrends = h(
    'button',
    { type: 'button', class: 'btn quiet', on: { click: () => refresh('examples') } },
    'ค้นหลักฐานของช่องนี้'
  );
  const feedback = h('small', { class: 'sub', role: 'status' });
  let refreshing = false;
  function reviewForm(v) {
    if (!v.review) return null;
    const text = h('textarea', {
      class: 'field',
      rows: 2,
      maxlength: 400,
      'aria-label': 'แนวทางที่ตรวจจากเอกสารทางการ',
      placeholder: 'แนวทางภาษาไทยที่ตรวจแล้ว หรือเว้นว่างเมื่อหลักการเดิมยังใช้ได้',
    });
    const status = h('small', { role: 'status' });
    const accept = h(
      'button',
      {
        type: 'button',
        class: 'btn',
        on: {
          click: async () => {
            accept.disabled = true;
            try {
              await api('/app/api/caption-rules/' + v.platform + '/review', {
                method: 'POST',
                body: JSON.stringify({ signature: v.review.signature, guidance: text.value }),
              });
              await loadGuide();
            } catch (e) {
              status.textContent = e.message;
              accept.disabled = false;
            }
          },
        },
      },
      'ยืนยันหลังตรวจแหล่งทางการ'
    );
    return h(
      'details',
      {},
      h('summary', {}, 'ตรวจถ้อยคำที่เปลี่ยน'),
      v.review.excerpts.map((t) => h('p', {}, t)),
      v.review.effective ? h('small', {}, 'วันที่มีผล ' + v.review.effective) : null,
      text,
      accept,
      status
    );
  }
  function showEvidence() {
    const v = guide?.rules?.[current];
    if (!v) return;
    const candidates = guide.hashtags?.[current] || [],
      chart = guide.hashtag_sources?.[current];
    const eList = receipts[current]?.evidence || candidates;
    tagInfo.hidden = false;
    const used = new Set((field.value.match(/#[\p{L}\p{M}\p{N}_]+/gu) || []).map((t) => t.toLowerCase()));
    const relevant = eList.filter((e) => used.has(e.tag.toLowerCase()));
    const evidenceList = relevant.length ? relevant : candidates;
    put(
      tagInfo,
      h(
        'small',
        { class: 'sub' },
        evidenceList.length
          ? relevant.length
            ? 'ที่มาของแท็กในแคปชัน'
            : 'แท็กที่ตรงกับคลิปและมีหลักฐานใน ' + names[current]
          : 'ยังไม่พบแท็กที่มีหลักฐานว่ากำลังนิยมและตรงกับคลิปนี้ใน ' +
              names[current] +
              ' · ใช้แคปชันแบบไม่มีแท็กได้'
      ),
      ...evidenceList
        .slice(0, 6)
        .map((e) =>
          h(
            'div',
            {},
            h('a', { href: e.source_url, target: '_blank', rel: 'noopener noreferrer' }, e.tag),
            ' · ' +
              (e.signal === 'usage_growth'
                ? e.before.toLocaleString() +
                  ' → ' +
                  e.after.toLocaleString() +
                  ' ' +
                  e.unit +
                  ' ตั้งแต่ ' +
                  fmtD(e.since)
                : e.signal === 'chart_posts'
                  ? 'พบใน ' +
                    e.posts +
                    (current === 'youtube'
                      ? ' Shorts ที่ติดชาร์ตไทย'
                      : ' บัญชีที่มีวิดีโอติดชาร์ต TikTok ไทย')
                  : 'อันดับ ' + e.rank + ' ในรายการไทย') +
              ' · ' +
              fmtD(e.observed_at)
          )
        ),
      chart?.problem
        ? h(
            'small',
            { class: 'sub' },
            'อัปเดต ' +
              chart.name +
              ' ไม่สำเร็จ' +
              (chart.observed_at ? ' · ข้อมูลล่าสุด ' + fmtD(chart.observed_at) : '')
          )
        : null
    );
    const { official, studio } = v.rules,
      ex = (guide.trends.examples || []).filter((e) => e.platform === current),
      analysis = guide.experiments[current];
    ruleSummary.textContent = 'กฎตรวจล่าสุด ' + (fmtD(v.checked_at) || 'รอตรวจ') + ' · ' + names[current];
    put(
      details,
      h('div', {}, 'กฎฉบับ ' + v.version + ' · ' + v.change_note),
      v.effective_at ? h('small', {}, 'มีผล ' + String(v.effective_at).slice(0, 10)) : '',
      h(
        'div',
        {},
        'ข้อกำหนดที่ยืนยันได้ · ' +
          [
            official.length ? 'ความยาว ' + official.length + ' หน่วย' : '',
            official.tagCap ? 'เพดานแท็ก ' + official.tagCap : '',
            ...official.advice,
          ]
            .filter(Boolean)
            .join(' · ')
      ),
      h(
        'div',
        {},
        'ใช้ได้ถึง ' +
          Math.min(studio.maxTags, official.tagCap ?? Infinity) +
          ' แท็กเมื่อมีหลักฐาน · ' +
          studio.style
      ),
      v.problem
        ? h('div', { class: 'err' }, 'ตรวจครั้งล่าสุด ' + fmtD(v.attempted_at) + ' · ' + v.problem)
        : '',
      h(
        'div',
        { class: 'actions' },
        v.sources.map((u, i) =>
          h(
            'a',
            { href: u, target: '_blank', rel: 'noopener noreferrer' },
            ({
              instagram: ['ประกาศจาก Instagram', 'ศูนย์ช่วยเหลือ Instagram'],
              youtube: ['ข้อกำหนดชื่อ Shorts', 'นโยบายแฮชแท็ก YouTube'],
            }[current] || [])[i] || new URL(u).hostname
          )
        )
      ),
      v.rules.reviewed_guidance ? h('small', {}, v.rules.reviewed_guidance) : null,
      reviewForm(v),
      h(
        'div',
        {},
        'ตัวอย่างการเขียน' + (guide.trends.checked_at ? ' · ค้นเมื่อ ' + fmtD(guide.trends.checked_at) : '')
      ),
      ex.length
        ? ex.map((e) =>
            h(
              'div',
              {},
              h('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer' }, e.technique),
              ' · ' + fmtD(e.checked_at),
              ' · ' +
                (e.scope === 'hashtag' ? 'แฮชแท็ก' : 'โพสต์') +
                ' ' +
                Object.entries(e.metrics || {})
                  .map(([k, n]) => k + ' ' + n)
                  .join(' · ')
            )
          )
        : h('small', { class: 'sub' }, 'ยังไม่มีตัวอย่างไทยที่ตรงกับคลิปและช่องนี้'),
      h(
        'small',
        { class: 'sub' },
        analysis
          ? analysis.suggestion +
              ' · ' +
              analysis.posts
                .map((p) => p.topic + ' (' + p.age_hours + ' ชม., ' + analysis.metric + ' ' + p.value + ')')
                .join(' / ')
          : 'ผลโพสต์หัวข้อใกล้กันที่อายุเทียบกันได้ · ยังไม่มีข้อมูล'
      ),
      h('div', { class: 'actions' }, refreshRules, refreshTrends),
      feedback
    );
  }
  async function loadGuide() {
    try {
      guide = await api(path + '/guide');
      if (!node.isConnected) return;
      showEvidence();
      showSource();
      controls();
      if (guide.trends.latest?.problem) feedback.textContent = guide.trends.latest.problem;
      if ((guide.rule_run || guide.trends.latest?.state === 'running') && !refreshing) {
        refreshing = true;
        refreshRules.disabled = refreshTrends.disabled = true;
        feedback.textContent = 'กำลังตรวจการค้นหาตัวอย่างเดิม…';
        try {
          if (guide.rule_run) await followSearch(guide.rule_run, true);
          if (guide.trends.latest?.state === 'running') await followSearch(guide.trends.latest.id);
          if (node.isConnected) await loadGuide();
          feedback.textContent = 'ตรวจงานเดิมแล้ว';
        } catch (e) {
          feedback.textContent = e.message;
        } finally {
          refreshing = false;
          refreshRules.disabled = refreshTrends.disabled = false;
        }
      }
    } catch (e) {
      ruleSummary.textContent = 'กฎและตัวอย่าง · โหลดไม่สำเร็จ';
      put(details, h('button', { class: 'btn', on: { click: loadGuide } }, 'ลองโหลดรายละเอียดอีกครั้ง'));
    }
  }
  async function refresh(kind) {
    if (refreshing) return;
    if (
      kind === 'examples' &&
      !confirm(
        'ค้นตัวอย่างด้วย Firecrawl สูงสุด ' +
          guide.trend_credits +
          ' เครดิตต่อคำขอ ใช้ผลเดิมเมื่อมีแคช ยืนยันการค้นหาหรือไม่?'
      )
    )
      return;
    refreshing = true;
    refreshRules.disabled = refreshTrends.disabled = true;
    feedback.textContent = 'กำลังตรวจข้อมูล…';
    try {
      const r = await draftPost(
        kind === 'rules' ? '/app/api/caption-rules/refresh' : path + '/examples',
        kind === 'rules' ? {} : { confirm_credits: guide.trend_credits, platform: current }
      );
      if (kind === 'rules' && r.state === 'running') await followSearch(r.id, true);
      if (r.search?.state === 'running') {
        feedback.textContent = 'กำลังตรวจการค้นหาเดิม…';
        await followSearch(r.search.id);
      }
      await loadGuide();
      feedback.textContent =
        r.search?.problem ||
        (r.search?.cached ? 'ใช้ข้อมูลที่ตรวจไว้เมื่อ ' + fmtD(r.search.checked_at) : 'ตรวจเสร็จแล้ว');
    } catch (e) {
      feedback.textContent = e.message;
    } finally {
      refreshing = false;
      refreshRules.disabled = refreshTrends.disabled = false;
    }
  }
  async function followSearch(id, rules = false) {
    while (node.isConnected) {
      await new Promise((ok) => setTimeout(ok, 3000));
      const r = await api((rules ? '/app/api/caption-rules/refresh/' : path + '/examples/') + id);
      if (r.state !== 'running') {
        if (r.problem) throw Error(r.problem);
        return;
      }
    }
  }
  function showSource() {
    if (!guide) return;
    const clear = () => {
      sourceImage = null;
      showSource();
    };
    if (sourceImage) {
      put(
        source,
        h('img', {
          src: sourceImage.url,
          alt: 'ภาพที่จะส่งให้โมเดล',
          style: 'max-height:130px;max-width:100%',
        }),
        h('button', { type: 'button', class: 'btn quiet', on: { click: clear } }, 'นำภาพออก')
      );
      return;
    }
    const link = guide.thumbnail;
    const use = h(
      'button',
      {
        type: 'button',
        class: 'btn quiet',
        on: {
          click: () => {
            if (link) sourceImage = { kind: 'thumbnail', url: link };
            else
              try {
                const video = node.closest('.clip-layout')?.querySelector('video');
                if (!video?.videoWidth || video.readyState < 2) throw Error();
                const ratio = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight)),
                  canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(video.videoWidth * ratio));
                canvas.height = Math.max(1, Math.round(video.videoHeight * ratio));
                canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                sourceImage = { kind: 'frame', url: canvas.toDataURL('image/jpeg', 0.7) };
              } catch {
                note.textContent = 'เล่นคลิปแล้วหยุดที่เฟรมที่ต้องการ หรือสร้างจากข้อความได้';
                return;
              }
            showSource();
          },
        },
      },
      link ? 'แนบภาพตัวอย่างของคลิป' : 'แนบเฟรมที่หยุดอยู่'
    );
    put(
      source,
      h('small', { class: 'sub' }, 'ใช้ชื่อคลิป บทหรือแคปชันต้นทางที่มี'),
      link || guide.frame_available ? use : ''
    );
  }
  put(
    node,
    h('h3', {}, 'แคปชันสำหรับโพสต์'),
    modelBox,
    languageGroup,
    settings,
    h('div', { class: 'actions', 'data-caption-batch': '' }, useBatch, batchInfo),
    tabs,
    policy,
    field,
    count,
    tagInfo,
    proposal,
    h('div', { class: 'actions' }, make, all),
    h('div', { class: 'actions' }, saveBtn, copy),
    note,
    evidence
  );
  show();
  async function loadModel(force = false) {
    try {
      const data = await api('/app/api/studio/openai-models' + (force ? '?refresh=1' : ''));
      if (!node.isConnected) return;
      const brain = brainControls(
        data.models,
        data.default_model,
        [],
        null,
        data.model_catalog,
        'สมอง OpenAI สำหรับแคปชัน',
        null,
        'ms.caption_brain'
      );
      model = brain.modelSel;
      model.addEventListener('change', controls);
      model.addEventListener('catalogchange', controls);
      put(modelBox, h('label', {}, 'สมอง OpenAI', model), brain.refreshBtn, brain.notice);
      controls();
    } catch {
      if (node.isConnected)
        put(
          modelBox,
          h('span', { class: 'err' }, 'โหลดรายชื่อโมเดลไม่สำเร็จ'),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              on: {
                click: (e) => {
                  e.currentTarget.disabled = true;
                  loadModel(true);
                },
              },
            },
            'อัปเดตรายชื่อโมเดล'
          )
        );
    }
  }
  async function save(approveVoice = false) {
    if (pending || saving) {
      note.textContent = 'รอผลคำขอเดิมก่อนบันทึกหรือโพสต์';
      return false;
    }
    if (!Object.keys(edits).length) return true;
    saving = true;
    controls();
    try {
      const r = await api(path, {
        method: 'PATCH',
        body: JSON.stringify({
          captions: edits,
          request_ids: lineage,
          audience: audience.value,
          approve_voice: approveVoice,
        }),
      });
      Object.assign(ep.captions, r.captions);
      for (const p of Object.keys(edits))
        if (batch) {
          delete batch.captions[p];
          batch.skipped[p] = true;
        }
      edits = {};
      remember();
      note.textContent = 'บันทึกแคปชันแล้ว';
      return true;
    } catch (e) {
      note.textContent = e.message;
      return false;
    } finally {
      saving = false;
      show();
    }
  }
  async function applyBatch() {
    if (!batch || saving || pending) return;
    const selected = { ...batch.captions },
      id = batch.id;
    if (!Object.keys(selected).length) return;
    saving = true;
    controls();
    try {
      const result = await api(path, {
        method: 'PATCH',
        body: JSON.stringify({
          captions: selected,
          apply_batch: id,
          expected_saved: batch.expected,
          approve_voice: true,
          audience: audience.value,
        }),
      });
      Object.assign(ep.captions, result.captions);
      for (const p of Object.keys(selected)) {
        delete edits[p];
        delete offers[p];
        delete lineage[p];
      }
      batch = null;
      remember();
      note.textContent = 'ใช้และบันทึกแคปชันแล้ว ' + Object.keys(selected).length + ' ช่อง';
    } catch (e) {
      note.textContent = e.message || 'บันทึกไม่สำเร็จ ลองใช้ชุดเดิมอีกครั้งได้';
      if (e.status === 409 && e.body?.latest_saved) {
        pending = id;
        remember();
        await check();
        note.textContent = 'ฉบับที่บันทึกหรือหลักฐานเปลี่ยนแล้ว ตรวจแคปชันล่าสุดก่อนกดใช้อีกครั้ง';
      }
    } finally {
      saving = false;
      show();
    }
  }
  function finish(job) {
    if (!node.isConnected) return;
    const jobLanguage = job.language === 'en' ? 'en' : 'th';
    if (job.id !== seen && selectedLanguage() !== jobLanguage) {
      languageGroup.querySelector('input[value="' + jobLanguage + '"]').checked = true;
      remember();
    }
    if (job.state === 'submitting' || job.state === 'pending') {
      const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(job.created_at)) / 1000));
      note.textContent =
        (job.error ||
          (job.provider_state === 'queued'
            ? 'รอคิว OpenAI'
            : job.provider_state === 'in_progress'
              ? 'OpenAI กำลังเขียน'
              : 'กำลังตรวจคำขอเดิม')) +
        ' · ' +
        Math.floor(seconds / 60) +
        ' นาที ' +
        (seconds % 60) +
        ' วินาที';
      schedule(4500);
      return;
    }
    pending = ep.caption_request_id = null;
    seen = job.id;
    if (job.state === 'done') {
      const whole = job.platforms.length === channels.length;
      const skipped = whole && batch?.id === job.id ? batch.skipped : {};
      if (whole) batch = { id: job.id, captions: {}, expected: {}, skipped };
      for (const [p, text] of Object.entries(job.captions)) {
        const previous = receipts[p];
        receipts[p] = { id: job.id, text, evidence: job.hashtag_evidence?.[p] || [] };
        if (job.reviewed_platforms?.includes(p)) {
          if (previous?.id === job.id && edits[p] === previous.text) delete edits[p];
          if (offers[p]?.id === job.id) delete offers[p];
          if (job.latest_saved?.[p] != null) ep.captions[p] = job.latest_saved[p];
          continue;
        }
        if (whole && skipped[p]) continue;
        if (whole) {
          batch.captions[p] = text;
          batch.expected[p] = job.latest_saved?.[p] ?? null;
        } else if (batch) {
          delete batch.captions[p];
          batch.skipped[p] = true;
        }
        const latest = job.latest_saved?.[p] ?? ep.captions[p] ?? '';
        if (
          (edits[p] !== undefined && !(previous?.id === job.id && edits[p] === previous.text)) ||
          (job.baseline && job.baseline[p] !== latest)
        ) {
          offers[p] = { text, id: job.id };
        } else {
          edits[p] = text;
          lineage[p] = job.id;
          delete offers[p];
        }
        ep.captions[p] = latest;
      }
      if (batch && !Object.keys(batch.captions).length) batch = null;
      note.textContent = Object.keys(offers).length
        ? 'มีผลใหม่ให้เลือกเทียบกับฉบับที่แก้'
        : 'สร้างแคปชัน' + (jobLanguage === 'en' ? 'ภาษาอังกฤษ' : 'ภาษาไทย') + 'ด้วย ' + job.model + ' แล้ว';
    } else note.textContent = job.error || 'สร้างแคปชันไม่สำเร็จ';
    remember();
    show();
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(check, ms);
  }
  async function check() {
    if (!node.isConnected || !pending) return;
    const id = pending;
    try {
      const job = await api(path + '/requests/' + id);
      if (pending === id) finish(job);
    } catch (e) {
      if (!node.isConnected || pending !== id) return;
      if (e.status === 404 && ++initialReads >= 3) {
        if (batch?.id === id) batch = null;
        pending = ep.caption_request_id = null;
        remember();
        controls();
        note.textContent = 'ไม่พบคำขอเดิม กดสร้างได้เมื่อพร้อม';
      } else {
        note.textContent = 'ยังอ่านผลไม่ได้ กำลังตรวจคำขอเดิม';
        if (e.status !== 401) schedule(6000);
      }
    }
  }
  async function generate(selected) {
    if (pending || saving || !model?.value) return;
    pending = crypto.randomUUID();
    initialReads = 0;
    remember();
    controls();
    note.textContent = 'กำลังส่งคำขอไปยัง OpenAI…';
    try {
      finish(
        await api(path + '/requests', {
          method: 'POST',
          body: JSON.stringify({
            request_id: pending,
            model: model.value,
            platforms: selected,
            language: selectedLanguage(),
            style: style.value,
            audience: audience.value,
            preview: sourceImage?.kind || 'none',
            ...(sourceImage?.kind === 'frame' ? { frame: sourceImage.url } : {}),
          }),
        })
      );
    } catch (e) {
      if (!node.isConnected) return;
      if (e.body?.active_id) {
        pending = e.body.active_id;
        remember();
        check();
        return;
      }
      if ((e.status && e.status < 500) || (e.status === 503 && e.body?.error)) {
        pending = null;
        remember();
        controls();
        note.textContent = e.message;
      } else {
        note.textContent = 'กำลังตรวจคำขอเดิมหลังการเชื่อมต่อสะดุด';
        schedule(5000);
      }
    }
  }
  loadModel();
  loadGuide();
  if (pending) {
    note.textContent = 'กำลังตรวจคำขอสร้างแคปชันเดิม';
    schedule(0);
  }
  return { node, save };
}
