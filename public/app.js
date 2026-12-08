'use strict';
const $ = id => document.getElementById(id);
const phases = { waiting: '等待准备', preflop: '翻前', flop: '翻牌', turn: '转牌', river: '河牌', result: '本局结算' };
const suits = { c: '♣', d: '♦', h: '♥', s: '♠' };
let token = localStorage.getItem('texas2-session');
let state;
let busy = false;
let connected = false;
let previous = {};
let audio;
const scenes = ['lobby', 'bank', 'table'];
let scene;
let historyPage = 0;
let historyRequest = 0;
let toastTimer;

function showScene(next) {
  const before = scene;
  scene = state?.table ? 'table' : next === 'bank' ? 'bank' : 'lobby';
  for (const name of scenes) $(name).hidden = name !== scene;
  if (location.hash !== '#' + scene) history.replaceState(null, '', '#' + scene);
  if (before !== scene) {
    closeOverlay();
    if (scene === 'bank') loadHistory();
  }
}

function openOverlay(title, content, kind, key = '') {
  const dialog = $('overlay');
  $('overlay-title').textContent = title;
  $('overlay-content').replaceChildren(...content);
  dialog.dataset.kind = kind;
  dialog.dataset.key = key;
  if (!dialog.open) dialog.showModal();
}

function closeOverlay() {
  if ($('overlay').open) $('overlay').close();
}

function element(tag, label, className) {
  const el = document.createElement(tag);
  if (label !== undefined) el.textContent = label;
  if (className) el.className = className;
  return el;
}

function button(label, handler, primary = false) {
  const el = element('button', label, primary ? 'primary' : '');
  el.type = 'button';
  el.onclick = handler;
  return el;
}

function holdButton(label, handler) {
  const control = button(label, () => {});
  control.classList.add('hold-button');
  control.setAttribute('aria-label', label + '（长按 0.3 秒）');
  let timer;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    control.classList.remove('holding');
  };
  const start = () => {
    if (timer !== undefined || busy) return;
    control.classList.add('holding');
    timer = setTimeout(() => {
      cancel();
      if (control.isConnected) handler();
    }, 300);
  };
  control.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    control.setPointerCapture(event.pointerId);
    start();
  };
  control.onpointermove = event => {
    if (!control.hasPointerCapture(event.pointerId)) return;
    const rect = control.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) cancel();
  };
  const release = () => {
    if (timer !== undefined) showToast('请长按按钮');
    cancel();
  };
  control.onpointerup = release;
  control.onpointercancel = control.onlostpointercapture = control.onblur = cancel;
  control.onkeydown = event => {
    if (![' ', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    if (!event.repeat) start();
  };
  control.onkeyup = event => {
    if ([' ', 'Enter'].includes(event.key)) {
      event.preventDefault();
      release();
    }
  };
  return control;
}

const dealSpeed = 0.3;

function dealCard(card, position) {
  const origin = $('deck-origin').getBoundingClientRect();
  const target = card.getBoundingClientRect();
  if (!target.width || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const x = origin.x + (origin.width - target.width) / 2 - target.x;
  const y = origin.y + (origin.height - target.height) / 2 - target.y;
  card.animate([
    { transform: 'translate(' + x + 'px, ' + y + 'px) rotate(-18deg) scale(.72)', opacity: 0.2 },
    { transform: 'translate(0, 0)', opacity: 1 }
  ], {
    duration: 240 / dealSpeed,
    delay: position * 75 / dealSpeed,
    easing: 'cubic-bezier(.2,.7,.25,1)',
    fill: 'backwards'
  });
}

function showToast(message, duration = 2000) {
  const toast = $('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, duration);
}

function notice(error) {
  $('notice').textContent = error || '';
  $('notice').hidden = !error;
}

async function api(path, body, key = token) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

async function cmd(type, fields = {}) {
  if (busy) return;
  busy = true;
  notice();
  $('bank-feedback').hidden = true;
  try {
    const update = await api('/api/command', { type, table: state.table?.id, ...fields });
    // While the event stream is active, snapshots arrive in server order there.
    if (!connected) render(update);
    if (type === 'borrow' || type === 'repay') {
      $('bank-feedback').textContent = (type === 'borrow' ? '已借入 ' : '已归还 ') + format(fields.amount) + ' 筹码';
      $('bank-feedback').hidden = false;
      loadHistory();
    }
    return true;
  } catch (error) {
    notice(error.message);
    const panel = $('overlay-content');
    if ($('overlay').open) {
      panel.querySelector('.overlay-error')?.remove();
      panel.append(element('p', error.message, 'overlay-error'));
    }
    if (state?.table) renderActions(state.table, state.table.seats.find(s => s.id === state.me.id), true);
  } finally {
    busy = false;
  }
}

function sound(notes) {
  if (!$('sound').checked || !audio || audio.state !== 'running') return;
  notes.forEach((frequency, i) => {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const start = audio.currentTime + i * 0.1;
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.045, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.16);
    osc.connect(gain).connect(audio.destination);
    osc.start(start);
    osc.stop(start + 0.17);
  });
}

function drawCards(target, cards, count) {
  const root = $(target);
  if (root.dataset.cards === cards.join() && root.childElementCount === count) return;
  root.dataset.cards = cards.join();
  root.replaceChildren(...Array.from({ length: count }, (_, i) => {
    const card = cards[i];
    if (!card) return element('span', '·', 'card empty');
    return element('span', card[0].replace('T', '10') + suits[card[1]],
      'card' + ('dh'.includes(card[1]) ? ' red' : ''));
  }));
}

function format(amount) {
  return BigInt(amount).toLocaleString('zh-CN');
}

async function loadHistory(page = 0) {
  const request = ++historyRequest;
  const list = $('history-list');
  const status = $('history-status');
  const more = $('history-more');
  if (!page) list.replaceChildren();
  status.textContent = '正在加载流水…';
  status.hidden = false;
  more.hidden = true;
  try {
    const data = await api('/api/history?page=' + page);
    if (request !== historyRequest) return;
    const labels = { borrow: '借入筹码', repay: '归还筹码', hand: '牌桌输赢', debtAdjustment: '管理员调整负债' };
    for (const entry of data.entries) {
      const value = BigInt(entry.amount);
      const row = element('li');
      const info = element('div');
      const time = new Date(entry.at).toLocaleString('zh-CN');
      let detail = time;
      if (entry.type === 'hand') detail = entry.table + ' · 第 ' + entry.hand + ' 局 · ' + time;
      if (entry.type === 'debtAdjustment') detail = format(entry.before) + ' → ' + format(entry.after) + ' · ' + time;
      info.append(element('strong', labels[entry.type]), element('small', detail));
      row.append(info, element('strong', (value > 0n ? '+' : '') + format(entry.amount),
        entry.type === 'debtAdjustment' ? '' : value > 0n ? 'history-credit' : value < 0n ? 'history-debit' : ''));
      list.append(row);
    }
    historyPage = page;
    more.hidden = !data.more;
    more.textContent = '查看更多';
    status.hidden = list.childElementCount > 0;
    status.textContent = '暂无筹码流水';
  } catch (error) {
    if (request !== historyRequest) return;
    status.textContent = '流水加载失败：' + error.message;
    more.hidden = false;
    more.textContent = '重试';
  }
}

function lobby() {
  $('online').textContent = state.online + ' 人在线';
  const rooms = $('rooms');
  const existing = new Map([...rooms.children].map(el => [el.dataset.id, el]));
  rooms.querySelector('[data-empty]')?.remove();
  for (const table of state.tables) {
    let form = existing.get(table.id);
    if (!form) {
      form = element('form', undefined, 'panel');
      form.dataset.id = table.id;
      const id = element('small', table.id);
      const row = element('div', undefined, 'row');
      const label = element('label', '带入筹码');
      const input = element('input');
      input.name = 'amount';
      input.inputMode = 'numeric';
      input.pattern = '[1-9][0-9]*';
      input.value = table.min;
      input.required = true;
      label.append(input);
      row.append(label, element('button', '加入牌桌'));
      form.className = 'panel room';
      const info = element('div', undefined, 'room-info');
      const heading = element('div');
      heading.append(element('strong'), element('small', undefined, 'meta'));
      const icon = element('span', '♠', 'room-icon');
      icon.setAttribute('aria-hidden', 'true');
      info.append(icon, heading);
      id.className = 'room-id';
      form.append(info, id, row);
      form.onsubmit = event => {
        event.preventDefault();
        cmd('join', { id: table.id, amount: input.value });
      };
      rooms.append(form);
    }
    existing.delete(table.id);
    form.querySelector('strong').textContent = table.name;
    form.querySelector('.meta').textContent = [
      table.count + '/' + table.capacity + ' 人', phases[table.phase],
      '盲注 ' + table.small + '/' + table.big, '带入 ' + table.min + '–' + table.max
    ].join(' · ');
    const join = form.querySelector('button');
    const full = table.count >= table.capacity;
    join.textContent = full ? '已满座' : '加入牌桌';
    join.disabled = full;
  }
  for (const node of existing.values()) node.remove();
  if (!state.tables.length) {
    const empty = element('p', '暂无牌桌，创建一张邀请好友入座。', 'panel empty meta');
    empty.dataset.empty = '';
    rooms.append(empty);
  }
}

function renderActions(table, me, force = false) {
  const root = $('actions');
  const key = JSON.stringify([table.id, table.number, table.turn, table.phase, me.ready, table.options]);
  if (!force && root.dataset.key === key) return;
  root.dataset.key = key;
  root.replaceChildren();
  if (table.phase === 'waiting') {
    root.append(button(me.ready ? '取消准备' : '准备', () => cmd('ready', { value: !me.ready }), !me.ready));
    return;
  }
  const options = table.options;
  if (!options) return;
  const act = (action, amount) => cmd('act', { action, amount, number: table.number, turn: table.turn });
  root.append(holdButton('Fold', () => act('fold')),
    holdButton(options.call ? 'Call ' + options.call : 'Check', () => act(options.call ? 'call' : 'check')));
  if (options.raise) {
    const label = options.openingBet ? 'Bet' : 'Raise';
    root.append(button(label, () => betOverlay(label, table, act), true));
  }
}

function betOverlay(label, table, act) {
  const { min, max } = table.options.raise;
  const form = element('form', undefined, 'bet-form');
  const range = element('input');
  range.type = 'range';
  range.setAttribute('aria-label', label + ' slider');
  const input = element('input');
  input.type = 'number';
  input.setAttribute('aria-label', label + ' amount');
  input.required = true;
  for (const control of [range, input]) {
    control.min = min;
    control.max = max;
    control.value = min;
  }
  const confirm = element('button', label, 'primary');
  const update = () => {
    confirm.textContent = Number(input.value) === max ? 'All In · ' + format(max) : label + ' · ' + input.value;
  };
  range.oninput = () => { input.value = range.value; update(); };
  input.oninput = () => { range.value = input.value; update(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (await act('raise', Number(input.value))) closeOverlay();
  };
  update();
  const presets = element('div', undefined, 'presets bet-presets');
  for (const multiplier of [2, 3, 4, 5, 6]) {
    const total = multiplier * table.big;
    const preset = button(multiplier + '× BB', () => {
      input.value = range.value = total;
      update();
    });
    preset.disabled = total < min || total > max;
    presets.append(preset);
  }
  presets.append(button('All In', () => {
    input.value = range.value = max;
    update();
  }));
  form.append(presets);
  form.append(element('p', '本轮总下注 · ' + format(min) + '–' + format(max), 'meta'), range, input, confirm);
  openOverlay(label, [form], 'bet', [table.id, table.number, table.turn].join());
}

function swapOverlay() {
  const table = state.table;
  const pending = table.swap;
  const me = table.seats.find(seat => seat.id === state.me.id);
  if (table.phase !== 'waiting' || me.ready) return;
  if (pending) {
    const incoming = pending.to === me.id;
    const other = table.seats.find(seat => seat.id === (incoming ? pending.from : pending.to));
    const reply = async accept => {
      if (await cmd('swapReply', { id: pending.id, accept })) closeOverlay();
    };
    const actions = element('div', undefined, 'overlay-actions');
    actions.append(button(incoming ? '拒绝' : '撤销申请', () => reply(false)));
    if (incoming) actions.append(button('同意换座', () => reply(true), true));
    openOverlay('调换座位', [element('p', incoming ? other.name + ' 想与你调换座位。' : '等待 ' + other.name + ' 同意。'), actions], 'swap', pending.id);
    return;
  }
  const targets = table.seats.filter(seat => seat.id !== me.id && !seat.ready);
  const list = element('div', undefined, 'swap-list');
  for (const seat of targets) list.append(button(
    seat.name + ' · 座位 ' + (seat.index + 1),
    async () => {
      if (await cmd('swapRequest', { target: seat.id })) {
        // The next snapshot replaces the picker with the pending request.
        if (state.table?.swap) swapOverlay();
      }
    }
  ));
  if (!targets.length) list.append(element('p', '目前没有可换座的玩家。', 'meta'));
  openOverlay('调换座位', [list], 'swap');
}

function tableBack() {
  const table = state.table;
  const me = table.seats.find(seat => seat.id === state.me.id);
  if (['waiting', 'result'].includes(table.phase) || me.folded || me.waiting) {
    cmd('leave');
    return;
  }
  const actions = [button('继续游戏', closeOverlay)];
  actions.push(button(me.leaving ? '取消预约' : '本局结束后离桌', async () => {
    if (await cmd('schedule', { value: !me.leaving })) closeOverlay();
  }, true));
  actions.push(button('Fold 并离桌', () => cmd('leave')));
  openOverlay('离开牌桌', [element('p', '已投入底池的筹码将留在本局。'), ...actions], 'exit');
}

function playerCards(cards, hiddenCards) {
  const row = element('div', undefined, 'seat-cards');
  if (hiddenCards) {
    for (let i = 0; i < 2; i++) {
      const back = element('span', '♠', 'mini-card card-back');
      back.setAttribute('aria-hidden', 'true');
      row.append(back);
    }
  }
  for (const card of cards) {
    row.append(element('span', card[0].replace('T', '10') + suits[card[1]],
      'mini-card' + ('dh'.includes(card[1]) ? ' red' : '')));
  }
  return row;
}

function celebrateWinners(table, winners, delay) {
  if (!winners.size || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const felt = $('felt');
  const bounds = felt.getBoundingClientRect();
  const pot = $('pot').getBoundingClientRect();
  const layer = element('div', undefined, 'win-effects');
  layer.setAttribute('aria-hidden', 'true');
  felt.append(layer);

  const flash = element('span', undefined, 'win-flash');
  layer.append(flash);
  flash.animate([
    { opacity: 0, transform: 'scale(.55)' },
    { opacity: .9, transform: 'scale(1)', offset: .28 },
    { opacity: 0, transform: 'scale(1.16)' }
  ], { duration: 1000, delay, fill: 'backwards' });

  const originX = pot.left + pot.width / 2 - bounds.left;
  const originY = pot.top + pot.height / 2 - bounds.top;
  const flights = [];
  table.seats.forEach((seat, i) => {
    if (!winners.has(seat.id)) return;
    const target = $('seats').children[i].querySelector('.seat-identity').getBoundingClientRect();
    const x = target.left + target.width / 2 - bounds.left - originX;
    const y = target.top + target.height / 2 - bounds.top - originY;
    for (let chip = 0; chip < 6; chip++) {
      const particle = element('span', '♠', 'win-chip');
      particle.style.left = originX + 'px';
      particle.style.top = originY + 'px';
      layer.append(particle);
      const spread = (chip - 2.5) * 10;
      const flight = particle.animate([
        { transform: 'translate(-50%, -50%) scale(.4)', opacity: 0 },
        { transform: 'translate(' + (x * .42 + spread) + 'px, ' + (y * .42 - 26) + 'px) rotate(155deg)', opacity: 1, offset: .48 },
        { transform: 'translate(' + (x - 8) + 'px, ' + (y - 8) + 'px) rotate(320deg) scale(.65)', opacity: 0 }
      ], { duration: 680, delay: delay + chip * 65, easing: 'ease-out', fill: 'both' });
      flights.push(flight.finished);
    }
  });
  Promise.allSettled(flights).then(() => layer.remove());
}

function tableView(table) {
  const me = table.seats.find(s => s.id === state.me.id);
  const actor = table.seats.find(s => s.id === table.actor);
  const winners = new Set(table.result?.pots.filter(p => !p.refund).flatMap(p => p.winners));
  const justSettled = table.phase === 'result' && previous.id === table.id &&
    (previous.phase !== 'result' || previous.number !== table.number);
  if (table.phase !== 'result') $('felt').querySelector('.win-effects')?.remove();
  $('table-name').textContent = table.name;
  $('table-blinds').textContent = '盲注 ' + table.small + '/' + table.big;
  $('phase').textContent = table.number ? '第 ' + table.number + ' 局 · ' + phases[table.phase] : phases[table.phase];
  $('pot').textContent = '底池 · ' + format(table.pot);
  const sameTable = previous.id === table.id;
  const newHand = sameTable && table.number !== previous.number;
  const dealOrder = table.dealOrder || [];
  drawCards('board', table.board, 5);
  if (sameTable) {
    const start = newHand ? 0 : previous.board;
    for (let i = start; i < table.board.length; i++) {
      dealCard($('board').children[i], (newHand ? dealOrder.length : 0) + i - start);
    }
  }
  const dialog = $('overlay');
  if (dialog.open && dialog.dataset.kind === 'bet' &&
      (!table.options?.raise || dialog.dataset.key !== [table.id, table.number, table.turn].join())) closeOverlay();
  if (dialog.open && dialog.dataset.kind === 'swap') {
    if (table.phase !== 'waiting' || me.ready || (dialog.dataset.key && !table.swap)) closeOverlay();
    else if (table.swap && dialog.dataset.key !== table.swap.id) swapOverlay();
  }
  $('swap-open').hidden = table.phase !== 'waiting' || me.ready;
  $('swap-open').textContent = table.swap?.to === me.id ? '收到换座申请' : table.swap ? '查看换座申请' : '调换座位';
  if (table.swap?.to === me.id && previous.swap !== table.swap.id && !dialog.open) swapOverlay();
  const seats = $('seats');
  const seatKey = JSON.stringify([table.seats, table.actor, table.dealer, table.host, table.phase, table.capacity, table.result, [...winners]]);
  if (seats.dataset.key !== seatKey) {
    seats.dataset.key = seatKey;
    seats.replaceChildren(...table.seats.map(seat => {
      const card = element('div', undefined, 'seat');
      const offset = (seat.index - me.index + table.capacity) % table.capacity;
      const angle = offset * 2 * Math.PI / table.capacity;
      card.style.left = (50 + 38 * Math.sin(angle)) + '%';
      card.style.top = (50 + 40 * Math.cos(angle)) + '%';
      card.classList.toggle('seat-upper', Math.cos(angle) < 0);
      card.classList.toggle('seat-left', Math.sin(angle) < 0);
      card.classList.toggle('mine', seat.id === me.id);
      card.classList.toggle('current', seat.id === table.actor);
      card.classList.toggle('winner', winners.has(seat.id));
      card.classList.toggle('folded', seat.folded);
      const badges = [];
      if (seat.id === table.host) badges.push('房主');
      if (seat.index === table.dealer && table.phase !== 'waiting') badges.push('庄');
      if (seat.waiting) badges.push('等下局');
      if (seat.folded) badges.push('已弃牌');
      if (seat.ready && table.phase === 'waiting') badges.push('已准备');
      if (!seat.online) badges.push('离线');
      if (seat.leaving) badges.push('将离桌');
      const avatar = element('span', [...seat.name][0].toUpperCase(), 'seat-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      const info = element('div', undefined, 'seat-info');
      info.append(element('strong', seat.name + (seat.id === me.id ? '（你）' : '')),
        element('strong', format(seat.stack), 'seat-stack'));
      if (seat.bet) info.append(element('span', '本圈 ' + format(seat.bet), 'seat-bet'));
      if (winners.has(seat.id)) {
        const crown = element('span', '✦', 'winner-mark');
        crown.setAttribute('aria-label', '胜者');
        card.append(crown);
      }
      if (badges.length) info.append(element('small', badges.join(' · '), 'seat-badges'));
      const shown = table.result?.players.find(p => p.id === seat.id)?.cards;
      const cards = seat.id === me.id ? seat.cards : shown || [];
      const hiddenCards = ['preflop', 'flop', 'turn', 'river'].includes(table.phase)
        && !seat.folded && !seat.waiting && !cards.length;
      if (shown?.length && seat.id !== me.id) card.classList.add('revealed');
      if (cards.length || hiddenCards) card.append(playerCards(cards, hiddenCards));
      const identity = element('div', undefined, 'seat-identity');
      identity.append(avatar, info);
      card.append(identity);
      return card;
    }));
    if (newHand) {
      const dealtSeats = new Map(table.seats.map((seat, i) => [seat.id, seats.children[i]]));
      const dealtCounts = new Map();
      dealOrder.forEach((id, position) => {
        const index = dealtCounts.get(id) || 0;
        const card = dealtSeats.get(id)?.querySelectorAll('.mini-card')[index];
        if (card) dealCard(card, position);
        dealtCounts.set(id, index + 1);
      });
    }
  }
  if (justSettled) {
    const newCards = table.board.length - (newHand ? 0 : previous.board);
    const cardsInFlight = (newHand ? dealOrder.length : 0) + newCards;
    const delay = cardsInFlight > 0 ? (240 + (cardsInFlight - 1) * 75) / dealSpeed : 0;
    celebrateWinners(table, winners, delay);
  }
  const result = $('result');
  result.hidden = !table.result;
  if (table.result) {
    result.replaceChildren(...table.result.players.map(p => {
      const net = p.received - p.paid;
      const won = winners.has(p.id);
      const row = element('div', undefined, won ? 'result-winner' : '');
      row.append(element('p', (won ? '✦ ' : '') + p.name + ' · 净筹码 ' + (net > 0 ? '+' : '') + net));
      if (won && p.bestCards?.length) row.append(playerCards(p.bestCards, false));
      return row;
    }));
  }
  const log = $('hand-log');
  const events = table.log || [];
  const logKey = table.id + '/' + table.number + '/' + events.length;
  if (log.dataset.key !== logKey) {
    log.dataset.key = logKey;
    const streetNames = { flop: '翻牌', turn: '转牌', river: '河牌' };
    log.replaceChildren(...events.map(event => {
      if (event.cards) {
        const row = element('li', streetNames[event.action] + ' ');
        row.append(playerCards(event.cards, false));
        return row;
      }
      const action = event.action === 'win' ? '获胜' : event.action;
      return element('li', event.name + ' · ' + action + (event.amount === undefined ? '' : ' ' + format(event.amount)));
    }));
    log.scrollTop = log.scrollHeight;
  }
  $('status').textContent = table.options ? '轮到你行动' : actor ? '等待 ' + actor.name + ' 行动' :
    me.waiting ? '下一局入场' : table.phase === 'waiting' ? '全员准备后开局' : '本局已结算';
  renderActions(table, me);
  $('auto').checked = me.auto;
  $('topup').hidden = !['waiting', 'result'].includes(table.phase);
  $('blinds').hidden = table.host !== me.id || table.phase !== 'waiting';
  const blindsKey = [table.id, table.small, table.big, table.actionSeconds, table.readySeconds, table.kickBelowMin].join();
  if ($('blinds').dataset.key !== blindsKey) {
    $('blinds').dataset.key = blindsKey;
    $('blinds').elements.small.value = table.small;
    $('blinds').elements.big.value = table.big;
    $('blinds').elements.actionSeconds.value = table.actionSeconds ?? 0;
    $('blinds').elements.kickBelowMin.checked = table.kickBelowMin;
    $('blinds').elements.readySeconds.value = table.readySeconds ?? 0;
  }
  $('schedule').hidden = table.phase === 'waiting' || me.waiting || me.folded || table.phase === 'result';
  $('schedule').textContent = me.leaving ? '取消预约离桌' : '预约离桌';
  $('leave').hidden = !me.waiting && !me.folded && !['waiting', 'result'].includes(table.phase);
  if (previous.id === table.id) {
    if (table.phase === 'result' && previous.phase !== 'result') sound([440, 554, 660]);
    else if (table.number !== previous.number || table.board.length > previous.board) sound([480]);
  }
  previous = { id: table.id, phase: table.phase, number: table.number, board: table.board.length, swap: table.swap?.id };
}

function render(update) {
  const before = state?.table?.id;
  if (update.exitNotice && state?.exitNotice?.id !== update.exitNotice.id) {
    showToast(update.exitNotice.text, 5000);
  }
  state = update;
  $('login-panel').hidden = true;
  $('game').hidden = false;
  $('name').textContent = state.me.name;
  $('wallet').textContent = format(state.me.wallet);
  $('debt').textContent = format(state.me.debt);
  if (state.table) {
    showScene('table');
    tableView(state.table);
  } else {
    if (before) closeOverlay();
    showScene(before ? 'lobby' : scene || (location.hash === '#bank' ? 'bank' : 'lobby'));
    $('felt').querySelector('.win-effects')?.remove();
    previous = {};
    lobby();
  }
  clock();
}

function clock() {
  const table = state?.table;
  const seat = table?.seats.find(s => s.id === state.me.id);
  const preparing = table?.phase === 'waiting' && seat && !seat.ready;
  const acting = table?.phase !== 'result' && Boolean(table?.actor);
  const deadline = preparing && table.readySeconds !== 0 ? seat.readyBy :
    acting && table.actionSeconds !== 0 ? table.deadline : null;
  $('clock').textContent = deadline ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) + ' 秒' :
    preparing || acting ? '不限时' : '';
}

async function connect() {
  while (token) {
    $('connection').textContent = '连接中';
    try {
      const response = await fetch('/api/events', { headers: { Authorization: 'Bearer ' + token } });
      if (response.status === 401) {
        localStorage.removeItem('texas2-session');
        token = null;
        closeOverlay();
        state = undefined;
        previous = {};
        scene = undefined;
        $('login-panel').hidden = false;
        $('game').hidden = true;
        $('connection').textContent = '';
        return;
      }
      if (!response.ok) throw new Error('连接失败');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      try {
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const event = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!event.startsWith('data: ')) continue;
            connected = true;
            $('connection').textContent = '实时在线';
            render(JSON.parse(event.slice(6)));
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch {
      $('connection').textContent = '连接中断，正在重连';
    }
    connected = false;
    await new Promise(resolve => setTimeout(resolve, 900));
  }
}

$('open-bank').onclick = () => showScene('bank');
$('bank-back').onclick = () => showScene('lobby');
$('table-back').onclick = tableBack;
$('swap-open').onclick = swapOverlay;
$('overlay-close').onclick = closeOverlay;
window.addEventListener('hashchange', () => {
  if (state) showScene(location.hash === '#bank' ? 'bank' : 'lobby');
});
for (const preset of document.querySelectorAll('[data-amount]')) {
  preset.onclick = () => { $('bank-form').elements.amount.value = preset.dataset.amount; };
}
$('rename').onclick = () => {
  const form = element('form', undefined, 'rename-form');
  const label = element('label', '新昵称');
  const input = element('input');
  input.value = state.me.name;
  input.required = true;
  input.maxLength = 24;
  input.autocomplete = 'nickname';
  label.append(input);
  form.append(label, element('button', '保存昵称', 'primary'));
  form.onsubmit = async event => {
    event.preventDefault();
    if (await cmd('rename', { name: input.value })) closeOverlay();
  };
  openOverlay('修改昵称', [form], 'rename');
  input.select();
};
const createForm = $('create');
$('create-shortcut').onclick = () => {
  openOverlay('创建牌桌', [createForm], 'create');
  createForm.elements.name.focus();
};
$('history-more').onclick = () => {
  loadHistory($('history-list').childElementCount ? historyPage + 1 : 0);
};

$('logout').onclick = () => {
  const key = element('input');
  key.readOnly = true;
  key.value = token;
  key.setAttribute('aria-label', '账号密钥');
  openOverlay('退出登录', [
    element('p', '请保存账号密钥。在另一台设备打开同一个游戏服务器，输入密钥即可登录。'),
    key,
    button('复制密钥', async event => {
      const copyButton = event.currentTarget;
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(key.value);
        else {
          // The game can also run over plain HTTP on a local network.
          key.focus();
          key.select();
          const copied = document.execCommand('copy');
          key.setSelectionRange(0, 0);
          copyButton.focus();
          if (!copied) throw new Error('copy failed');
        }
        copyButton.textContent = '已复制';
      } catch {
        copyButton.textContent = '复制失败，请重试';
      }
    }),
    button('确认退出', () => {
      localStorage.removeItem('texas2-session');
      location.reload();
    }, true)
  ], 'logout');
};
$('key-login').onsubmit = async event => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  notice();
  const form = event.currentTarget;
  const key = form.elements.key.value.trim();
  try {
    const update = await api('/api/state', undefined, key);
    localStorage.setItem('texas2-session', key);
    token = key;
    form.reset();
    render(update);
    connect();
  } catch (error) {
    notice(error.message);
  } finally {
    busy = false;
  }
};
$('login').onsubmit = async event => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  notice();
  try {
    const session = await api('/api/session', { name: new FormData(event.currentTarget).get('name') });
    token = session.token;
    localStorage.setItem('texas2-session', token);
    $('login-panel').hidden = true;
    connect();
  } catch (error) { notice(error.message); }
  finally { busy = false; }
};
$('bank-form').onsubmit = event => {
  event.preventDefault();
  const type = event.submitter?.value || 'borrow';
  const amount = new FormData(event.currentTarget).get('amount');
  const label = type === 'borrow' ? '借入' : '归还';
  const actions = element('div', undefined, 'overlay-actions');
  actions.append(button('取消', closeOverlay), button('确认' + label, async () => {
    if (await cmd(type, { amount })) closeOverlay();
  }, true));
  openOverlay('确认' + label, [element('p', '确定' + label + ' ' + format(amount) + ' 筹码？'), actions], 'bank');
};
createForm.onsubmit = async event => {
  event.preventDefault();
  const body = Object.fromEntries(new FormData(event.currentTarget));
  for (const key of ['small', 'big', 'min', 'max', 'capacity', 'actionSeconds', 'readySeconds']) body[key] = Number(body[key]);
  body.kickBelowMin = event.currentTarget.elements.kickBelowMin.checked;
  if (await cmd('create', body)) closeOverlay();
};
$('blinds').onsubmit = event => {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  cmd('blinds', {
    small: Number(fields.get('small')), big: Number(fields.get('big')),
    actionSeconds: Number(fields.get('actionSeconds')), readySeconds: Number(fields.get('readySeconds')), kickBelowMin: event.currentTarget.elements.kickBelowMin.checked
  });
};
$('topup').onsubmit = event => {
  event.preventDefault();
  cmd('topup', { amount: new FormData(event.currentTarget).get('amount') });
};
$('auto').onchange = event => cmd('auto', { value: event.target.checked });
$('leave').onclick = () => cmd('leave');
$('schedule').onclick = () => cmd('schedule', { value: !state.table.seats.find(s => s.id === state.me.id).leaving });
$('sound').checked = localStorage.getItem('texas2-sound') === 'yes';
document.addEventListener('click', () => {
  if (!$('sound').checked) return;
  const Context = window.AudioContext || window.webkitAudioContext;
  if (Context && !audio) audio = new Context();
  if (audio?.state === 'suspended') audio.resume().catch(() => {});
});
$('sound').onchange = event => localStorage.setItem('texas2-sound', event.target.checked ? 'yes' : 'no');
setInterval(clock, 250);
if (token) connect();
else $('login-panel').hidden = false;
