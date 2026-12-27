import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readClaudeStream} from './anthropic-stream.js';

// Server-sent events exactly as the Messages API streams them; no network.
const sse = (events: any[], split = 7) => {
  const text = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({start(c) { for (let i = 0; i < bytes.length; i += split) c.enqueue(bytes.slice(i, i + split)); c.close(); }});
};
const start = {type: 'message_start', message: {id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, usage: {input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4}}};

test('a streamed reply is assembled into the same message a non-streamed request returns', async () => {
  const msg = await readClaudeStream(sse([start,
    {type: 'content_block_start', index: 0, content_block: {type: 'thinking', thinking: '', signature: ''}},
    {type: 'content_block_delta', index: 0, delta: {type: 'thinking_delta', thinking: 'คิด'}},
    {type: 'content_block_delta', index: 0, delta: {type: 'signature_delta', signature: 'sig'}},
    {type: 'content_block_stop', index: 0},
    {type: 'ping'},
    {type: 'content_block_start', index: 1, content_block: {type: 'text', text: ''}},
    {type: 'content_block_delta', index: 1, delta: {type: 'text_delta', text: 'วาง'}},
    {type: 'content_block_delta', index: 1, delta: {type: 'text_delta', text: 'บท'}},
    {type: 'content_block_stop', index: 1},
    {type: 'content_block_start', index: 2, content_block: {type: 'tool_use', id: 'toolu_1', name: 'plan_story', input: {}}},
    {type: 'content_block_delta', index: 2, delta: {type: 'input_json_delta', partial_json: '{"script":[{"id":"a",'}},
    {type: 'content_block_delta', index: 2, delta: {type: 'input_json_delta', partial_json: '"text":"เรื่อง"}]}'}},
    {type: 'content_block_stop', index: 2},
    {type: 'message_delta', delta: {stop_reason: 'tool_use', stop_sequence: null}, usage: {output_tokens: 42}},
    {type: 'message_stop'}]));
  assert.deepEqual(msg.content, [{type: 'thinking', thinking: 'คิด', signature: 'sig'}, {type: 'text', text: 'วางบท'},
    {type: 'tool_use', id: 'toolu_1', name: 'plan_story', input: {script: [{id: 'a', text: 'เรื่อง'}]}}]);
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.id, 'msg_1');
  assert.deepEqual(msg.usage, {input_tokens: 10, output_tokens: 42, cache_read_input_tokens: 4});
});

test('a tool call cut off at max_tokens keeps max_tokens and an empty input', async () => {
  const msg = await readClaudeStream(sse([start,
    {type: 'content_block_start', index: 0, content_block: {type: 'tool_use', id: 'toolu_1', name: 'plan_story', input: {}}},
    {type: 'content_block_delta', index: 0, delta: {type: 'input_json_delta', partial_json: '{"script":[{"id":"a","te'}},
    {type: 'content_block_stop', index: 0},
    {type: 'message_delta', delta: {stop_reason: 'max_tokens'}, usage: {output_tokens: 32000}},
    {type: 'message_stop'}]));
  assert.equal(msg.stop_reason, 'max_tokens');
  assert.deepEqual(msg.content[0].input, {});
});

test('a stream error or an unfinished stream is an error, not a short reply', async () => {
  await assert.rejects(readClaudeStream(sse([start, {type: 'error', error: {type: 'overloaded_error', message: 'Overloaded'}}])), /overloaded_error/);
  await assert.rejects(readClaudeStream(sse([start, {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}}])), /ended before/);
});
