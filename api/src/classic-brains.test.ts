import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';

// Mock keys only; every provider request below goes to a local function, never the network.
process.env.MOTION_LLM_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'mock-openai';
process.env.ANTHROPIC_API_KEY = 'mock-anthropic';
process.env.GEMINI_API_KEY = 'mock-gemini';
delete process.env.FIRECRAWL_API_KEY;
const {plannerAdapters} = await import('./studio.js');
const {documentedModels, levels, checkEffort} = await import('./lemo-effort.js');
const {parseClassicBrains, draftBrains, addStage, drawingHandoff, brainSummary, modelLabel, sameClassicBrains} = await import('./classic-brains.js');
const {geminiContents, geminiUsage, geminiRequest, adaptiveThinking, boundThinking, thinksByDefault} = await import('./planner-providers.js');
const {turnCost, quoteCosts, completedCosts, modelPricing, THB_PER_USD} = await import('./clip-costs.js');
const {checkpointSubmission} = await import('./classic-recovery.js');
const {createSceneCatalog} = await import('./lemo-scene-models.js');

const providers = ['openai', 'anthropic', 'gemini'] as const;
const roles = ['writing', 'drawing'] as const;

// Builds one adapter turn and returns the exact request body the provider would receive.
async function wire(provider: typeof providers[number], model: string, level: string, role: 'writing' | 'drawing', force?: string) {
  const active: any = {planner: provider, brains: true, fc: false, ws: false, creative: true, drawing: true, ...(role === 'drawing' ? {drawingEffort: level} : {})};
  let body: any;
  if (provider === 'openai') {
    const conv = plannerAdapters.openai('system', [{role: 'user', content: 'start'}], model, role === 'writing' ? level : 'high', active,
      (async (b: any) => { body = b; return {id: 'resp_x', status: 'completed', output: [], usage: {}}; }) as any, undefined, role);
    await conv.turn(force as any);
  } else if (provider === 'anthropic') {
    const conv = plannerAdapters.anthropic('system', [{role: 'user', content: 'start'}], model, active,
      (async (b: any) => { body = b; return {id: 'msg_x', content: [], stop_reason: 'end_turn', usage: {}}; }) as any, role === 'writing' ? level : 'high', role);
    await conv.turn(force as any);
  } else {
    const conv = plannerAdapters.gemini('system', [{role: 'user', content: 'start'}], model, active,
      async (b: any) => { body = b; return {responseId: 'gem_x', candidates: [{content: {role: 'model', parts: [{text: 'ok'}]}, finishReason: 'STOP'}], usageMetadata: {}}; },
      role === 'writing' ? level : 'high', role);
    await conv.turn(force as any);
  }
  return body;
}

test('every documented provider × model × reasoning level reaches the request with its native parameter', async () => {
  let combos = 0;
  for (const provider of providers) for (const model of documentedModels(provider)) for (const role of roles) {
    const offered = levels(provider, model, role, 'classic');
    if (!offered.length) continue;
    const wireValues = new Map<string, string>();
    for (const level of offered) {
      checkEffort({provider, model, reasoning: level}, role, 'classic');
      const body = await wire(provider, model, level, role);
      combos++;
      if (provider === 'openai') {
        assert.equal(body.model, model);
        assert.equal(body.reasoning.effort, level, `${model} ${role} ${level}`);
        wireValues.set(level, body.reasoning.effort);
      } else if (provider === 'anthropic') {
        assert.equal(body.model, model);
        assert.equal(body.tool_choice, undefined, 'Claude 5.5 rejects a forced tool while thinking; Studio never sends one');
        assert.equal(JSON.stringify(body).includes('budget_tokens'), false);
        if (level === 'auto') assert.equal(body.output_config, undefined);
        else { assert.equal(body.output_config.effort, level); wireValues.set(level, body.output_config.effort); }
        assert.equal(body.thinking?.type, adaptiveThinking(model) ? 'adaptive' : undefined);
        assert.equal(!!body.thinking?.block_binding, boundThinking(model));
      } else {
        const thinking = body.generationConfig.thinkingConfig;
        if (level === 'auto') assert.equal(thinking, undefined);
        else { assert.deepEqual(thinking, {thinkingLevel: level.toUpperCase()}); wireValues.set(level, thinking.thinkingLevel); }
        assert.equal(JSON.stringify(body).includes('thinkingBudget'), false, 'level and budget together are rejected');
      }
    }
    // No two selectable levels collapse into one wire value (Max is never sent as XHigh).
    assert.equal(new Set(wireValues.values()).size, wireValues.size, `${provider} ${model} ${role}`);
  }
  assert.ok(combos > 200, `swept ${combos} combinations`);
  assert.equal(levels('anthropic', 'claude-opus-5-5', 'drawing', 'classic').includes('light'), false, 'Light is not a documented level');
});

test('Claude 5.6 can write and draw: every level, always-on thinking with the history check, and a list price', () => {
  const prices = {'claude-opus-5-6': {input: 4, output: 20, cache_read: .2, cache_write: 5}, 'claude-sonnet-5-6': {input: 2, output: 10, cache_read: .1, cache_write: 2.5}};
  for (const [model, price] of Object.entries(prices)) {
    assert.ok(documentedModels('anthropic').includes(model), model + ' takes part in the request sweep above');
    for (const role of roles) for (const planner of ['lemo', 'classic'] as const)
      assert.deepEqual(levels('anthropic', model, role, planner), ['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
    assert.deepEqual([adaptiveThinking(model), boundThinking(model), thinksByDefault(model)], [true, true, true]);
    assert.deepEqual(modelPricing(model), price);
  }
  assert.equal(brainSummary({provider: 'anthropic', model: 'claude-opus-5-6', reasoning: 'high'}), 'Claude · Opus 5.6 · High');
});

test('roles get their own stable tools; forced steps use each provider’s native or documented form', async () => {
  const names = (body: any, provider: string) => provider === 'openai' ? body.tools.filter((t: any) => t.type === 'function').map((t: any) => t.name) :
    provider === 'anthropic' ? body.tools.map((t: any) => t.name) : body.tools[0].functionDeclarations.map((t: any) => t.name);
  const sample = {openai: 'gpt-6.2-sol', anthropic: 'claude-opus-5-5', gemini: 'gemini-3.1-pro-preview'} as const;
  for (const provider of providers) {
    const writer = await wire(provider, sample[provider], 'high', 'writing', 'submit_episode');
    const drawer = await wire(provider, sample[provider], 'high', 'drawing');
    assert.ok(names(writer, provider).includes('plan_story'));
    for (const tool of ['draw_scene', 'draw_character', 'save_art', 'approve_artwork']) assert.equal(names(writer, provider).includes(tool), false, `${provider} writer has no ${tool}`);
    assert.deepEqual(names(drawer, provider).sort(), ['approve_artwork', 'draw_character', 'draw_scene', 'save_art']);
    if (provider === 'openai') assert.deepEqual(writer.tool_choice, {type: 'function', name: 'submit_episode'});
    if (provider === 'gemini') assert.deepEqual(writer.toolConfig.functionCallingConfig, {mode: 'ANY', allowedFunctionNames: ['submit_episode']});
    if (provider === 'anthropic') assert.match(JSON.stringify(writer.messages.at(-1)), /requires the submit_episode tool/);
    if (provider === 'gemini') assert.ok(drawer.tools[0].functionDeclarations.every((d: any) => d.parametersJsonSchema && !d.parameters));
    assert.equal(provider === 'openai' && drawer.tools.some((t: any) => t.type === 'web_search'), false, 'the drawing brain never searches');
  }
});

test('Gemini turns keep model parts and thought signatures unchanged and echo function call IDs', async () => {
  const contents: any[] = [{role: 'user', content: 'start'}];
  const bodies: any[] = [];
  const replies = [
    {responseId: 'gem_1', candidates: [{finishReason: 'STOP', content: {role: 'model', parts: [{text: 'PRIVATE', thought: true}, {functionCall: {id: 'fc-1', name: 'draw_scene', args: {scene: {seg: 'a'}}}, thoughtSignature: 'sig-1'}]}}],
      usageMetadata: {promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 50, thoughtsTokenCount: 70}},
    {responseId: 'gem_2', candidates: [{finishReason: 'STOP', content: {role: 'model', parts: [{functionCall: {name: 'save_art', args: {art: 'x'}}}]}}], usageMetadata: {}},
    {responseId: 'gem_3', candidates: [{finishReason: 'STOP', content: {role: 'model', parts: [{text: 'done'}]}}], usageMetadata: {}},
  ];
  const conv = plannerAdapters.gemini('system', contents, 'gemini-3.1-pro-preview', {brains: true, fc: false, ws: false, creative: true, drawing: true, drawingEffort: 'high'} as any,
    async (b: any) => { bodies.push(JSON.parse(JSON.stringify(b))); return replies[bodies.length - 1]; }, 'high', 'drawing');
  const first = await conv.turn();
  assert.deepEqual(first.uses, [{id: 'fc-1', name: 'draw_scene', input: {scene: {seg: 'a'}}}]);
  assert.equal(first.receipt, 'gem_1');
  assert.deepEqual(first.usage, {input_tokens: 400, output_tokens: 120, cache_read_input_tokens: 600, cache_creation_input_tokens: 0});
  conv.results([{id: 'fc-1', content: 'saved'}]);
  const second = await conv.turn();
  assert.deepEqual(bodies[1].contents[1], replies[0].candidates[0].content, 'model turn replayed byte for byte');
  assert.deepEqual(bodies[1].contents[2].parts[0], {functionResponse: {id: 'fc-1', name: 'draw_scene', response: {content: 'saved'}}});
  assert.match(second.uses[0].id, /^gemini-/);
  conv.results([{id: second.uses[0].id, content: 'bad', is_error: true}]);
  await conv.turn();
  assert.deepEqual(bodies[2].contents.at(-1).parts[0], {functionResponse: {name: 'save_art', response: {error: 'bad'}}}, 'synthetic IDs are not sent back');
  assert.deepEqual(geminiContents([{role: 'user', content: 'a'}, {role: 'user', content: [{type: 'input_text', text: 'b'}, {type: 'input_image', image_url: 'data:image/png;base64,AAAA'}]}]),
    [{role: 'user', parts: [{text: 'a'}, {text: 'b'}, {inlineData: {mimeType: 'image/png', data: 'AAAA'}}]}]);
  assert.deepEqual(geminiUsage({promptTokenCount: 10}), {input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0});
});

test('Claude keeps thinking blocks unchanged, keeps tools stable and runs focused repairs as side requests', async () => {
  const messages: any[] = [{role: 'user', content: 'start'}];
  const bodies: any[] = [];
  const thinking = {type: 'thinking', thinking: '', signature: 'sig-a'};
  const replies = [
    {id: 'msg_1', stop_reason: 'tool_use', content: [thinking, {type: 'tool_use', id: 'toolu_1', name: 'draw_character', input: {character: {name: 'A'}}}], usage: {input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2}},
    {id: 'msg_2', stop_reason: 'tool_use', content: [{type: 'thinking', thinking: '', signature: 'sig-b'}, {type: 'tool_use', id: 'toolu_2', name: 'draw_scene', input: {scene: {seg: 'x'}}}], usage: {}},
    {id: 'msg_3', stop_reason: 'refusal', content: [], usage: {input_tokens: 1}},
  ];
  const active: any = {brains: true, fc: false, ws: false, creative: true, drawing: true, drawingEffort: 'max'};
  const conv = plannerAdapters.anthropic('system', messages, 'claude-opus-5-5', active, async (b: any) => { bodies.push(JSON.parse(JSON.stringify(b))); return replies[bodies.length - 1]; }, 'high', 'drawing');
  const first = await conv.turn();
  assert.equal(first.receipt, 'msg_1');
  conv.results([{id: 'toolu_1', content: 'saved'}]);
  // A focused repair is answered outside the transcript, so no thinking block is replayed out of context.
  const focused = await conv.turn('draw_scene', [{role: 'user', content: 'repair x'}], new Set(['draw_scene']));
  assert.equal(focused.uses[0].name, 'draw_scene');
  assert.deepEqual(bodies[1].tools, bodies[0].tools, 'tool definitions never change between turns');
  assert.equal(bodies[1].messages.length, 1);
  conv.results([{id: 'toolu_2', content: 'repaired'}]);
  assert.equal(messages.length, 4);
  assert.match(messages[3].content, /focused step outside this transcript/);
  const refused = await conv.turn();
  assert.equal(refused.stop, 'refusal');
  assert.deepEqual(bodies[2].messages[1].content[0], thinking, 'thinking block replayed unchanged');
  assert.equal(bodies[2].output_config.effort, 'max');
  assert.deepEqual(bodies[2].thinking, {type: 'adaptive', block_binding: {prefix_mismatch_behavior: 'drop_block'}});
});

test('drafts without a saved brain pair (older Classic, Lemo writer) send exactly the base requests', async () => {
  // Claude: no thinking field, 16000 output tokens, a forced tool_choice and the filtered tool list, as in base 0dd9e1b.
  const messages: any[] = [{role: 'user', content: 'intro SOURCE-BLOCK end'}];
  const bodies: any[] = [];
  const legacy: any = {fc: false, ws: false, creative: true, drawing: true, drawingEffort: 'max'};
  const claude = plannerAdapters.anthropic('system', messages, 'claude-opus-4-8', legacy, async (b: any) => { bodies.push(JSON.parse(JSON.stringify(b)));
    return {id: 'msg_l', stop_reason: 'tool_use', content: [{type: 'thinking', thinking: '', signature: 's'}, {type: 'tool_use', id: 'toolu_l', name: 'draw_scene', input: {}}], usage: {}}; }, 'high');
  await claude.turn('draw_scene', undefined, new Set(['draw_scene']));
  assert.equal(bodies[0].thinking, undefined);
  assert.equal(bodies[0].max_tokens, 16000);
  assert.deepEqual(bodies[0].tool_choice, {type: 'tool', name: 'draw_scene'});
  assert.deepEqual(bodies[0].tools.map((t: any) => t.name), ['draw_scene']);
  assert.equal(bodies[0].output_config.effort, 'max');
  assert.equal(JSON.stringify(bodies[0].messages).includes('Studio requires'), false);
  // The raw source is still compacted after planning, as before.
  claude.replaceSource('SOURCE-BLOCK', 'compact');
  assert.equal(messages[0].content, 'intro compact end');

  // OpenAI: cache writes stay inside input_tokens for older drafts; brain-pair drafts record them separately.
  const usage = {input_tokens: 1000, output_tokens: 10, input_tokens_details: {cached_tokens: 400, cache_write_tokens: 100}};
  const openaiTurn = async (active: any) => plannerAdapters.openai('system', [{role: 'user', content: 'start'}], 'gpt-6.2-sol', 'high', active,
    (async () => ({id: 'resp_u', status: 'completed', output: [], usage})) as any).turn();
  assert.deepEqual((await openaiTurn({fc: false, ws: false})).usage, {input_tokens: 600, output_tokens: 10, cache_read_input_tokens: 400, cache_creation_input_tokens: 0});
  assert.deepEqual((await openaiTurn({brains: true, fc: false, ws: false})).usage, {input_tokens: 500, output_tokens: 10, cache_read_input_tokens: 400, cache_creation_input_tokens: 100});
});

test('step notes are stored in the transcript and a Gemini writer compacts its raw source', async () => {
  // Claude: the note sent with a restricted step is part of the next request too.
  const messages: any[] = [{role: 'user', content: 'start'}];
  const bodies: any[] = [];
  const active: any = {brains: true, fc: false, ws: false, creative: true, drawing: true, drawingEffort: 'high'};
  const claude = plannerAdapters.anthropic('system', messages, 'claude-opus-5-5', active, async (b: any) => { bodies.push(JSON.parse(JSON.stringify(b)));
    return {id: 'msg_' + bodies.length, stop_reason: 'tool_use', content: [{type: 'thinking', thinking: '', signature: 'sig-' + bodies.length}, {type: 'tool_use', id: 'toolu_' + bodies.length, name: 'draw_scene', input: {}}], usage: {}}; }, 'high', 'drawing');
  await claude.turn(undefined, undefined, new Set(['draw_scene']));
  claude.results([{id: 'toolu_1', content: 'saved'}]);
  await claude.turn('draw_scene');
  const strip = (list: any[]) => JSON.parse(JSON.stringify(list, (k, v) => k === 'cache_control' ? undefined : v));
  assert.match(JSON.stringify(bodies[0].messages), /Tools available for this step: draw_scene\./);
  assert.deepEqual(strip(bodies[1].messages).slice(0, bodies[0].messages.length), strip(bodies[0].messages));
  assert.match(JSON.stringify(bodies[1].messages.at(-1)), /requires the draw_scene tool/);

  // Gemini: the first turn is stored as {role, content}; compaction must reach the request.
  const contents: any[] = [{role: 'user', content: 'intro SOURCE-BLOCK end'}];
  let sent: any;
  const gemini = plannerAdapters.gemini('system', contents, 'gemini-3.1-pro-preview', {brains: true, fc: false, ws: false} as any,
    async (b: any) => { sent = b; return {responseId: 'gem_s', candidates: [{finishReason: 'STOP', content: {role: 'model', parts: [{text: 'ok'}]}}], usageMetadata: {}}; }, 'high', 'writing');
  gemini.replaceSource('SOURCE-BLOCK', 'compact');
  await gemini.turn();
  assert.equal(sent.contents[0].parts[0].text, 'intro compact end');
});

test('classic brain pairs validate, persist per draft and keep older drafts on their saved settings', () => {
  const writing = {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'} as const;
  const drawing = {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'} as const;
  const brains = parseClassicBrains({mode: 'separate', writing, drawing});
  assert.deepEqual(brains, {version: 1, mode: 'separate', writing, drawing});
  assert.throws(() => parseClassicBrains({mode: 'linked', writing, drawing}), /โหมดใช้โมเดลเดียวกัน/);
  assert.deepEqual(parseClassicBrains({mode: 'linked', writing, drawing: {...writing, reasoning: 'max'}}).drawing.reasoning, 'max', 'linked keeps its own drawing level');
  assert.throws(() => parseClassicBrains({mode: 'separate', writing, drawing: {...drawing, reasoning: 'light'}}), /ระดับการคิด/);
  assert.throws(() => parseClassicBrains({mode: 'separate', writing, drawing, api_key: 'x'}), /ระดับการคิด/);
  const saved = draftBrains({model: 'ignored', creative: {engine: 'classic', classic_brains: brains}}, 'anthropic');
  assert.deepEqual([saved.writing, saved.drawing, saved.separate], [writing, drawing, true]);
  const legacy = draftBrains({model: 'gpt-6.2-sol', reasoning: 'high', creative: {engine: 'classic', drawing_reasoning: 'xhigh'}}, 'openai');
  assert.deepEqual([legacy.saved, legacy.writing, legacy.drawing, legacy.separate],
    [null, {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'high'}, {provider: 'openai', model: 'gpt-6.2-sol', reasoning: 'xhigh'}, false]);
  assert.equal(sameClassicBrains(brains, parseClassicBrains({mode: 'separate', writing, drawing: {...drawing, reasoning: 'xhigh'}})), false);
  assert.equal(brainSummary(writing) + ' / ' + brainSummary(drawing), 'OpenAI · GPT-6.3 Astra · High / Claude · Opus 5.5 · Max');
  assert.equal(modelLabel('gemini-3.1-pro-preview'), 'Gemini 3.1 Pro Preview');
  assert.equal(brainSummary({provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'auto'}), 'Gemini · Gemini 3.1 Pro Preview · Auto');
  // Gemini writes Classic scripts only; Lemo keeps its existing writer providers.
  assert.ok(levels('gemini', 'gemini-3.1-pro-preview', 'writing', 'classic').length);
  assert.deepEqual(levels('gemini', 'gemini-3.1-pro-preview', 'writing'), []);
});

test('per-stage usage keeps provider, model, reasoning, tokens, receipts and estimates apart', () => {
  const usage: any = {};
  const sonnet = {provider: 'anthropic', model: 'claude-sonnet-5-5', reasoning: 'high'} as const;
  const u = {input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 2_000_000, cache_creation_input_tokens: 0};
  addStage(usage, 'drawing', sonnet, u, 'msg_1', turnCost('claude-sonnet-5-5', u));
  addStage(usage, 'drawing', sonnet, u, 'msg_1; DROP', turnCost('claude-sonnet-5-5', u));
  addStage(usage, 'repair', sonnet, u, 'msg_3', turnCost('claude-sonnet-5-5', u));
  addStage(usage, 'writing', {provider: 'gemini', model: 'gemini-unknown', reasoning: 'auto'}, u, 'gem_1', turnCost('gemini-unknown', u));
  assert.equal(usage.stages.length, 3);
  const drawing = usage.stages[0];
  assert.deepEqual([drawing.turns, drawing.receipts, drawing.usd_estimate, drawing.unpriced_turns], [2, ['msg_1'], 6.4, 0]);
  assert.equal(usage.stages[2].unpriced_turns, 1);
  // Haiku 5.5 is priced per request by prompt size, never on summed totals.
  assert.equal(turnCost('claude-haiku-5-5', {input_tokens: 90_000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}), 0.0095);
  assert.equal(turnCost('claude-haiku-5-5', {input_tokens: 110_000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}), 0.0575);
  usage.web_searches = 2; usage.firecrawl_calls = 1;
  addStage(usage, 'research', {provider: 'openai', model: 'gpt-6.2-sol'}, {input_tokens: 1000, output_tokens: 100}, 'resp_r', turnCost('gpt-6.2-sol', {input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}));
  for (const costs of [quoteCosts({model: 'gpt-6.2-sol', usage, creative: {engine: 'classic'}}, {items: []}), completedCosts({model: 'gpt-6.2-sol', usage, engine: 'classic'})]) {
    const lines = costs.lines;
    assert.equal(costs.usd_to_thb, THB_PER_USD);
    assert.equal(THB_PER_USD, 34);
    // Completed jobs without provider call rows also show the older credits line after the planning lines.
    assert.deepEqual(lines.map((l: any) => l.category).filter((c: string) => c !== 'production'), ['drawing', 'repair', 'writing', 'research', 'search', 'search']);
    assert.equal(lines.find((l: any) => l.category === 'drawing')!.usd, 6.4);
    assert.match(lines.find((l: any) => l.category === 'drawing')!.note, /ไม่หักเครดิตโปรโมชัน/);
    assert.equal(lines.find((l: any) => l.category === 'writing')!.usd, null, 'unknown rates stay unpriced');
    assert.match(lines.find((l: any) => l.category === 'writing')!.note, /ยังไม่มีราคาอ้างอิง/);
    assert.equal(lines.find((l: any) => l.model === 'Firecrawl')!.usd, null);
    assert.ok(lines.every((l: any) => l.basis !== 'actual'), 'token estimates are never shown as confirmed charges');
  }
});

test('the drawing handoff carries saved facts and assets only', () => {
  const text = drawingHandoff({
    topic: 'คนชื่อแว่นในไทยมีกี่คน', ownerNote: 'สนุก', storyMode: 'name_story', style: 'classic', narration: {narration_style: 'friendly'},
    writer: {provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'high'}, drawer: {provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'},
    seen: [{url: 'https://example.org/a', title: 'A', collected: '2026-12-01'}],
    research: [{kind: 'read', url: 'https://example.org/a', title: 'A', markdown: 'x'.repeat(3000)}, {kind: 'web', queries: ['q'], results: [{url: 'https://example.org/a', title: 'A'}]}],
    storyboard: {script: [{id: 'open', text: 'สวัสดี'}], shots: [{seg: 'open', characters: ['แว่น']}]},
    artwork: {cast: [{name: 'แว่น', portrait_description: 'glasses', portrait_code: 'def draw(c,t,p): pass'}], art: 'def helper(c): pass', scenes: []},
    requiredCharacters: [{name: 'แว่น', look: {top: 'shirt', backdrop: 'old studio'}}], repairs: [], feedback: [], timing: [{id: 'open', seconds: 1.2}],
  });
  const payload = JSON.parse(text.slice(text.indexOf('{')));
  assert.equal(payload.roles.writing.reasoning, undefined, 'roles name providers and models only');
  assert.equal(payload.research_evidence[0].excerpt.length, 1501);
  assert.equal(payload.required_characters[0].look.backdrop, undefined);
  assert.equal(payload.completed_assets.characters[0].portrait_code, 'def draw(c,t,p): pass');
  assert.deepEqual(Object.keys(payload).sort(), ['completed_assets', 'handoff_version', 'narration_style', 'owner_note', 'qa_feedback', 'required_characters', 'research_evidence', 'roles', 'sources', 'story_mode', 'storyboard', 'timing', 'topic', 'visual_style']);
});

test('classic recovery reads a Gemini writer’s submitted metadata from its checkpoint', () => {
  const row = {planner_checkpoint: {state: {history: [
    {role: 'user', parts: [{text: 'start'}]},
    {role: 'model', parts: [{functionCall: {id: 'fc-9', name: 'submit_episode', args: {title_th: 'ทดสอบ'}}, thoughtSignature: 'sig'}]},
  ], drawing: {provider: 'anthropic', model: 'claude-opus-5-5', instructions: 'x', history: [{role: 'assistant', content: [{type: 'tool_use', name: 'submit_episode', input: {title_th: 'not the writer'}}]}]}}}};
  assert.deepEqual(checkpointSubmission(row), {title_th: 'ทดสอบ'});
});

test('Gemini requests are single POSTs: no automatic resend on 429, 5xx or a timeout', async () => {
  for (const failure of [429, 500, 'timeout'] as const) {
    let sent = 0;
    const request = (async () => { sent++; if (failure === 'timeout') throw new DOMException('timed out', 'TimeoutError'); return new Response(JSON.stringify({error: {message: 'nope'}}), {status: failure}); }) as any;
    await assert.rejects(geminiRequest({contents: []}, 'gemini-3.1-pro-preview', {apiKey: 'mock', fetch: request}));
    assert.equal(sent, 1, String(failure));
  }
  await assert.rejects(geminiRequest({}, 'gemini-3.1-pro-preview', {fetch: (() => { throw Error('must not send'); }) as any}), /GEMINI_API_KEY is not set/);
  await assert.rejects(geminiRequest({}, '../models', {apiKey: 'mock', fetch: (() => { throw Error('must not send'); }) as any}), /invalid/);
});

test('a Gemini answer may take longer than fetch waits for a first byte, up to the time limit of the request', async () => {
  // Gemini sends nothing before the whole answer is written, and fetch gives up after five minutes: here after half a second.
  const key = Symbol.for('undici.globalDispatcher.1'), real = (globalThis as any)[key];
  const server = createServer((_request, response) => { setTimeout(() => response.end('{"candidates":[]}'), 2500); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const send = (timeoutMs?: number) => geminiRequest({contents: []}, 'gemini-3.1-pro-preview',
    {apiKey: 'mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs});
  (globalThis as any)[key] = {dispatch: (options: object, handler: object) => real.dispatch({headersTimeout: 500, bodyTimeout: 500, ...options}, handler)};
  try {
    assert.deepEqual(await send(), {candidates: []});
    await assert.rejects(send(300), {name: 'TimeoutError'});
  } finally {
    (globalThis as any)[key] = real;
    server.closeAllConnections();
    server.close();
  }
});

test('the Classic catalog lists models from each official API and verifies keys per provider', async () => {
  const seen: string[] = [];
  const catalog = createSceneCatalog({OPENAI_API_KEY: 'mock', ANTHROPIC_API_KEY: 'mock'}, async (input: any, opts: any) => {
    const url = new URL(String(input)); seen.push(url.hostname);
    assert.equal(opts?.method, undefined, 'read-only discovery');
    if (url.hostname === 'api.openai.com') return Response.json({data: [{id: 'gpt-6.3-astra'}, {id: 'gpt-image-2'}]});
    return Response.json({data: [{id: 'claude-opus-5-5', capabilities: {structured_outputs: {supported: true}, image_input: {supported: true}}}], has_more: false});
  }, undefined, {classic: true});
  const anthropic = await catalog.options('anthropic');
  assert.deepEqual(anthropic.levels['claude-opus-5-5'], ['low', 'medium', 'high', 'xhigh', 'max', 'auto']);
  assert.deepEqual(anthropic.writing.levels['claude-opus-5-5'], anthropic.levels['claude-opus-5-5']);
  assert.equal((await catalog.options('gemini')).status, 'unset');
  await catalog.verifyClassic({provider: 'anthropic', model: 'claude-opus-5-5', reasoning: 'max'}, 'drawing');
  await assert.rejects(catalog.verifyClassic({provider: 'gemini', model: 'gemini-3.1-pro-preview', reasoning: 'high'}, 'writing'), /GEMINI_API_KEY/);
  await assert.rejects(catalog.verifyClassic({provider: 'anthropic', model: 'claude-opus-4-1', reasoning: 'high'}, 'drawing'), /ระดับการคิด|ไม่รองรับ|ใช้/);
  await assert.rejects(catalog.verifyClassic({provider: 'openai', model: 'gpt-6.3-astra', reasoning: 'auto'}, 'writing'));
  assert.ok(seen.every(host => ['api.openai.com', 'api.anthropic.com'].includes(host)));
});

test('Lemo writer on Claude Opus 5.5 (no saved brain pair): room for a long plan, no forced tool_choice, bound thinking', async () => {
  // Claude Opus 5.5 thinks on every request and rejects a forced tool_choice (HTTP 400).
  const messages: any[] = [{role: 'user', content: 'start'}];
  const bodies: any[] = [];
  const lemo: any = {fc: false, ws: false, creative: true, lemo: true};
  const claude = plannerAdapters.anthropic('system', messages, 'claude-opus-5-5', lemo, async (b: any) => { bodies.push(JSON.parse(JSON.stringify(b)));
    return {id: 'msg_lemo', stop_reason: 'tool_use', content: [{type: 'thinking', thinking: '', signature: 's'}, {type: 'tool_use', id: 'toolu_s', name: 'submit_episode', input: {}}], usage: {}}; }, 'medium');
  await claude.turn('submit_episode', undefined, new Set(['submit_episode']));
  assert.equal(bodies[0].tool_choice, undefined, 'no forced tool_choice');
  assert.match(JSON.stringify(bodies[0].messages), /Studio requires the submit_episode tool/);
  assert.ok(bodies[0].max_tokens >= 32000, 'thinking and a complete plan_story fit in one reply');
  assert.deepEqual(bodies[0].thinking, {type: 'adaptive', block_binding: {prefix_mismatch_behavior: 'drop_block'}});
  assert.equal(bodies[0].output_config.effort, 'medium');
});

test('a Claude reply cut off at max_tokens marks its last tool call as incomplete (both adapters)', async () => {
  // A real cut-off reply: the tool input holds only the fields completed before the limit.
  const cut = {id: 'msg_cut', stop_reason: 'max_tokens', content: [{type: 'thinking', thinking: '', signature: 's'},
    {type: 'tool_use', id: 'toolu_cut', name: 'plan_story', input: {script: [{id: 'a', text: 'x'}]}}], usage: {output_tokens: 16000}};
  for (const active of [{fc: false, ws: false, creative: true, lemo: true}, {brains: true, fc: false, ws: false, creative: true}] as any[]) {
    const conv = plannerAdapters.anthropic('system', [{role: 'user', content: 'start'}], 'claude-opus-5-5', active, async () => cut, 'medium', active.brains ? 'writing' : 'single');
    const {uses} = await conv.turn();
    assert.equal(uses.length, 1);
    assert.equal(uses[0].name, 'plan_story');
    assert.equal(uses[0].input.__truncated, true, 'Studio does not run a partial plan');
  }
  // A complete reply keeps its input.
  const ok = {...cut, stop_reason: 'tool_use'};
  const conv = plannerAdapters.anthropic('system', [{role: 'user', content: 'start'}], 'claude-opus-5-5', {fc: false, ws: false} as any, async () => ok, 'medium');
  assert.deepEqual((await conv.turn()).uses[0].input, {script: [{id: 'a', text: 'x'}]});
});
