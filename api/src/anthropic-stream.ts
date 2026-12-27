// Reads a streamed Claude Messages reply (server-sent events) into the message object a
// non-streamed request returns. Streaming keeps a long reply (thinking plus a complete
// plan_story) from outliving the HTTP response-header timeout of a non-streamed request.
export async function readClaudeStream(body: ReadableStream<Uint8Array> | null): Promise<any> {
  if (!body) throw new Error('Anthropic stream ended before the reply started');
  const reader = body.getReader(), decoder = new TextDecoder();
  const json = new Map<number, string>();
  let message: any = null, done = false, buffer = '';
  const handle = (event: any) => {
    switch (event?.type) {
      case 'message_start': message = {...event.message, content: []}; break;
      case 'content_block_start': message.content[event.index] = {...event.content_block}; if (event.content_block?.type === 'tool_use') json.set(event.index, ''); break;
      case 'content_block_delta': {
        const block = message.content[event.index], delta = event.delta ?? {};
        if (delta.type === 'text_delta') block.text = (block.text ?? '') + delta.text;
        else if (delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + delta.thinking;
        else if (delta.type === 'signature_delta') block.signature = (block.signature ?? '') + delta.signature;
        else if (delta.type === 'input_json_delta') json.set(event.index, (json.get(event.index) ?? '') + delta.partial_json);
        else if (delta.type === 'citations_delta') (block.citations ??= []).push(delta.citation);
        break;
      }
      case 'content_block_stop': if (json.has(event.index)) {
        // A call cut off at max_tokens is not valid JSON; the caller sees stop_reason max_tokens.
        const text = json.get(event.index)!;
        try { message.content[event.index].input = text ? JSON.parse(text) : {}; } catch { message.content[event.index].input = {}; }
        json.delete(event.index);
      } break;
      case 'message_delta': Object.assign(message, event.delta ?? {}); message.usage = {...message.usage, ...event.usage}; break;
      case 'message_stop': done = true; break;
      case 'error': throw new Error(`Anthropic stream ${event.error?.type ?? 'error'}: ${String(event.error?.message ?? '').slice(0, 300)}`);
    }
  };
  const flush = (chunk: string) => {
    const data = chunk.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (data) handle(JSON.parse(data));
  };
  for (;;) {
    const {value, done: end} = await reader.read();
    if (value) buffer += decoder.decode(value, {stream: true});
    buffer = buffer.replace(/\r\n/g, '\n');
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) { flush(buffer.slice(0, cut)); buffer = buffer.slice(cut + 2); }
    if (end) break;
  }
  if (buffer.trim()) flush(buffer);
  if (!message || !done) throw new Error('Anthropic stream ended before the reply was complete');
  return message;
}
