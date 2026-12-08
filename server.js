'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const { Hand, requireRule: rule } = require('./poker');

function createServer({ dataDir = process.env.DATA_DIR || path.join(__dirname, 'data'),
  actionMs = 0, readyMs = 0, reconnectMs = 45000, resultMs = 8000, roomIdleMs = 3600000, adminToken = process.env.TEXAS_ADMIN_TOKEN } = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'bank.json');
  let bank = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { users: {}, ledger: [] };
  const users = new Map(Object.entries(bank.users).map(([token, u]) => [token, session(u)]));
  const tables = new Map();
  const played = new Map();

  function session({ id, name }) {
    return { id, name, wallet: 0n, streams: new Set(), offline: 0, table: null };
  }

  function persist(next) {
    const fd = fs.openSync(file + '.tmp', 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(file + '.tmp', file);
    bank = next;
  }

  function summary({ id, name, host, small, big, min, max, capacity, phase, seats }) {
    return { id, name, host, small, big, min, max, capacity, phase, count: seats.size };
  }

  function state(token, user) {
    const table = tables.get(user.table);
    const hand = table?.hand;
    const actor = hand?.players[hand.actor]?.seat.id;
    return {
      exitNotice: user.exitNotice,
      me: { id: user.id, name: user.name, wallet: String(user.wallet), debt: bank.users[token].debt },
      online: [...users.values()].filter(u => u.streams.size).length,
      tables: [...tables.values()].map(summary),
      table: table ? {
        ...summary(table), number: table.number, dealer: table.dealer, actor, turn: hand?.turn,
        actionSeconds: table.actionMs / 1000, readySeconds: table.readyMs / 1000,
        dealOrder: hand?.dealOrder || [], log: hand?.log || table.lastHand?.log || [],
        kickBelowMin: table.kickBelowMin,
        deadline: hand?.result ? null : table.deadline,
        board: hand?.board || table.lastHand?.board || [],
        result: hand?.result || (!hand ? table.lastHand?.result : null),
        pot: hand?.players.reduce((sum, p) => sum + p.paid, 0) || 0,
        options: actor === user.id ? { ...hand.options(), openingBet: hand.price === 0 } : null,
        swap: [...table.swaps.values()].find(s => s.from === user.id || s.to === user.id) || null,
        seats: [...table.seats.values()].sort((a, b) => a.index - b.index).map(seat => {
          const player = hand?.players.find(p => p.seat === seat);
          return {
            id: seat.id, index: seat.index, name: seat.name, stack: seat.stack, ready: seat.ready,
            readyBy: seat.readyBy, auto: seat.auto, leaving: seat.leaving, online: seat.user.streams.size > 0,
            waiting: Boolean(hand && !player), folded: player?.folded || false, bet: player?.bet || 0,
            cards: seat.id === user.id ? (hand ? player?.cards : table.lastHand?.cards.get(user.id)) || [] : []
          };
        })
      } : null
    };
  }

  function broadcast() {
    for (const [token, user] of users) {
      if (!user.streams.size) continue;
      const event = 'data: ' + JSON.stringify(state(token, user)) + '\n\n';
      for (const stream of user.streams) {
        if (stream.writableLength > 128 * 1024) stream.destroy();
        else stream.write(event);
      }
    }
  }

  function clearSwaps(table, id) {
    for (const [key, swap] of table.swaps) {
      if (swap.from === id || swap.to === id) table.swaps.delete(key);
    }
  }

  function release(table, seat, reason) {
    if (reason) seat.user.exitNotice = { id: randomUUID(), text: reason };
    clearSwaps(table, seat.id);
    seat.user.wallet += BigInt(seat.stack);
    seat.stack = 0;
    seat.user.table = null;
    table.seats.delete(seat.id);
    if (table.host === seat.id) table.host = table.seats.keys().next().value ?? null;
    if (!table.seats.size && !table.hand) tables.delete(table.id);
  }

  function leaveTable(table, seat, now) {
    const hand = table.hand;
    const player = hand?.players.find(p => p.seat === seat);
    if (player && hand.forceFold(player) && (hand.result || table.lastTurn !== hand.turn)) updateHand(table, now);
    release(table, seat);
  }

  function deadline(now, duration) {
    return duration > 0 ? now + duration : null;
  }

  function updateHand(table, now) {
    table.lastTurn = table.hand.turn;
    const result = table.hand.result;
    table.phase = result ? 'result' : table.hand.street;
    if (result) {
      for (const { seat } of table.hand.players) {
        if (table.seats.get(seat.id) !== seat) {
          seat.user.wallet += BigInt(seat.stack);
          seat.stack = 0;
        }
      }
      for (const player of result.players) {
        if (table.hand.players.find(p => p.seat.id === player.id).seat.user.deleted) continue;
        const history = played.get(player.id) || [];
        history.push({
          type: 'hand', amount: String(player.received - player.paid), at: now,
          table: table.name, hand: table.number
        });
        played.set(player.id, history);
      }
    }
    table.deadline = table.hand.result ? now + resultMs : deadline(now, table.actionMs);
  }

  function progress(table, now) {
    const expired = seat => seat.user.offline && now - seat.user.offline >= reconnectMs;
    let changed = false;
    if (table.hand) {
      if (table.deadline === null || now < table.deadline) return false;
      const hand = table.hand;
      if (!hand.result) {
        hand.act(hand.players[hand.actor].seat.id, hand.options().call ? 'fold' : 'check');
        updateHand(table, now);
        return true;
      }
      table.lastHand = {
        board: hand.board,
        result: hand.result, log: hand.log,
        cards: new Map(hand.players.map(p => [p.seat.id, p.cards]))
      };
      table.hand = null;
      table.phase = 'waiting';
      table.waitingSince = now;
      table.deadline = null;
      changed = true;
      for (const seat of table.seats.values()) {
        if (seat.leaving || expired(seat)) release(table, seat);
        else if (seat.stack === 0) release(table, seat, '筹码已用完，已离桌');
        else if (table.kickBelowMin && seat.stack < table.min) release(table, seat, '筹码低于下限，已离桌');
        else {
          seat.ready = seat.auto && !seat.user.offline;
          seat.readyBy = deadline(now, table.readyMs);
        }
      }
      if (!table.seats.size) tables.delete(table.id);
    }
    if (now - table.waitingSince >= roomIdleMs) {
      for (const seat of table.seats.values()) release(table, seat, '房间等待开局超过一小时，已关闭');
      tables.delete(table.id);
      return true;
    }
    for (const seat of table.seats.values()) {
      if (table.kickBelowMin && seat.stack < table.min) {
        release(table, seat, '筹码低于下限，已离桌');
        changed = true;
      } else if (expired(seat) || (!seat.ready && seat.readyBy !== null && now >= seat.readyBy)) {
        release(table, seat, '等待准备或重连超时，已离桌');
        changed = true;
      }
    }
    const seats = [...table.seats.values()].sort((a, b) => a.index - b.index);
    if (seats.length < 2 || !seats.every(s => s.ready && !s.user.offline)) return changed;
    table.dealer = (seats.find(s => s.index > table.dealer) || seats[0]).index;
    table.lastHand = null;
    table.swaps.clear();
    table.number++;
    table.hand = new Hand(seats, table.dealer, table.small, table.big);
    updateHand(table, now);
    return true;
  }

  function amount(value) {
    rule(typeof value === 'string' && /^[1-9]\d{0,127}$/.test(value), '请输入正整数');
    return BigInt(value);
  }

  function config({ small, big, min, max, capacity }) {
    rule([small, big, min, max, capacity].every(Number.isSafeInteger) &&
      small > 0 && big > small && min >= big && max >= min && max <= 1e9 &&
      capacity >= 2 && capacity <= 12, '请检查盲注、带入范围和座位数');
    return { small, big, min, max, capacity };
  }

  function timeLimit(seconds, fallback) {
    if (seconds === undefined) return fallback;
    rule(Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 86400, '限时须为 0–86400 秒');
    return seconds * 1000;
  }

  function sit(table, user, buyIn, now) {
    rule(!user.table && table.seats.size < table.capacity, '你已入座或牌桌已满');
    rule(buyIn >= BigInt(table.min) && buyIn <= BigInt(table.max) && buyIn <= user.wallet, '带入超限或筹码不足');
    const occupied = new Set([...table.seats.values()].map(s => s.index));
    let index = 0;
    while (occupied.has(index)) index++;
    table.seats.set(user.id, {
      id: user.id, name: user.name, user, index, stack: Number(buyIn),
      auto: false, ready: false, leaving: false, readyBy: deadline(now, table.readyMs)
    });
    user.wallet -= buyIn;
    user.table = table.id;
    user.exitNotice = null;
  }

  function nickname(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    rule(name.length >= 1 && name.length <= 24, '昵称须为 1–24 个字符');
    return name;
  }

  function command(token, user, body) {
    const now = Date.now();
    let table = tables.get(user.table);
    const seat = table?.seats.get(user.id);
    if (body.type === 'rename') {
      rule(!table, '请先离桌，再修改昵称');
      const name = nickname(body.name);
      if (name !== user.name) {
        persist({ ...bank, users: { ...bank.users, [token]: { ...bank.users[token], name } } });
        user.name = name;
      }
    } else if (body.type === 'borrow' || body.type === 'repay') {
      rule(!table, '请先离桌，再进入银行');
      const value = amount(body.amount);
      const current = BigInt(bank.users[token].debt);
      const borrow = body.type === 'borrow';
      rule(borrow || (value <= current && value <= user.wallet), '可用筹码或待还债务不足');
      const delta = borrow ? value : -value;
      persist({
        users: { ...bank.users, [token]: { ...bank.users[token], debt: String(current + delta) } },
        ledger: [...bank.ledger, { serial: randomUUID(), id: user.id, type: body.type, amount: body.amount, at: now }]
      });
      user.wallet += delta;
    } else if (body.type === 'create' || body.type === 'join') {
      if (body.type === 'create') {
        const name = typeof body.name === 'string' && body.name.trim().slice(0, 32);
        rule(name, '请输入牌桌名称');
        table = { id: randomUUID(), name, ...config(body),
          actionMs: timeLimit(body.actionSeconds, actionMs), readyMs: timeLimit(body.readySeconds, readyMs), host: user.id, seats: new Map(), swaps: new Map(),
          phase: 'waiting', dealer: -1, number: 0, hand: null, deadline: null,
          waitingSince: now, kickBelowMin: body.kickBelowMin === true };
      } else {
        table = tables.get(body.id);
        rule(table, '牌桌已关闭');
      }
      sit(table, user, amount(body.amount), now);
      tables.set(table.id, table);
    } else {
      rule(seat && body.table === table.id, '牌桌已变化，请刷新状态');
      const hand = table.hand;
      const player = hand?.players.find(p => p.seat === seat);
      switch (body.type) {
        case 'ready':
          rule(!hand, '请等待本局结束');
          seat.ready = body.value === true;
          if (seat.ready) clearSwaps(table, seat.id);
          if (!seat.ready) seat.readyBy = deadline(now, table.readyMs);
          break;
        case 'swapRequest': {
          const target = table.seats.get(body.target);
          rule(!hand && !seat.ready && target && target !== seat && !target.ready, '双方都须尚未准备');
          const occupied = [...table.swaps.values()].some(s =>
            [s.from, s.to].some(id => id === seat.id || id === target.id));
          rule(!occupied, '已有待处理的换座申请');
          const id = randomUUID();
          table.swaps.set(id, { id, from: seat.id, to: target.id });
          break;
        }
        case 'swapReply': {
          const swap = table.swaps.get(body.id);
          rule(!hand && swap && (swap.to === seat.id || (swap.from === seat.id && body.accept === false)), '换座申请已失效');
          const from = table.seats.get(swap.from);
          const to = table.seats.get(swap.to);
          rule(from && to && !from.ready && !to.ready, '双方都须尚未准备');
          if (body.accept === true) [from.index, to.index] = [to.index, from.index];
          table.swaps.delete(swap.id);
          break;
        }
        case 'auto': seat.auto = body.value === true; break;
        case 'topup': {
          rule(!hand || hand.result, '只能在两局之间补充筹码');
          const value = amount(body.amount);
          rule(user.wallet >= value && BigInt(seat.stack) + value <= BigInt(table.max), '可用筹码不足或超过最高带入');
          user.wallet -= value;
          seat.stack += Number(value);
          break;
        }
        case 'blinds':
          rule(!hand && table.host === user.id, '只有房主能在等待开局时修改盲注');
          Object.assign(table, config({ ...table, small: body.small, big: body.big }), {
            actionMs: timeLimit(body.actionSeconds, table.actionMs),
            readyMs: timeLimit(body.readySeconds, table.readyMs),
            kickBelowMin: body.kickBelowMin === undefined ? table.kickBelowMin : body.kickBelowMin === true
          });
          for (const s of table.seats.values()) {
            s.ready = false;
            s.readyBy = deadline(now, table.readyMs);
          }
          break;
        case 'schedule':
          rule(hand && player, '你可以直接离桌');
          seat.leaving = body.value === true;
          break;
        case 'leave':
          leaveTable(table, seat, now);
          break;
        case 'act':
          rule(hand && !hand.result && (table.deadline === null || now < table.deadline) &&
            body.number === table.number && body.turn === hand.turn, '行动已过期');
          hand.act(user.id, body.action, body.amount);
          updateHand(table, now);
          break;
        default: throw new Error('未知命令');
      }
    }
    if (table && tables.has(table.id)) progress(table, now);
    broadcast();
    return state(token, user);
  }

  function send(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  async function readBody(req) {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      rule(length <= 8192, '请求过大');
      chunks.push(chunk);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    rule(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '无效请求');
    return parsed;
  }

  function historyFor(id, searchParams) {
    const page = Number(searchParams.get('page') ?? 0);
    rule(Number.isSafeInteger(page) && page >= 0 && page <= Math.floor(Number.MAX_SAFE_INTEGER / 25) - 1, '无效页码');
    const transactions = bank.ledger.filter(entry => entry.id === id).map(({ type, amount, at, before, after }) => ({
      type, at, before, after, amount: type === 'repay' ? '-' + amount : amount
    }));
    const entries = [...transactions, ...(played.get(id) || [])].reverse().sort((a, b) => b.at - a.at);
    return { entries: entries.slice(page * 25, (page + 1) * 25), more: entries.length > (page + 1) * 25 };
  }

  const assets = {
    '/': ['index.html', 'text/html'],
    '/admin': ['admin.html', 'text/html'],
    '/admin.js': ['admin.js', 'text/javascript'],
    '/app.js': ['app.js', 'text/javascript'],
    '/style.css': ['style.css', 'text/css']
  };
  const server = http.createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && Object.hasOwn(assets, pathname)) {
        const [name, type] = assets[pathname];
        const content = fs.readFileSync(path.join(__dirname, 'public', name));
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache',
          'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
        return res.end(content);
      }
      if (req.method === 'POST' && pathname === '/api/session') {
        const { name } = await readBody(req);
        const token = randomBytes(32).toString('hex');
        const record = { id: randomUUID(), name: nickname(name), debt: '0' };
        persist({ ...bank, users: { ...bank.users, [token]: record } });
        users.set(token, session(record));
        return send(res, 201, { token });
      }
      if (pathname.startsWith('/api/admin/')) {
        if (!adminToken) return send(res, 503, { error: '管理员入口尚未配置' });
        const supplied = Buffer.from(req.headers.authorization || '');
        const expected = Buffer.from('Bearer ' + adminToken);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return send(res, 401, { error: '管理员口令无效' });
        }
        if (pathname === '/api/admin/users' && req.method === 'GET') {
          const query = (searchParams.get('q') || '').trim().toLowerCase();
          const entries = Object.values(bank.users)
            .filter(user => user.name.toLowerCase().includes(query) || user.id === query)
            .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id));
          return send(res, 200, { users: entries.slice(0, 50), total: entries.length });
        }
        if (pathname === '/api/admin/history' && req.method === 'GET') {
          const id = searchParams.get('id');
          const player = Object.values(bank.users).find(record => record.id === id);
          rule(player, '找不到玩家');
          return send(res, 200, historyFor(id, searchParams));
        }
        if (pathname === '/api/admin/clear-debts' && req.method === 'POST') {
          const { confirm } = await readBody(req);
          rule(confirm === true, '请确认清空全员负债');
          const updated = { ...bank.users };
          const ledger = [];
          const at = Date.now();
          const batch = randomUUID();
          for (const [key, player] of Object.entries(bank.users)) {
            if (player.debt === '0') continue;
            updated[key] = { ...player, debt: '0' };
            ledger.push({ serial: randomUUID(), batch, id: player.id, type: 'debtAdjustment',
              at, amount: String(-BigInt(player.debt)), before: player.debt, after: '0' });
          }
          if (ledger.length) {
            persist({ users: updated, ledger: [...bank.ledger, ...ledger] });
            broadcast();
          }
          return send(res, 200, { affected: ledger.length });
        }
        if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
          const { id, confirm } = await readBody(req);
          rule(confirm === true, '请确认删除玩家');
          const entry = Object.entries(bank.users).find(([, player]) => player.id === id);
          rule(entry, '找不到玩家');
          const [key] = entry;
          const records = { ...bank.users };
          delete records[key];
          persist({ users: records, ledger: bank.ledger.filter(item => item.id !== id) });
          const removed = users.get(key);
          users.delete(key);
          removed.deleted = true;
          for (const stream of removed.streams) stream.destroy();
          const table = tables.get(removed.table);
          if (table) {
            const now = Date.now();
            leaveTable(table, table.seats.get(id), now);
            if (tables.has(table.id)) progress(table, now);
          }
          played.delete(id);
          broadcast();
          return send(res, 200, { ok: true });
        }
        if (pathname === '/api/admin/debt' && req.method === 'POST') {
          const { id, debt, previousDebt } = await readBody(req);
          rule(typeof debt === 'string' && /^(0|[1-9][0-9]{0,127})$/.test(debt), '请输入非负整数');
          const entry = Object.entries(bank.users).find(([, record]) => record.id === id);
          rule(entry, '找不到玩家');
          const [key, record] = entry;
          if (record.debt !== previousDebt) return send(res, 409, { error: '负债已变化，请刷新后重试' });
          if (record.debt === debt) return send(res, 200, record);
          const updated = { ...record, debt };
          persist({
            users: { ...bank.users, [key]: updated },
            ledger: [...bank.ledger, {
              serial: randomUUID(), id, type: 'debtAdjustment',
              at: Date.now(), amount: String(BigInt(debt) - BigInt(record.debt)),
              before: record.debt, after: debt
            }]
          });
          broadcast();
          return send(res, 200, updated);
        }
        return send(res, 404, { error: '接口不存在' });
      }
      if (!pathname.startsWith('/api/')) return send(res, 404, { error: '页面不存在' });
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      const user = users.get(token);
      if (!user) return send(res, 401, { error: '请先输入昵称' });
      if (req.method === 'GET' && pathname === '/api/history') {
        return send(res, 200, historyFor(user.id, searchParams));
      }
      if (req.method === 'GET' && pathname === '/api/state') return send(res, 200, state(token, user));
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        const table = tables.get(user.table);
        const seat = table?.seats.get(user.id);
        if (table) progress(table, Date.now());
        const wasOffline = user.offline;
        user.offline = 0;
        user.streams.add(res);
        if (wasOffline && user.table && seat?.auto && !table.hand) seat.ready = true;
        if (user.table) progress(tables.get(user.table), Date.now());
        res.on('close', () => {
          user.streams.delete(res);
          if (!user.streams.size) user.offline = Date.now();
          broadcast();
        });
        return broadcast();
      }
      if (req.method === 'POST' && pathname === '/api/command') {
        const body = await readBody(req);
        if (!users.has(token)) return send(res, 401, { error: '登录已失效' });
        return send(res, 200, command(token, user, body));
      }
      return send(res, 404, { error: '接口不存在' });
    } catch (error) {
      if (error.code) {
        console.error(error);
        return send(res, 500, { error: '服务器暂时无法完成操作' });
      }
      return send(res, 400, { error: error.message });
    }
  });
  const timer = setInterval(() => {
    let changed = false;
    const now = Date.now();
    for (const table of tables.values()) if (progress(table, now)) changed = true;
    if (changed) broadcast();
  }, 100);
  const heartbeat = setInterval(() => {
    for (const user of users.values()) for (const stream of user.streams) stream.write(': heartbeat\n\n');
  }, 15000);
  timer.unref();
  heartbeat.unref();
  server.on('close', () => {
    clearInterval(timer);
    clearInterval(heartbeat);
  });
  return server;
}

if (require.main === module) {
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, host, () => console.log('Texas2 http://' + host + ':' + port));
}
module.exports = { createServer };
