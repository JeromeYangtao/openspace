import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelInfo, Options, query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeModelCatalog } from '../src/agents/claude/model-catalog.js';

type Query = typeof query;
function transport(read: () => Promise<ModelInfo[]>) {
  const calls: Array<{ options: Options; prompt: AsyncIterable<SDKUserMessage>; closed: boolean }> =
    [];
  const factory = (({
    options,
    prompt,
  }: {
    options: Options;
    prompt: AsyncIterable<SDKUserMessage>;
  }) => {
    const call = { options, prompt, closed: false };
    calls.push(call);
    return {
      supportedModels: read,
      close() {
        call.closed = true;
      },
    };
  }) as unknown as Query;
  return { calls, load: async () => factory };
}
const row = (value: string, resolvedModel?: string): ModelInfo => ({
  value,
  resolvedModel,
  displayName: value,
  description: '',
});

test('discovers Fable and resolved IDs, deduplicates, shares inflight work and caches copies', async () => {
  const fake = transport(async () => [
    row('fable', 'claude-fable-5-1'),
    row('opus', 'claude-opus-5-5'),
    row('fable'),
    row(''),
  ]);
  const catalog = new ClaudeModelCatalog(fake.load);
  const [a, b] = await Promise.all([catalog.getModels(), catalog.getModels()]);
  assert.deepEqual(a, ['claude-opus-5-5', 'fable', 'claude-fable-5-1', 'opus']);
  assert.deepEqual(a, b);
  a.push('mutated');
  assert.deepEqual(await catalog.getModels(), b);
  assert.equal(fake.calls.length, 1);
  const call = fake.calls[0]!;
  assert.equal(call.closed, true);
  assert.equal(call.options.abortController?.signal.aborted, true);
  assert.equal(call.options.persistSession, false);
  assert.equal(call.options.strictMcpConfig, true);
  assert.deepEqual(call.options.settingSources, ['user', 'project', 'local']);
  assert.equal((await call.prompt[Symbol.asyncIterator]().next()).done, true);
});

test('refreshes after TTL and preserves last good list when refresh fails', async () => {
  let now = 0;
  let fail = false;
  const fake = transport(async () => {
    if (fail) throw new Error('offline');
    return [row('fable')];
  });
  const catalog = new ClaudeModelCatalog(fake.load, 100, () => now);
  assert.deepEqual(await catalog.getModels(), ['fable']);
  now = 300_001;
  fail = true;
  assert.deepEqual(await catalog.getModels(), ['fable']);
  assert.deepEqual(await catalog.getModels(), ['fable']);
  assert.equal(fake.calls.length, 2);
  now += 30_001;
  fail = false;
  assert.deepEqual(await catalog.getModels(), ['fable']);
  assert.equal(fake.calls.length, 3);
  assert.ok(fake.calls.every((call) => call.closed));
});

test('times out stalled discovery, cleans up transport, then retries after failure TTL', async () => {
  let now = 0;
  let stalled = true;
  const fake = transport(() => (stalled ? new Promise(() => {}) : Promise.resolve([row('fable')])));
  const catalog = new ClaudeModelCatalog(fake.load, 10, () => now);
  assert.ok((await catalog.getModels()).includes('claude-opus-5-5'));
  assert.equal(fake.calls[0]!.closed, true);
  assert.equal(fake.calls[0]!.options.abortController?.signal.aborted, true);
  stalled = false;
  now += 30_001;
  assert.deepEqual(await catalog.getModels(), ['fable']);
});

test('empty catalogs and SDK load errors use the fallback without pretending to discover models', async () => {
  const fake = transport(async () => []);
  assert.deepEqual(await new ClaudeModelCatalog(fake.load).getModels(), [
    'claude-opus-5-5',
    'sonnet',
    'opus',
    'haiku',
  ]);
  assert.ok(fake.calls[0]!.closed);
  const broken = new ClaudeModelCatalog(async () => {
    throw new Error('SDK unavailable');
  });
  assert.ok((await broken.getModels()).includes('opus'));
});
