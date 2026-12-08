'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { Hand, best } = require('../poker');
const { createServer } = require('../server');

test('轮子顺与七张牌择优', () => {
  assert.deepEqual(best('As 2d 3s 4h 5d 9c Tc'.split(' ')), [4, 5]);
  assert.deepEqual(best('As Ks Qs Js Ts 9s Tc'.split(' ')), [8, 14]);
});

test('短全下不足以重开加注，主池、边池及未跟注退款守恒', () => {
  const seats = [100, 100, 25].map((stack, index) => ({ index, id: String(index), stack }));
  const hand = new Hand(seats, 0, 5, 10);
  hand.act('0', 'raise', 20);
  hand.act('1', 'call');
  hand.act('2', 'raise', 25);
  assert.deepEqual(hand.options(), { call: 5, raise: null });
  hand.act('0', 'call');
  hand.act('1', 'call');
  hand.act('1', 'raise', 50);
  hand.act('0', 'raise', 75);
  hand.act('1', 'call');
  assert.equal(hand.result.showdown, true);
  assert.deepEqual(hand.result.pots.map(p => p.amount), [75, 150]);
  assert.equal(seats.reduce((sum, s) => sum + s.stack, 0), 225);

  const headsUp = [100, 100].map((stack, index) => ({ index, id: String(index), stack }));
  const fold = new Hand(headsUp, 0, 5, 10);
  fold.act('0', 'raise', 30);
  fold.act('1', 'fold');
  assert.deepEqual(headsUp.map(s => s.stack), [110, 90]);
  assert.equal(fold.result.pots.find(p => p.refund).amount, 20);
});

async function launch(dataDir, timers) {
  const server = createServer({ dataDir, ...timers });
  if (process.env.TEXAS_TEST_TCP !== '1') {
    const responses = new Set();
    const request = (route, token, body) => new Promise(resolve => {
      const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
      req.method = body ? 'POST' : 'GET';
      req.url = route;
      req.headers = token ? { authorization: 'Bearer ' + token } : {};
      const res = new EventEmitter();
      res.writeHead = status => { res.statusCode = status; };
      res.flushHeaders = () => {};
      res.write = chunk => {
        if (route === '/api/events' && chunk.startsWith('data: ')) {
          resolve({ status: res.statusCode, stream: res, value: JSON.parse(chunk.slice(6)) });
        }
      };
      res.end = content => {
        responses.delete(res);
        resolve({ status: res.statusCode, value: route.startsWith('/api/') ? JSON.parse(content) : String(content) });
      };
      res.destroy = () => {
        if (responses.delete(res)) res.emit('close');
      };
      responses.add(res);
      server.emit('request', req, res);
    });
    return {
      request,
      close: async () => {
        for (const response of responses) response.destroy();
        server.emit('close');
      }
    };
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const streams = [];
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const request = (route, token, body) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path: route, agent: false,
      method: body ? 'POST' : 'GET',
      headers: token ? { Authorization: 'Bearer ' + token } : {}
    }, res => {
      if (route === '/api/events' && res.statusCode === 200) {
        res.once('data', () => resolve({ status: res.statusCode, stream: res }));
        res.resume();
        streams.push(res);
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, value: route.startsWith('/api/') ? JSON.parse(data) : data }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const close = () => {
    const closed = once(server, 'close');
    server.close();
    for (const stream of streams) stream.destroy();
    for (const socket of sockets) socket.destroy();
    return closed;
  };
  return { request, close };
}

test('多人实时对局、重连、预约离桌、补码及重启', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'texas-test-'));
  const admin = 'test-history-admin';
  let game = await launch(dir, { resultMs: 1500, reconnectMs: 1000, adminToken: admin });
  async function request(route, token, body, status = 200) {
    const result = await game.request(route, token, body);
    assert.equal(result.status, status, JSON.stringify(result.value));
    return result.value;
  }
  const command = (token, type, fields, status) => request('/api/command', token, { type, ...fields }, status);
  const state = token => request('/api/state', token);
  async function player(name) {
    const { token } = await request('/api/session', null, { name }, 201);
    const { stream } = await game.request('/api/events', token);
    await command(token, 'borrow', { amount: '500' });
    return { token, stream, id: (await state(token)).me.id };
  }
  try {
    assert.match(await request('/'), /德州扑克/);
    const a = await player('甲');
    const b = await player('乙');
    const c = await player('丙');
    const d = await player('丁');
    const room = name => ({ name, small: 5, big: 10, min: 100, max: 500, capacity: 3, amount: '200' });
    const { table: { id: table } } = await command(a.token, 'create', room('一号桌'));
    const other = await command(d.token, 'create', room('二号桌'));
    assert.notEqual(other.table.id, table);
    assert.equal(other.tables.length, 2);
    await command(b.token, 'join', { id: table, amount: '200' });
    await command(a.token, 'borrow', { amount: '10' }, 400);
    const swap = async () => (await command(a.token, 'swapRequest', { table, target: b.id })).table.swap;
    const firstSwap = await swap();
    assert.equal((await state(b.token)).table.swap.id, firstSwap.id);
    await command(a.token, 'swapReply', { table, id: firstSwap.id, accept: true }, 400);
    const swapped = await command(b.token, 'swapReply', { table, id: firstSwap.id, accept: true });
    assert.deepEqual(swapped.table.seats.map(s => s.id), [b.id, a.id]);
    assert.equal(swapped.table.swap, null);
    const secondSwap = await swap();
    await command(b.token, 'swapReply', { table, id: secondSwap.id, accept: true });
    const pending = await swap();
    await command(b.token, 'ready', { table, value: true });
    await command(b.token, 'swapReply', { table, id: pending.id, accept: true }, 400);

    await command(b.token, 'blinds', { table, small: 3, big: 6 }, 400);
    await command(a.token, 'blinds', { table, small: 3, big: 6, actionSeconds: 0, readySeconds: 0 });
    await command(a.token, 'auto', { table, value: true });
    await command(a.token, 'ready', { table, value: true });
    const started = await command(b.token, 'ready', { table, value: true });
    assert.equal(started.table.phase, 'preflop');
    assert.equal(started.table.actor, a.id);
    assert.deepEqual(started.table.seats.map(s => s.cards.length), [0, 2]);
    assert.equal(started.table.pot, 9);
    assert.equal(started.table.deadline, null);
    assert.equal(started.table.seats[0].readyBy, null);
    assert.deepEqual(started.table.dealOrder, [b.id, a.id, b.id, a.id]);
    const joining = await command(c.token, 'join', { id: table, amount: '200' });
    assert.equal(joining.table.seats[2].waiting, true);
    await command(a.token, 'topup', { table, amount: '10' }, 400);
    a.stream.destroy();
    await new Promise(resolve => setTimeout(resolve, 120));
    await game.request('/api/events', a.token);
    assert.equal((await state(a.token)).table.seats[0].cards.length, 2);
    await command(b.token, 'schedule', { table, value: true });
    const move = { table, number: 1, turn: started.table.turn, action: 'fold' };
    const ended = await command(a.token, 'act', move);
    assert.equal(ended.table.phase, 'result');
    assert.equal(ended.table.deadline, null);
    await command(a.token, 'act', move, 400);
    await command(a.token, 'topup', { table, amount: '20' });
    await new Promise(resolve => setTimeout(resolve, 1700));
    const waiting = await state(a.token);
    assert.equal(waiting.table.phase, 'waiting');
    assert.equal(waiting.table.seats[0].ready, true);
    assert.deepEqual(waiting.table.result, ended.table.result);
    assert.deepEqual(waiting.table.seats[0].cards, ended.table.seats[0].cards);
    assert.deepEqual(waiting.table.seats[1].cards, []);
    assert.equal((await state(b.token)).table, null);
    assert.equal((await command(c.token, 'ready', { table, value: true })).table.number, 2);
    await command(b.token, 'repay', { amount: '100' });
    const history = async token => (await request('/api/history?page=0', token)).entries;
    const aHistory = await history(a.token);
    const bHistory = await history(b.token);
    assert.deepEqual((await request('/api/admin/history?id=' + b.id, admin)).entries, bHistory);
    assert.deepEqual(aHistory.map(entry => entry.type), ['hand', 'borrow']);
    assert.deepEqual(bHistory.map(entry => entry.type), ['repay', 'hand', 'borrow']);
    assert.equal(aHistory[0].amount, '-3');
    assert.equal(bHistory[1].amount, '3');
    assert.equal(bHistory[1].hand, 1);
    assert.equal(bHistory[1].table, '一号桌');
    assert.equal(bHistory[0].amount, '-100');
    assert.deepEqual((await history(c.token)).map(entry => entry.type), ['borrow']);
    await game.close();
    game = await launch(dir);
    const restored = await state(b.token);
    assert.equal(restored.me.wallet, '0');
    assert.equal(restored.me.debt, '400');
    assert.deepEqual(restored.tables, []);
    assert.deepEqual((await history(b.token)).map(entry => entry.type), ['repay', 'borrow']);
  } finally {
    await game.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('未准备超时退回带入，行动超时自动弃牌', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'texas-timers-'));
  const game = await launch(dir, { readyMs: 400, actionMs: 180, resultMs: 3000 });
  const register = async name => (await game.request('/api/session', null, { name })).value.token;
  const command = async (token, type, fields = {}) => {
    const response = await game.request('/api/command', token, { type, ...fields });
    assert.equal(response.status, 200, JSON.stringify(response.value));
    return response.value;
  };
  const state = async token => (await game.request('/api/state', token)).value;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const a = await register('早到');
    const b = await register('晚到');
    await command(a, 'borrow', { amount: '500' });
    await command(b, 'borrow', { amount: '500' });
    const config = { name: '超时桌', small: 5, big: 10, min: 100, max: 500, capacity: 2, amount: '200' };
    await command(a, 'create', config);
    await pause(550);
    assert.equal((await state(a)).me.wallet, '500');
    assert.equal((await state(a)).table, null);
    const { table: { id: table } } = await command(a, 'create', config);
    await command(b, 'join', { id: table, amount: '200' });
    await command(a, 'ready', { table, value: true });
    await command(b, 'ready', { table, value: true });
    await pause(350);
    const ended = (await state(a)).table;
    assert.equal(ended.phase, 'result');
    assert.equal(ended.seats[0].folded, true);
  } finally {
    await game.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('管理员可调整及清空负债，普通会话不能操作，筹码余额不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'texas-admin-'));
  let game = await launch(dir, { adminToken: 'test-admin-token' });
  try {
    const { value: { token } } = await game.request('/api/session', null, { name: '测试玩家' });
    await game.request('/api/command', token, { type: 'borrow', amount: '200' });
    assert.equal((await game.request('/api/admin/users', token)).status, 401);
    assert.equal((await game.request('/api/command', token, { type: 'rename', name: '   ' })).status, 400);
    const { value: renamed } = await game.request('/api/command', token, { type: 'rename', name: ' 测试新昵称 ' });
    assert.equal(renamed.me.name, '测试新昵称');
    assert.equal(renamed.me.debt, '200');
    assert.equal(renamed.me.wallet, '200');
    const admin = 'test-admin-token';
    assert.match((await game.request('/admin')).value, /清空所有玩家负债/);
    assert.match((await game.request('/admin.js')).value, /confirmOperation/);
    const { value: { users } } = await game.request('/api/admin/users?q=' + encodeURIComponent('测试'), admin);
    assert.equal(users.length, 1);
    const { id } = users[0];
    assert.equal(id, renamed.me.id);
    assert.equal(users[0].name, '测试新昵称');
    const adjust = (debt, previousDebt) => game.request('/api/admin/debt', admin, { id, debt, previousDebt });
    assert.equal((await adjust('350', '200')).status, 200);
    assert.equal((await adjust('0', '200')).status, 409);
    assert.equal((await adjust('0', '350')).status, 200);
    assert.equal((await adjust('-1', '0')).status, 400);
    const { value: state } = await game.request('/api/state', token);
    assert.equal(state.me.debt, '0');
    assert.equal(state.me.wallet, '200');
    const { value: other } = await game.request('/api/session', null, { name: '另一位玩家' });
    await game.request('/api/command', other.token, { type: 'borrow', amount: '120' });
    const historyPath = '/api/admin/history?id=' + id;
    assert.equal((await game.request(historyPath, token)).status, 401);
    const { value: adminHistory } = await game.request(historyPath, admin);
    assert.deepEqual(adminHistory.entries.map(entry => entry.type), ['debtAdjustment', 'debtAdjustment', 'borrow']);
    assert.equal((await game.request('/api/admin/clear-debts', admin, {})).status, 400);
    assert.equal((await game.request('/api/admin/clear-debts', token, { confirm: true })).status, 401);
    assert.equal((await adjust('10', '0')).status, 200);
    assert.equal((await game.request('/api/admin/clear-debts', admin, { confirm: true })).value.affected, 2);
    assert.equal((await game.request('/api/admin/clear-debts', admin, { confirm: true })).value.affected, 0);
    const { value: otherState } = await game.request('/api/state', other.token);
    assert.equal(otherState.me.debt, '0');
    assert.equal(otherState.me.wallet, '120');
    await game.close();
    game = await launch(dir);
    assert.equal((await game.request('/api/state', token)).value.me.name, '测试新昵称');
    const { value: { entries } } = await game.request('/api/history', token);
    assert.deepEqual(entries.filter(entry => entry.type === 'debtAdjustment').map(entry => [entry.before, entry.after]), [
      ['10', '0'], ['0', '10'], ['350', '0'], ['200', '350']
    ]);
    assert.equal((await game.request('/api/admin/users', admin)).status, 503);
  } finally {
    await game.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('强制弃牌离桌保持当前行动人，结算保留日志和最佳五张牌', () => {
  const seats = Array.from({ length: 3 }, (_, index) => ({ id: String(index), index, name: String(index), stack: 100 }));
  const hand = new Hand(seats, 0, 5, 10);
  const turn = hand.turn;
  assert.equal(hand.players[hand.actor].seat.id, '0');
  assert.equal(hand.forceFold(hand.players[1]), true);
  assert.equal(hand.players[hand.actor].seat.id, '0');
  assert.equal(hand.turn, turn);
  hand.act('0', 'call');
  while (!hand.result) hand.act(hand.players[hand.actor].seat.id, 'check');
  assert.equal(hand.result.players[1].bestCards.length, 0);
  assert.equal(hand.result.players[0].bestCards.length, 5);
  assert.deepEqual(hand.log.filter(entry => entry.cards).map(entry => entry.action), ['flop', 'turn', 'river']);
  assert.ok(hand.log.some(entry => entry.action === 'win'));
});

test('低筹码按房规离场，闲置房关闭，管理员删除后密钥失效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'texas-room-'));
  const admin = 'test-room-admin';
  const game = await launch(dir, { adminToken: admin, resultMs: 25, roomIdleMs: 750 });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const command = async (token, type, fields = {}) => {
    const response = await game.request('/api/command', token, { type, ...fields });
    assert.equal(response.status, 200, JSON.stringify(response.value));
    return response.value;
  };
  const state = async token => (await game.request('/api/state', token)).value;
  try {
    const { value: { token: a } } = await game.request('/api/session', null, { name: '甲' });
    const { value: { token: b } } = await game.request('/api/session', null, { name: '乙' });
    await command(a, 'borrow', { amount: '200' });
    await command(b, 'borrow', { amount: '200' });
    const room = { name: '测试桌', small: 5, big: 10, min: 100, max: 200, capacity: 2, amount: '100' };
    const { table: { id } } = await command(a, 'create', room);
    await command(b, 'join', { id, amount: '100' });
    await command(a, 'ready', { table: id, value: true });
    const { table } = await command(b, 'ready', { table: id, value: true });
    await command(a, 'act', { table: id, number: table.number, turn: table.turn, action: 'fold' });
    await pause(175);
    assert.equal((await state(a)).table.seats[0].stack, 95);
    await command(a, 'blinds', { table: id, small: 5, big: 10, kickBelowMin: true });
    assert.match((await state(a)).exitNotice.text, /低于下限/);
    await pause(900);
    const waiting = await state(b);
    assert.equal(waiting.table, null);
    assert.match(waiting.exitNotice.text, /已关闭/);
    assert.equal(waiting.me.wallet, '205');
    const { table: { id: allIn } } = await command(a, 'create', {
      ...room, small: 50, big: 100, min: 100, amount: '100'
    });
    await command(b, 'join', { id: allIn, amount: '100' });
    await command(a, 'ready', { table: allIn, value: true });
    const started = await command(b, 'ready', { table: allIn, value: true });
    const finished = await command(a, 'act', {
      table: allIn, number: started.table.number, turn: started.table.turn, action: 'call'
    });
    await pause(175);
    for (const player of [a, b]) {
      const current = await state(player);
      const result = finished.table.result.players.find(entry => entry.id === current.me.id);
      if (!result.received) {
        assert.equal(current.table, null);
        assert.match(current.exitNotice.text, /筹码已用完/);
      } else {
        await command(player, 'leave', { table: allIn });
      }
    }
    assert.equal((await game.request('/api/admin/delete-user', admin, { id: waiting.me.id, confirm: true })).status, 200);
    assert.equal((await game.request('/api/state', b)).status, 401);
    assert.ok(BigInt((await state(a)).me.wallet) >= 95n);
  } finally {
    await game.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
