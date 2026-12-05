/**
 * A stand-in for the Claude API, so the assistant can be tested without a
 * real key or real costs. The test queues scripted replies (text or tool
 * calls); every request the portal sends is recorded for checking.
 * The test server points ANTHROPIC_BASE_URL here (scripts/test-server.mjs).
 */
import http from 'node:http';

export const MOCK_CLAUDE_PORT = Number(process.env.MOCK_CLAUDE_PORT ?? 8799);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RequestBody = any;
type Reply = (body: RequestBody) => object;

let toolIds = 0;
const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 2000 };
const message = (content: object[], stop_reason: string) => ({
  id: `msg_test_${Date.now()}`,
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content,
  stop_reason,
  stop_sequence: null,
  usage,
});

/** A plain text answer (the end of a turn). */
export const say = (text: string): Reply => () => message([{ type: 'text', text }], 'end_turn');

/** One or more tool calls. */
export const call = (...calls: { name: string; input: object }[]): Reply => () =>
  message(
    calls.map((c) => ({ type: 'tool_use', id: `toolu_test_${++toolIds}`, name: c.name, input: c.input })),
    'tool_use',
  );

/** Tool results the portal sent back in the last user message of a request. */
export function toolResults(body: RequestBody): { content: string; is_error?: boolean }[] {
  const last = body.messages[body.messages.length - 1];
  return last.content.filter((b: { type: string }) => b.type === 'tool_result');
}

export function startMockClaude() {
  const queue: Reply[] = [];
  const requests: RequestBody[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url?.startsWith('/v1/models/')) {
      const id = req.url.split('/').pop();
      res.end(JSON.stringify({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' }));
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) {
      const body = JSON.parse(raw);
      requests.push(body);
      const next = queue.shift() ?? say('(the test ran out of scripted replies)');
      res.end(JSON.stringify(next(body)));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
  });
  server.listen(MOCK_CLAUDE_PORT, '127.0.0.1');
  return { queue, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}
