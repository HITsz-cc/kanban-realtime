/**
 * 接口与实时协作测试：npm test
 * 覆盖注册登录、权限校验、看板/列表/卡片操作、排序，以及 Socket.IO 实时同步与在线状态。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { io as createClient } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';

const dbPath = path.join(os.tmpdir(), `kanban-test-${process.pid}.db`);
const db = openDb(dbPath);
const SECRET = 'test-secret';
const { server } = createApp({ db, secret: SECRET });
const api = request(server);
const PORT_PASSWORD = 'pass123';

after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
});

async function signup(username, displayName) {
  const res = await api.post('/api/auth/register').send({ username, password: PORT_PASSWORD, displayName });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { token: res.body.token, user: res.body.user, auth: { Authorization: `Bearer ${res.body.token}` } };
}

async function login(username, password = PORT_PASSWORD) {
  return api.post('/api/auth/login').send({ username, password });
}

const fixture = {};

async function setupBoard() {
  fixture.alice = await signup('alice', '小艾');
  fixture.bob = await signup('bob', '小波');
  fixture.carol = await signup('carol', '小卡');
  const board = await api.post('/api/boards').set(fixture.alice.auth).send({ name: '电商小程序迭代', description: 'v2.0 需求排期' });
  assert.equal(board.status, 201);
  fixture.boardId = board.body.id;
  fixture.listIds = board.body.lists.map((list) => list.id);
  await api.post(`/api/boards/${fixture.boardId}/members`).set(fixture.alice.auth).send({ username: 'bob' });
}

test('认证', async () => {
  const bad = await api.post('/api/auth/register').send({ username: 'a', password: '123' });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, 'VALIDATION_ERROR');

  const user = await signup('dave', '大卫');
  const again = await api.post('/api/auth/register').send({ username: 'dave', password: PORT_PASSWORD });
  assert.equal(again.status, 409);

  assert.equal((await login('dave', 'wrong')).status, 401);
  const ok = await login('dave');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.username, 'dave');

  assert.equal((await api.get('/api/boards')).status, 401);
  const tampered = ok.body.token.slice(0, -2) + 'zz';
  assert.equal((await api.get('/api/boards').set({ Authorization: `Bearer ${tampered}` })).status, 401);
  assert.deepEqual((await api.get('/api/auth/me').set(user.auth)).body, { id: user.user.id, username: 'dave', display_name: '大卫' });
});

test('看板、成员与权限', async () => {
  await setupBoard();
  const { alice, bob, carol, boardId } = fixture;

  const boards = await api.get('/api/boards').set(alice.auth);
  assert.equal(boards.body.length, 1);
  assert.equal(boards.body[0].role, 'owner');
  assert.equal(boards.body[0].member_count, 2);
  assert.deepEqual((await api.get(`/api/boards/${boardId}`).set(alice.auth)).body.lists.map((l) => l.name), ['待办', '进行中', '已完成']);

  // 非成员不能查看，也不能被重复添加
  assert.equal((await api.get(`/api/boards/${boardId}`).set(carol.auth)).status, 403);
  assert.equal((await api.post(`/api/boards/${boardId}/members`).set(alice.auth).send({ username: 'bob' })).status, 409);
  assert.equal((await api.post(`/api/boards/${boardId}/members`).set(alice.auth).send({ username: 'nobody' })).status, 404);

  // 普通成员不能改名、不能邀请、不能移除所有者
  assert.equal((await api.put(`/api/boards/${boardId}`).set(bob.auth).send({ name: 'x', description: '' })).status, 403);
  assert.equal((await api.post(`/api/boards/${boardId}/members`).set(bob.auth).send({ username: 'carol' })).status, 403);
  assert.equal((await api.delete(`/api/boards/${boardId}/members/${alice.user.id}`).set(alice.auth)).status, 400);

  const renamed = await api.put(`/api/boards/${boardId}`).set(alice.auth).send({ name: '电商小程序 v2.0', description: '迭代排期' });
  assert.equal(renamed.body.name, '电商小程序 v2.0');

  assert.equal((await api.get('/api/boards/999999').set(alice.auth)).status, 404);
  assert.equal((await api.get('/api/boards/abc').set(alice.auth)).status, 404);
});

test('列表与卡片', async () => {
  const { alice, bob, carol, boardId, listIds } = fixture;

  const created = await api.post(`/api/boards/${boardId}/lists`).set(bob.auth).send({ name: '测试中' });
  assert.equal(created.status, 201);
  const testListId = created.body.id;
  assert.equal(created.body.position, 4 * 1024);

  // 空列表可以删除
  const temp = (await api.post(`/api/boards/${boardId}/lists`).set(alice.auth).send({ name: '临时' })).body.id;
  assert.equal((await api.delete(`/api/lists/${temp}`).set(alice.auth)).status, 200);

  const card = (await api.post(`/api/lists/${listIds[0]}/cards`).set(bob.auth).send({ title: '首页改版' })).body;
  assert.equal(card.position, 1024);
  const second = (await api.post(`/api/lists/${listIds[0]}/cards`).set(bob.auth).send({ title: '接入支付' })).body;
  assert.equal(second.position, 2048);
  assert.equal((await api.post(`/api/lists/${listIds[0]}/cards`).set(bob.auth).send({ title: '' })).status, 422);

  // 有卡片的列表不能删除
  const blocked = await api.delete(`/api/lists/${listIds[0]}`).set(alice.auth);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'LIST_NOT_EMPTY');

  // 指派、截止日期、标签
  const updated = await api.put(`/api/cards/${card.id}`).set(alice.auth)
    .send({ assignee_id: bob.user.id, due_date: '2026-01-31', labels: ['前端', '高优', '前端'], description: '按设计稿实现' });
  assert.equal(updated.body.assignee_name, '小波');
  assert.equal(updated.body.due_date, '2026-01-31');
  assert.deepEqual(updated.body.labels, ['前端', '高优']);

  assert.equal((await api.put(`/api/cards/${card.id}`).set(alice.auth).send({ assignee_id: carol.user.id })).status, 422);
  assert.equal((await api.put(`/api/cards/${card.id}`).set(alice.auth).send({ due_date: '2026-13-40' })).status, 422);
  assert.equal((await api.put(`/api/cards/${card.id}`).set(alice.auth).send({ labels: ['a', 'b', 'c', 'd', 'e', 'f'] })).status, 422);
  assert.equal((await api.put(`/api/cards/${card.id}`).set(carol.auth).send({ title: '越权' })).status, 403);

  // 移动到空列表：成为第一张卡片
  const moved = await api.put(`/api/cards/${second.id}`).set(alice.auth).send({ list_id: testListId, position: 0 });
  assert.equal(moved.body.list_id, testListId);
  assert.equal(moved.body.position, 1024);

  // 再把另一张卡片插到它前面：位置取相邻两张卡片的中点
  const inserted = await api.put(`/api/cards/${card.id}`).set(alice.auth).send({ list_id: testListId, position: 0 });
  assert.equal(inserted.body.position, 512);
  const board = (await api.get(`/api/boards/${boardId}`).set(bob.auth)).body;
  assert.deepEqual(board.lists.find((l) => l.id === testListId).cards.map((c) => c.id), [card.id, second.id]);
  assert.equal(board.members.length, 2);

  // 移除成员后，其负责的卡片被取消指派；重新邀请后恢复访问
  const removed = await api.delete(`/api/boards/${boardId}/members/${bob.user.id}`).set(alice.auth);
  assert.equal(removed.body.lists.flatMap((l) => l.cards).find((c) => c.id === card.id).assignee_id, null);
  assert.equal((await api.get(`/api/boards/${boardId}`).set(bob.auth)).status, 403);
  await api.post(`/api/boards/${boardId}/members`).set(alice.auth).send({ username: 'bob' });
  assert.equal((await api.get(`/api/boards/${boardId}`).set(bob.auth)).status, 200);

  assert.equal((await api.delete(`/api/cards/${card.id}`).set(alice.auth)).status, 200);
  assert.equal((await api.get(`/api/boards/${boardId}/activities`).set(alice.auth)).body[0].action, 'card.delete');

  // 删除整个看板
  const scratchId = (await api.post('/api/boards').set(carol.auth).send({ name: '待删除' })).body.id;
  assert.equal((await api.delete(`/api/boards/${scratchId}`).set(carol.auth)).status, 200);
  assert.deepEqual((await api.get('/api/boards').set(carol.auth)).body, []);
});

test('排序间距耗尽时自动重排', async () => {
  const alice = await signup('erin', '小伊');
  const boardId = (await api.post('/api/boards').set(alice.auth).send({ name: '排序测试' })).body.id;
  const listId = (await api.post(`/api/boards/${boardId}/lists`).set(alice.auth).send({ name: 'L' })).body.id;

  // 反复插到第 0 位，位置会不断折半直到双精度无法再分
  let last;
  for (let i = 0; i < 70; i++) {
    last = (await api.post(`/api/lists/${listId}/cards`).set(alice.auth).send({ title: `卡片 ${i}` })).body;
    await api.put(`/api/cards/${last.id}`).set(alice.auth).send({ position: 0 });
  }
  const cards = (await api.get(`/api/boards/${boardId}`).set(alice.auth)).body.lists.find((l) => l.id === listId).cards;
  assert.equal(cards.length, 70);
  assert.equal(cards[0].id, last.id);
  const positions = cards.map((c) => c.position);
  assert.ok(positions.every((p, i) => i === 0 || p > positions[i - 1]), '位置应严格递增');
});

test('实时同步与在线状态', async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const { alice, bob, carol, boardId, listIds } = fixture;

  const connect = (token) => new Promise((resolve, reject) => {
    const socket = createClient(`http://127.0.0.1:${port}`, { auth: { token }, transports: ['websocket'] });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => reject(err));
  });
  const nextEvent = (socket, name) => new Promise((resolve) => socket.once(name, resolve));

  await assert.rejects(connect('bad-token'), /UNAUTHORIZED/);

  const aliceSocket = await connect(alice.token);
  const bobSocket = await connect(bob.token);
  const carolSocket = await connect(carol.token);

  // 非成员订阅会被拒绝
  assert.equal(await new Promise((resolve) => carolSocket.emit('board:subscribe', boardId, resolve)).then((r) => r.ok), false);

  const bobPresence = nextEvent(bobSocket, 'presence');
  const alicePresence = nextEvent(aliceSocket, 'presence');
  await new Promise((resolve) => aliceSocket.emit('board:subscribe', boardId, resolve));
  await new Promise((resolve) => bobSocket.emit('board:subscribe', boardId, resolve));
  const presence = await bobPresence;
  assert.deepEqual(presence.online.map((u) => u.username).sort(), ['alice', 'bob']);
  await alicePresence;

  // 小波通过 REST 新建卡片：小艾和小波都收到 board:changed 事件
  const aliceEvent = nextEvent(aliceSocket, 'board:changed');
  const bobEvent = nextEvent(bobSocket, 'board:changed');
  const card = await api.post(`/api/lists/${listIds[1]}/cards`).set(bob.auth).send({ title: '实时协作卡片' });
  const expected = { boardId, type: 'card', id: card.body.id };
  assert.deepEqual(await bobEvent, expected);
  assert.deepEqual(await aliceEvent, expected);

  // 小艾断开连接后，小波收到的在线列表只剩自己
  const left = nextEvent(bobSocket, 'presence');
  aliceSocket.close();
  assert.deepEqual((await left).online.map((u) => u.username), ['bob']);

  bobSocket.close();
  carolSocket.close();
  await new Promise((resolve) => server.close(resolve));
});
