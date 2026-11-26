import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ChatStore } from '../src/core/store.js';
import { readForwardArchive, readForwardMessages } from '../src/onebot/forward-reader.js';
import { renderForwardPage } from '../src/onebot/onebot.js';
import { buildToolDefs } from '../src/tools/tools-core.js';

const card = [{ type: 'forward', data: { id: 'fresh-resource' } }];
const messages = [{ sender: { nickname: 'test' }, message: [{ type: 'text', data: { text: 'forward content' } }] }];

function makeStore(t, maxPerChat = 0) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-forward-test-'));
  const store = new ChatStore(maxPerChat, { dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return store;
}

function forwarded(id, content) {
  return { type: 'forward', data: { id, content } };
}

function node(...message) {
  return { time: Date.parse('2026-11-25T14:14:00Z') / 1000, sender: { user_id: 10001, nickname: '群友' }, message };
}

const text = (value) => ({ type: 'text', data: { text: value } });

test('ingest reads a received resource ID without querying the wrong message_id', async () => {
  const calls = [];
  const onebot = { call: async (action, args) => {
    calls.push([action, args]);
    if (args.id === 'fresh-resource') return { messages };
    throw Object.assign(new Error('download forward message payload is empty'), { retcode: 100 });
  } };
  assert.deepEqual(await readForwardMessages(onebot, -123, card), messages);
  assert.deepEqual(calls, [['get_forward_msg', { id: 'fresh-resource' }]]);
});

test('tool resolves a fresh resource ID, saves expanded text, then uses the archive', async (t) => {
  const calls = [];
  const store = makeStore(t);
  store.appendIncoming('group:1', { mid: '-123', text: '[合并转发聊天记录]' });
  const ctx = {
    chatKey: 'group:1',
    store,
    onebot: { call: async (action, args) => {
      calls.push([action, args]);
      if (action === 'get_msg') return { message: card };
      if (args.id === 'fresh-resource') return { messages };
      throw new Error('wrong lookup');
    } }
  };
  const tool = buildToolDefs().find(t => t.name === 'read_forward');
  const result = await tool.execute(ctx, { messageId: '-123' });
  assert.equal(result.isError, undefined);
  const entry = store.findByMid('group:1', '-123');
  assert.match(entry.text, /合并转发 共1条/);
  assert.match(entry.text, /forward content/);
  assert.deepEqual(calls, [['get_msg', { message_id: -123 }], ['get_forward_msg', { id: 'fresh-resource' }]]);
  await tool.execute(ctx, { messageId: '-123' });
  assert.equal(calls.length, 2);
});

test('old previews with nested placeholders are upgraded and can be paged locally', async (t) => {
  const store = makeStore(t);
  store.appendIncoming('private:10001', {
    mid: '123',
    text: '[合并转发 共1条]\n群友：[合并转发聊天记录]'
  });
  const nested = [
    node(forwarded('middle', [
      node(text('second level')),
      node(forwarded('inner', [
        node(text('third level'), { type: 'image', data: { file: 'image.jpg' } })
      ]))
    ]))
  ];
  let lookups = 0;
  const ctx = {
    chatKey: 'private:10001',
    store,
    onebot: { call: async (action) => {
      lookups += 1;
      return action === 'get_msg' ? { message: card } : { messages: nested };
    } }
  };
  const tool = buildToolDefs().find((tool) => tool.name === 'read_forward');
  const first = await tool.execute(ctx, { messageId: '#123', limit: 2 });
  const page = JSON.parse(first.content);
  assert.equal(page.total, 4);
  assert.equal(page.nextOffset, 2);
  assert.match(page.text, /2026-11-25 22:14:00/);
  assert.match(page.text, /second level/);
  const next = await tool.execute(ctx, { messageId: '123', offset: page.nextOffset, limit: 2 });
  const end = JSON.parse(next.content);
  assert.equal(end.nextOffset, null);
  assert.match(end.text, /third level\[图片\]/);
  assert.equal(lookups, 2);
  assert.equal(store.findByMid(ctx.chatKey, '123').media[0].file, 'image.jpg');
  assert.equal(store.getForwardArchive('private:10002', '123'), null);
});

test('resource-only inner forwards are read once, even if a branch references an ancestor', async () => {
  const outer = [forwarded('root', [node(forwarded('inner'))])];
  const calls = [];
  const onebot = { call: async (action, params) => {
    calls.push([action, params]);
    return { messages: [node(text('resource text'), forwarded('inner'))] };
  } };
  const archive = await readForwardArchive(onebot, '123', outer);
  const page = renderForwardPage(archive);
  assert.match(page.text, /resource text/);
  assert.equal(page.unavailableBranches, 1);
  assert.deepEqual(calls, [['get_forward_msg', { id: 'inner' }]]);
});

test('forward archive is attached and retained with the original message', async (t) => {
  const store = makeStore(t, 1);
  const segments = [forwarded('root', [node(text('retained content'))])];
  const archive = await readForwardArchive({ call: async () => assert.fail('Inline forward needs no fetch') }, '123', segments);
  store.appendIncoming('group:1', { mid: '123', text: renderForwardPage(archive).text, forwardArchive: archive }, { recordOnly: true });
  assert.deepEqual(store.getForwardArchive('group:1', '123'), archive);
  store.appendIncoming('group:1', { mid: '124', text: 'later' });
  assert.equal(store.getForwardArchive('group:1', '123'), null);
});

test('older adapters can fall back to message_id when get_msg is unavailable', async () => {
  const onebot = { call: async (action, args) => {
    if (action === 'get_msg') throw new Error('unsupported');
    assert.deepEqual(args, { message_id: -123 });
    return { data: { messages } };
  } };
  assert.deepEqual(await readForwardMessages(onebot, -123), messages);
});

test('empty or rejected resource lookup has one bounded legacy fallback', async () => {
  for (const mode of ['empty', 'rejected']) {
    let calls = 0;
    const onebot = { call: async (_, args) => {
      calls++;
      if (args.id) {
        if (mode === 'rejected') throw Object.assign(new Error('empty payload'), { retcode: 100 });
        return { messages: [] };
      }
      return { messages };
    } };
    assert.deepEqual(await readForwardMessages(onebot, -123, card), messages);
    assert.equal(calls, 2);
  }
});

test('a rejected resource lookup with any other retcode still falls back', async () => {
  let calls = 0;
  const onebot = { call: async (_, args) => {
    calls++;
    if (args.id) throw Object.assign(new Error('unsupported param: id'), { retcode: 1404 });
    return { messages };
  } };
  assert.deepEqual(await readForwardMessages(onebot, -123, card), messages);
  assert.equal(calls, 2);
});

test('transport or authentication failures are not hidden by fallback', async () => {
  let calls = 0;
  const onebot = { call: async () => { calls++; throw new Error('HTTP 401'); } };
  await assert.rejects(readForwardMessages(onebot, -123, card), /HTTP 401/);
  assert.equal(calls, 2);
});
