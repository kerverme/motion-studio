'use strict';

// One owner workspace, one current run. GETs restore the search; only a submit can open a new one.
function trendSearchPanel(settings, chooseTopic) {
  const root = '/app/api/studio/trends',
    slot = 'ms.trend.search.v1';
  let memory = {},
    hasModelPreference = false;
  try {
    hasModelPreference = !!localStorage.getItem('ms.trend_brain');
    const saved = localStorage.getItem(slot);
    if (saved) memory = JSON.parse(saved) || {};
    else {
      const legacy = JSON.parse(sessionStorage.getItem('ms.trend_research_pending') || 'null');
      if (legacy?.request_id) memory = { request: legacy, query: legacy.query };
    }
  } catch {}
  const remember = (changes) => {
    Object.assign(memory, changes);
    try {
      localStorage.setItem(slot, JSON.stringify(memory));
    } catch {}
  };
  const query = h('input', {
    class: 'field',
    type: 'text',
    required: true,
    minlength: 2,
    maxlength: 400,
    'aria-label': 'เรื่องที่อยากค้นหา',
    placeholder: 'หาคอนเทนต์ viral',
  });
  query.value = memory.query || '';
  const brain = brainControls(
    settings.models || [],
    settings.research_model,
    [],
    null,
    settings.model_catalog,
    'สมองค้นหาเทรนด์',
    null,
    'ms.trend_brain'
  );
  const model = brain.modelSel;
  const submit = h('button', { class: 'btn primary', type: 'submit', disabled: true }, 'ค้นหาเทรนด์');
  const modelNotice = h('small', { class: 'sub', hidden: true });
  const state = h('div', { class: 'sub', role: 'status', 'aria-live': 'polite' });
  const resume = h('button', { type: 'button', class: 'btn quiet', hidden: true }, 'ตรวจคำขอเดิม');
  const provenance = h('div', { class: 'sub' });
  const results = h('div', { 'aria-label': 'ผลค้นหาเทรนด์' });
  const form = h(
    'form',
    { class: 'research-panel', 'aria-label': 'ค้นหาเทรนด์' },
    h('h3', {}, 'ค้นหาเทรนด์'),
    h('label', { class: 'control-label' }, 'เรื่องที่อยากค้นหา', query),
    h('div', { class: 'research-actions' }, h('label', { class: 'control-label' }, 'โมเดล', model), submit),
    modelNotice,
    h('small', { class: 'sub' }, '5 ไอเดียจากเว็บ · Firecrawl สูงสุด 25 เครดิตต่องาน และ OpenAI Web Search'),
    state,
    provenance,
    resume,
    results
  );
  let reading = false,
    busy = true,
    timer,
    displayed = null,
    lastResult = null,
    missingReads = 0,
    retryInitial = false;
  const active = (j) => j && ['running', 'queued'].includes(j.status);
  const live = () => form.isConnected;
  const refreshControls = () => {
    submit.disabled =
      busy ||
      reading ||
      !settings.enabled ||
      !model.value ||
      model.dataset.catalogSource === 'fallback' ||
      query.value.trim().length < 2;
    query.disabled = model.disabled = busy || reading;
    modelNotice.textContent = !model.value
      ? 'กรุณาเลือกโมเดลที่บัญชีใช้ได้'
      : model.dataset.catalogSource === 'fallback'
        ? 'ยังตรวจรายชื่อโมเดลกับ OpenAI ไม่สำเร็จ'
        : model.dataset.catalogSource === 'cached'
          ? 'กำลังใช้รายชื่อโมเดลที่ตรวจสอบไว้ล่าสุด'
          : '';
    modelNotice.hidden = busy || !modelNotice.textContent;
    put(
      submit,
      ...(busy ? [h('span', { class: 'spin', 'aria-hidden': 'true' }), 'กำลังค้นหาเทรนด์…'] : ['ค้นหาเทรนด์'])
    );
  };
  query.addEventListener('input', () => {
    remember({ query: query.value });
    refreshControls();
  });
  model.addEventListener('change', () => {
    hasModelPreference = true;
    refreshControls();
  });
  function showSavedModel(id) {
    if (!id) return;
    if (![...model.options].some((option) => option.value === id)) {
      const option = new Option(id, id);
      option.dataset.savedJob = '1';
      model.add(option);
    }
    model.value = id;
  }
  model.addEventListener('catalogchange', () => {
    if (active(displayed)) showSavedModel(displayed.model || displayed.request?.model);
    refreshControls();
  });
  function sourceLink(source, index, showTitle = false) {
    try {
      const url = new URL(source.url);
      if (['https:', 'http:'].includes(url.protocol))
        return h(
          'a',
          { href: url.href, target: '_blank', rel: 'noopener noreferrer' },
          showTitle === true && source.title && source.title !== source.url
            ? source.title
            : showTitle === true
              ? url.hostname
              : 'แหล่ง ' + (index + 1) + ' · ' + url.hostname
        );
    } catch {}
    return null;
  }
  function showList(job, previous) {
    if (!job) {
      put(results);
      return;
    }
    const list =
      job.results ||
      (job.trends || []).map((t) => ({
        title: t.title,
        reason: t.summary,
        sources: [{ url: t.url, title: t.title }],
      }));
    put(
      results,
      h('h4', {}, previous ? 'ผลค้นหาครั้งก่อน' : 'ผลค้นหา'),
      h(
        'small',
        { class: 'sub' },
        [
          job.query || job.request?.query,
          generationModelLabel(job.model || job.request?.model || ''),
          fmtD(job.finished_at || job.created_at),
        ]
          .filter(Boolean)
          .join(' · ')
      ),
      list.length
        ? h(
            'ol',
            { class: 'trend-top-five' },
            list
              .slice(0, 5)
              .map((item) =>
                h(
                  'li',
                  {},
                  h(
                    'button',
                    { class: 'trend-pick', type: 'button', on: { click: () => chooseTopic(item) } },
                    item.title
                  ),
                  h('div', {}, item.reason),
                  h('div', { class: 'sub' }, (item.sources || []).map(sourceLink))
                )
              )
          )
        : h('div', { class: 'sub' }, 'ยังไม่มีไอเดียที่มีแหล่งข้อมูลรองรับ')
    );
  }
  function present(job) {
    const displayedOnce = !!displayed;
    displayed = job;
    busy = !!active(job);
    resume.hidden = !(job?.status === 'failed' && job.can_resume_openai);
    put(provenance);
    if (job) {
      if (busy || !query.value) {
        query.value = job.query || job.request?.query || query.value;
        remember({ query: query.value });
      }
      const selected = job.model || job.request?.model;
      if (
        (busy || (!displayedOnce && model.value && !hasModelPreference)) &&
        selected &&
        (busy || [...model.options].some((o) => o.value === selected))
      ) {
        showSavedModel(selected);
      }
      const msg = { queued: 'รอคิว', in_progress: 'กำลังประมวลผล', retry_read: 'กำลังตรวจคำขอ OpenAI เดิม' }[
        job.provider_status
      ];
      const count = (job.results || job.trends || []).length;
      state.textContent = busy
        ? (job.stage || job.details?.openai_stage
            ? 'OpenAI ' + (msg || 'กำลังตรวจคำขอเดิม')
            : 'กำลังค้นข้อมูลจากเว็บ') + ' · กลับมาดูงานเดิมได้'
        : job.error ||
          (job.status === 'partial'
            ? count
              ? 'พบ ' + count + ' จาก 5 เรื่องที่มีแหล่งยืนยัน'
              : 'ยังไม่มีหัวข้อที่ยืนยันได้ตามคำค้น'
            : job.status === 'done'
              ? 'ค้นหาเสร็จแล้ว'
              : 'งานค้นหาจบแล้ว');
      if (!busy) {
        const report = job.source_report;
        const provider =
          report?.openai_sources > 0
            ? report.firecrawl_sources > 0
              ? 'ใช้แหล่งจาก Firecrawl และ OpenAI Web Search'
              : 'ใช้แหล่งจาก OpenAI Web Search'
            : report?.openai_searches > 0
              ? 'OpenAI Web Search ค้นแล้ว แต่ไม่มีลิงก์จากเครื่องมือให้ยืนยัน'
              : '';
        const warnings = (job.warnings || []).map((w) =>
          typeof w === 'string' && /^Firecrawl HTTP (\d{3});/.test(w)
            ? 'Firecrawl อ่านแหล่งข้อมูลไม่ได้ (HTTP ' + w.match(/\d{3}/)[0] + ')'
            : w
        );
        const leads = job.source_leads || [];
        put(
          provenance,
          [provider, ...warnings].filter(Boolean).join(' · '),
          leads.length
            ? h(
                'details',
                {},
                h('summary', {}, 'แหล่งที่ค้นพบ ' + leads.length + ' แห่ง'),
                h(
                  'ul',
                  {},
                  leads.map((s) => h('li', {}, sourceLink(s, 0, true)))
                )
              )
            : null
        );
      }
      if (!busy && job.results?.length) lastResult = job;
    } else state.textContent = settings.enabled ? '' : 'ยังไม่ได้เปิดบริการค้นหาเทรนด์';
    const retired = model.querySelector('option[data-saved-job]');
    if (!busy && retired) {
      retired.remove();
      model.value = '';
    }
    const previous =
      busy || (!job?.results?.length && !job?.trends?.length && lastResult && lastResult.id !== job?.id);
    showList(previous ? lastResult : job, previous);
    refreshControls();
  }
  const again = (ms = 2800) => {
    clearTimeout(timer);
    if (live()) timer = setTimeout(read, ms);
  };
  async function read() {
    if (!live() || reading) return;
    reading = true;
    let delay = 0;
    try {
      // The server owns run state even if local storage was cleared or a second tab started the job.
      const data = await api(root + '/current');
      if (!live()) return;
      let current = data.current;
      lastResult = data.last_result || (!active(current) && current?.results?.length ? current : lastResult);
      if (memory.request) {
        try {
          const own = await api(root + '/runs/' + memory.request.request_id);
          // Another tab may already have started the next search while this tab was away.
          if (!active(current) || active(own)) current = own;
          else remember({ request: null });
        } catch (e) {
          if (e.status !== 404) throw e;
          if (active(current)) {
            remember({ request: null });
            present(current);
            delay = 2800;
            return;
          }
          if (++missingReads < 3) throw e;
          retryInitial = memory.request.mode === 'web_top5';
          if (!retryInitial) remember({ request: null });
          present(current);
          busy = false;
          state.textContent = retryInitial
            ? 'ยังไม่พบคำขอที่ส่ง หากต้องการค้นต่อให้กดค้นหาอีกครั้ง ระบบจะใช้รหัสเดิม'
            : 'ยังไม่พบงานจากหน้าค้นหารุ่นก่อนในระบบ';
          return;
        }
      }
      if (!live()) return;
      if (!active(current)) remember({ request: null });
      present(current);
      if (active(current)) delay = 2800;
    } catch (e) {
      if (!live()) return;
      busy = true;
      state.textContent = 'ตรวจงานเดิมยังไม่สำเร็จ กำลังเชื่อมต่ออีกครั้ง';
      showList(lastResult, true);
      delay = 4500;
      if (e.status === 401) {
        state.textContent = 'เซสชันหมดอายุ เข้าสู่ระบบอีกครั้งเพื่อติดตามงานเดิม';
        delay = 0;
      }
    } finally {
      reading = false;
      if (live()) {
        refreshControls();
        if (delay) again(delay);
      }
    }
  }
  resume.addEventListener('click', async () => {
    if (!displayed || busy || reading || resume.hidden) return;
    const job = displayed;
    busy = true;
    reading = true;
    resume.hidden = true;
    refreshControls();
    try {
      await api(root + '/runs/' + job.id + '/retry', {
        method: 'POST',
        body: JSON.stringify({ replace_cancelled: false }),
      });
      if (live()) present({ ...job, status: 'queued', error: null });
    } catch (e) {
      if (live()) state.textContent = e.message;
    } finally {
      reading = false;
      if (live()) {
        refreshControls();
        again(0);
      }
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || busy || reading) return;
    const same =
      retryInitial &&
      memory.request?.mode === 'web_top5' &&
      memory.request.query === query.value.trim() &&
      memory.request?.model === model.value;
    const request = same
      ? memory.request
      : { request_id: crypto.randomUUID(), query: query.value.trim(), model: model.value, mode: 'web_top5' };
    missingReads = 0;
    retryInitial = false;
    remember({ request, query: request.query });
    busy = true;
    reading = true;
    refreshControls();
    if (displayed?.results?.length) lastResult = displayed;
    showList(lastResult, true);
    put(provenance);
    state.textContent = 'กำลังส่งคำค้น…';
    try {
      const job = await api(root + '/refresh', { method: 'POST', body: JSON.stringify(request) });
      if (live()) present({ ...request, ...job });
    } catch (e) {
      if (!live()) return;
      if ([400, 401, 403, 422].includes(e.status) || (e.status === 503 && e.body?.error)) {
        busy = false;
        // The ended login says nothing about an earlier try of the same request.
        if (same && e.status === 401) retryInitial = true;
        else remember({ request: null });
        state.textContent = e.message;
        return;
      }
      state.textContent = 'กำลังตรวจว่าระบบรับคำขอเดิมแล้วหรือยัง';
    } finally {
      reading = false;
      if (live()) {
        refreshControls();
        if (busy) again(0);
      }
    }
    if (live() && !busy) again(0);
  });
  refreshControls();
  setTimeout(() => {
    if (live()) void read();
  }, 0);
  return form;
}
