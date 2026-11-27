import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-digest-config-'));
process.env.QQ_AGENT_DATA_DIR = configDir;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { DailyGroupDigestManager } = await import('../src/features/daily-group-digest.js');
const { OneBotClient } = await import('../src/onebot/onebot.js');
const { SendQueue } = await import('../src/onebot/sender.js');

const DATE = '2026-11-27';
const START = Date.parse('2026-11-27T00:00:00+08:00');
const END = Date.parse('2026-11-28T00:00:00+08:00');
const NEXT = Date.parse('2026-11-29T00:00:00+08:00');
const OWNER = '24680000';
const RUN_ID = `daily-group-digest:${DATE}`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII=', 'base64');

function configure(paused = false) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.admin = { ownerUin: OWNER };
  cfg.allow = { private: [OWNER], groups: ['10002'] };
  cfg.runtime = { mode: 'active', paused };
  cfg.dailyGroupDigest = { enabled: true };
  setRuntimeConfig(cfg);
}

async function waitFor(check) {
  for (let i = 0; i < 200; i += 1) {
    const status = check();
    if (status) return status;
    await delay(10);
  }
  assert.fail('Timed out waiting for the digest scheduler');
}

async function fixture(t) {
  configure();
  const dir = fs.mkdtempSync(path.join(configDir, 'digest-'));
  const reportDir = path.join(dir, 'daily-group-digest');
  const store = new ChatStore(0, { dataDir: dir });
  const seen = { requests: [], prompts: [], reports: [] };
  const state = { now: END, failSend: false };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.requests.push({ action: req.url, payload: JSON.parse(Buffer.concat(chunks)) });
    const groups = [
      { group_id: 10001, group_name: '游戏交流' },
      { group_id: 10002, group_name: '安静的群' },
      { group_id: 10003, group_name: '同好群' }
    ];
    if (state.failSend && req.url === '/send_private_msg') {
      res.writeHead(504).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', retcode: 0,
      data: req.url === '/get_group_list' ? groups : { message_id: seen.requests.length } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const onebot = new OneBotClient({ httpUrl: `http://127.0.0.1:${server.address().port}` });
  onebot.connected = true;
  const sender = new SendQueue({ store, onebot });
  const managers = [];
  t.after(async () => {
    for (const manager of managers) await manager.stop();
    store.close();
    await new Promise((resolve) => server.close(resolve));
  });
  function manager() {
    const instance = new DailyGroupDigestManager({
      dataDir: dir, store, onebot, sender, now: () => state.now, log: () => {},
      complete: async ({ messages }) => {
        const input = JSON.parse(messages[1].content);
        seen.prompts.push(input);
        if (input.messages.some(({ text }) => text === '这组模型请求失败')) throw new Error('测试模型不可用');
        return { message: { content: '["群友约好晚上一起打游戏"]' } };
      },
      createRenderer: async () => (report) => {
        seen.reports.push(report);
        return [PNG, PNG];
      }
    });
    managers.push(instance);
    return instance;
  }
  return { manager, state, seen, store, reportDir };
}

function archive(store, chatKey, ts, text, extra = {}) {
  store.appendIncoming(chatKey, { ts, senderId: '97531000', text, ...extra }, { recordOnly: true });
}

test('Shanghai midnight closes the same day and sends all group summaries as admin-only images', async (t) => {
  const { manager, state, seen, store } = await fixture(t);
  state.now = END - 1;
  const before = manager();
  before.start();
  await waitFor(() => before.status().nextRunAt === END);
  assert.deepEqual(seen.requests, []);
  await before.stop();

  const group = 'group:10001'; // observe-only group
  archive(store, group, START - 1, '前一天');
  archive(store, group, START, '当天第一条');
  archive(store, group, END - 1, '晚上一起打游戏');
  archive(store, group, END, '下一天');
  archive(store, group, START + 1, '拍一拍', { eventKind: 'poke' });
  store.appendSelf(group, { ts: START + 2, text: '机器人自己的消息' });
  archive(store, 'group:10003', START + 3, '这组模型请求失败');
  archive(store, `private:${OWNER}`, START + 4, '管理员私聊');

  state.now = END;
  configure(true);
  const after = manager();
  after.start();
  await waitFor(() => after.status().nextRunAt === END);
  assert.ok(after.status().waitingReason);
  assert.deepEqual(seen.requests, []);
  configure();
  after.reconfigure();
  const last = await waitFor(() => after.status().last);
  assert.deepEqual(last, { date: DATE, state: 'sent', groups: 3, failedGroups: 1, sentPages: 2, pages: 2 });
  assert.equal(after.status().nextRunAt, NEXT);
  assert.deepEqual(seen.prompts[0], { date: DATE, messages: [
    { time: '00:00', text: '当天第一条' },
    { time: '23:59', text: '晚上一起打游戏' }
  ] });
  assert.equal(seen.prompts.length, 2);
  assert.deepEqual(seen.reports[0].groups.map(({ name, count, bullets }) => [name, count, bullets]), [
    ['游戏交流', 2, ['群友约好晚上一起打游戏']],
    ['同好群', 1, []],
    ['安静的群', 0, []]
  ]);
  const sends = seen.requests.filter(({ action }) => action !== '/get_group_list');
  assert.equal(sends.length, 2);
  for (const { action, payload } of sends) {
    assert.equal(action, '/send_private_msg');
    assert.equal(payload.user_id, Number(OWNER));
    assert.deepEqual(payload.message, [{ type: 'image', data: { file: `base64://${PNG.toString('base64')}` } }]);
  }
  await after.stop();
  const restarted = manager();
  restarted.start();
  await waitFor(() => restarted.status().nextRunAt === NEXT);
  assert.equal(seen.requests.length, 3);
});

test('a crash after a confirmed page resumes with the next page', async (t) => {
  const { manager, seen, store, reportDir } = await fixture(t);
  const folder = path.join(reportDir, DATE);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'schedule.json'), JSON.stringify({ nextAt: END }));
  fs.writeFileSync(path.join(folder, 'report.json'), JSON.stringify({
    owner: OWNER, pages: 2, groups: 3, failedGroups: 0, startedPage: 1
  }));
  fs.writeFileSync(path.join(folder, 'page-2.png'), PNG);
  store.beginSend(`private:${OWNER}`, RUN_ID, { page: 1 }, `${RUN_ID}:1`);
  store.finishSend(`${RUN_ID}:1`, { messageId: 1 });
  const digest = manager();
  digest.start();
  await waitFor(() => digest.status().last?.state === 'sent');
  assert.equal(digest.status().last.sentPages, 2);
  assert.deepEqual(seen.requests.map(({ action }) => action), ['/send_private_msg']);
  assert.equal(store.sendOperationState(`${RUN_ID}:2`), 'sent');
});

test('a missing receipt stops later pages and is not resent after restart', async (t) => {
  const { manager, state, seen, store, reportDir } = await fixture(t);
  state.failSend = true;
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'schedule.json'), JSON.stringify({ nextAt: END }));
  const digest = manager();
  digest.start();
  await waitFor(() => digest.status().last?.state === 'send_uncertain');
  assert.equal(store.sendOperationState(`${RUN_ID}:1`), 'unknown');
  assert.equal(store.sendOperationState(`${RUN_ID}:2`), null);
  await digest.stop();

  // Simulate the receipt being reconciled before the scheduler saved its next date.
  assert.ok(store.reconcileUnknownOperation(`${RUN_ID}:1`, 'sent'));
  assert.equal(store.sendOperationState(`${RUN_ID}:1`), null);
  fs.writeFileSync(path.join(reportDir, 'schedule.json'), JSON.stringify({ nextAt: END }));
  const restarted = manager();
  restarted.start();
  await waitFor(() => restarted.status().last?.state === 'send_uncertain');
  assert.deepEqual(seen.requests.map(({ action }) => action), ['/get_group_list', '/send_private_msg']);
});

test.after(() => fs.rmSync(configDir, { recursive: true, force: true }));
