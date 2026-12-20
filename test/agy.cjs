#!/usr/bin/env node
// Offline replacement for agy, installed on a private PATH by the tests.
const fs = require('node:fs');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const args = process.argv.slice(2);
const models = new Map(['low', 'medium', 'high', 'xhigh'].map(level =>
  [`gemini-test-${level}`, `Gemini Test (${level})`]));
models.set('other-test', 'Other Model');
if (args[0] === 'models') {
  assert.deepEqual(args, ['models']);
  for (const [id, name] of models) console.log(`${id}\t${name}`);
  process.exit(0);
}
if (args[0] === 'usage') {
  assert.deepEqual(args, ['usage', '--json']);
  console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [
    { name: 'Gemini Models', buckets: [
      { window: '5h', remaining_fraction: 0.42 },
      { window: 'weekly', remaining_fraction: 0.73 },
    ] },
  ] } } }));
  process.exit(0);
}

if (args[0] === 'acp') {
  assert.deepEqual(args, ['acp']);
  const sessionId = 'test-acp';
  const send = packet => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }));
  let pending, mode, model;
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
    if (method === 'session/new') {
      assert.ok(!fs.existsSync('requests.jsonl'), 'expected session/resume');
      return send({ id, result: { sessionId } });
    }
    if (method) assert.equal(params.sessionId, sessionId);
    if (method === 'session/resume') return send({ id, result: {} });
    if (method === 'session/set_model') {
      model = params.modelId;
      return send({ id, result: {} });
    }
    if (method === 'session/set_mode') {
      mode = params.modeId;
      return send({ id, result: {} });
    }
    if (method === 'session/prompt') {
      pending = id;
      const update = update => send({ method: 'session/update', params: { sessionId, update } });
      if (params.prompt[0].text.endsWith('progress')) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking' } });
        update({ sessionUpdate: 'plan', entries: [{ status: 'in_progress', content: 'Run tests' }] });
        update({ sessionUpdate: 'tool_call', title: 'Shell', toolCallId: 'a', rawInput: { CommandLine: 'node index.js' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
        return send({ id, result: { stopReason: 'end_turn', usage: {
          inputTokens: 73574, outputTokens: 4603, cachedReadTokens: 552295,
        } } });
      }
      update({ sessionUpdate: 'usage_update', used: 12345, size: 300000 });
      fs.appendFileSync('requests.jsonl', JSON.stringify({ model, mode, pid: process.pid, content: params.prompt[0].text }) + '\n');
      return send({ method: 'session/request_permission', id: 'ask', params: {
        sessionId, toolCall: { title: 'Run tests', rawInput: { CommandLine: 'node index.js' } },
        options: [
          { kind: 'allow_always', optionId: 'persist' },
          { kind: 'allow_once', optionId: 'yes' },
          { kind: 'reject_once', optionId: 'no' },
        ],
      } });
    }
    assert.equal(id, 'ask');
    assert.equal(result.outcome.outcome, 'selected');
    assert.ok(['yes', 'no'].includes(result.outcome.optionId));
    if (result.outcome.optionId === 'yes') {
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Command ran' },
      } } });
    }
    send({ id: pending, result: { stopReason: 'end_turn', usage: {
      inputTokens: 8, outputTokens: 2, cachedReadTokens: 15, thoughtTokens: 1,
    } } });
  });
  return;
}

// Reject unsupported options instead of accepting any invocation and returning success.
const { values } = parseArgs({ args, options: {
  model: { type: 'string' }, mode: { type: 'string' },
  'input-format': { type: 'string' }, 'output-format': { type: 'string' },
  conversation: { type: 'string', short: 'r' },
} });
assert.ok(models.has(values.model), 'unknown model: ' + values.model);
assert.ok(['plan', 'accept-edits'].includes(values.mode));
assert.equal(values['input-format'], 'stream-json');
assert.equal(values['output-format'], 'stream-json');
const conversation_id = values.conversation || `conversation-${process.pid}`;
const send = event => console.log(JSON.stringify(event));
send({ event: 'init', conversation_id });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { event, message } = JSON.parse(line);
  assert.equal(event, 'user');
  assert.equal(message.role, 'user');
  const { content } = message;
  assert.equal(typeof content, 'string');
  fs.appendFileSync('requests.jsonl', JSON.stringify({
    pid: process.pid, args, content, cwd: process.cwd(), pwd: process.env.PWD,
  }) + '\n');
  if (content.endsWith('hang')) return;
  if (content.endsWith('empty')) {
    return send({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: '' } });
  }
  if (content.endsWith('denied')) {
    return send({ event: 'result', result: {
      conversation_id, status: 'SUCCESS', response: '',
      denied_actions: [{ action: 'command', display_name: 'Bash' }],
    } });
  }
  if (content.endsWith('partial')) process.exit(1);
  if (content.endsWith('malformed')) return console.log('{bad json');
  if (content.endsWith('error')) {
    return send({ event: 'result', result: { status: 'ERROR', error: 'Please run agy login' } });
  }
  if (content.endsWith('multi-step')) send({ event: 'step_update', step_update: {
    step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 100, output_tokens: 5, cache_read_tokens: 550000 },
  } });
  const step = { step_type: 'agent_response', state: 'ACTIVE', text_delta: '🍐' };
  const data = Buffer.from(JSON.stringify({ event: 'step_update', step_update: step }) + '\n');
  const split = data.indexOf('🍐') + 1;
  process.stdout.write(data.subarray(0, split));
  process.stdout.write(data.subarray(split));
  // Keep this turn open until Pi cancels. There is no final result to fall back to.
  if (content.endsWith('stream only')) return;
  send({ event: 'step_update', step_update: { ...step, state: 'DONE', text_delta: '!',
    usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 30 } } });
  send({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: '🍐!',
    usage: { input_tokens: 1000, output_tokens: 1000 } } });
});
