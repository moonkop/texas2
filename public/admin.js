'use strict';
const $ = id => document.getElementById(id);
const unlock = $('unlock');
const search = $('search');
const form = $('adjust-form');
const dialog = $('adjust');
let token = '';
let selected;
let busy = false;
let searchVersion = 0;

const confirmation = $('admin-confirm');
const historyDialog = $('player-history');

function confirmOperation(title, message) {
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  confirmation.returnValue = '';
  confirmation.showModal();
  $('confirm-cancel').focus();
  return new Promise(resolve => {
    confirmation.addEventListener('close', () => resolve(confirmation.returnValue === 'yes'), { once: true });
  });
}

$('confirm-yes').onclick = () => confirmation.close('yes');
$('confirm-cancel').onclick = () => confirmation.close();
$('history-close').onclick = () => historyDialog.close();

async function showHistory(player, page = 0) {
  if (!await confirmOperation('查看玩家流水', '确认查看「' + player.name + '」的流水记录？')) return;
  try {
    const { entries, more } = await request('history?id=' + encodeURIComponent(player.id) + '&page=' + page);
    const rows = $('admin-history-rows');
    if (!page) rows.replaceChildren();
    const labels = { borrow: '借入筹码', repay: '归还筹码', hand: '牌桌输赢', debtAdjustment: '管理员调整负债' };
    for (const entry of entries) {
      const row = document.createElement('p');
      const detail = entry.type === 'hand' ? entry.table + ' · 第 ' + entry.hand + ' 局' :
        entry.type === 'debtAdjustment' ? entry.before + ' → ' + entry.after : '';
      const amount = BigInt(entry.amount);
      row.textContent = [labels[entry.type], (amount > 0n ? '+' : '') + amount.toLocaleString('zh-CN'),
        detail, new Date(entry.at).toLocaleString('zh-CN')].filter(Boolean).join(' · ');
      rows.append(row);
    }
    if (!entries.length && !page) rows.textContent = '暂无流水';
    $('player-history-title').textContent = player.name + '的流水';
    $('admin-history-more').hidden = !more;
    $('admin-history-more').onclick = () => showHistory(player, page + 1);
    if (!historyDialog.open) historyDialog.showModal();
  } catch (error) {
    $('admin-status').textContent = error.message;
  }
}

async function request(path, body) {
  const response = await fetch('/api/admin/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function list() {
  const version = ++searchVersion;
  const query = search.querySelector('input').value;
  const { users, total } = await request('users?q=' + encodeURIComponent(query));
  if (version !== searchVersion) return;
  const root = $('players');
  root.replaceChildren();
  for (const player of users) {
    const row = document.createElement('article');
    row.className = 'panel row admin-player';
    const info = document.createElement('div');
    const name = document.createElement('strong');
    const id = document.createElement('small');
    const debt = document.createElement('small');
    name.textContent = player.name;
    id.textContent = player.id;
    debt.textContent = '当前负债 ' + BigInt(player.debt).toLocaleString('zh-CN');
    info.append(name, id, debt);
    const edit = document.createElement('button');
    edit.textContent = '调整负债';
    edit.onclick = () => {
      selected = player;
      $('adjust-title').textContent = '调整 ' + player.name + ' 的负债';
      $('adjust-current').textContent = debt.textContent;
      $('adjust-status').textContent = '';
      form.elements.debt.value = player.debt;
      dialog.showModal();
      form.elements.debt.select();
    };
    const history = document.createElement('button');
    history.textContent = '查看流水';
    history.onclick = () => showHistory(player);
    const remove = document.createElement('button');
    remove.textContent = '删除用户';
    remove.onclick = async () => {
      if (busy) return;
      busy = true;
      try {
        if (!await confirmOperation('删除用户', '永久删除「' + player.name + '」及其负债和流水？')) return;
        await request('delete-user', { id: player.id, confirm: true });
        await list();
        $('admin-status').textContent = '已删除 ' + player.name;
      } catch (error) {
        $('admin-status').textContent = error.message;
      } finally {
        busy = false;
      }
    };
    row.append(info, history, edit, remove);
    root.append(row);
  }
  $('admin-status').textContent = !total ? '没有匹配的玩家' :
    total > users.length ? '显示前 50 位玩家，可用昵称或 ID 缩小范围。' : '';
}

unlock.onsubmit = async event => {
  event.preventDefault();
  token = unlock.querySelector('input').value;
  try {
    await list();
    unlock.reset();
    unlock.hidden = true;
    $('manage').hidden = false;
  } catch (error) {
    token = '';
    $('admin-status').textContent = error.message;
  }
};
search.onsubmit = async event => {
  event.preventDefault();
  if (!await confirmOperation('查询玩家', '确认按当前条件查询玩家？')) return;
  list().catch(error => { $('admin-status').textContent = error.message; });
};
$('lock').onclick = async () => {
  if (!await confirmOperation('退出管理', '确认退出当前管理会话？')) return;
  searchVersion++;
  token = '';
  $('players').replaceChildren();
  $('admin-status').textContent = '';
  $('manage').hidden = true;
  unlock.hidden = false;
};
$('adjust-zero').onclick = () => { form.elements.debt.value = '0'; };
$('adjust-cancel').onclick = () => dialog.close();
form.onsubmit = async event => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  $('adjust-status').textContent = '';
  try {
    const debt = form.elements.debt.value;
    if (!await confirmOperation('确认调整负债', selected.name + '：' + selected.debt + ' → ' + debt)) return;
    await request('debt', { id: selected.id, debt, previousDebt: selected.debt });
    dialog.close();
    await list();
    $('admin-status').textContent = '负债已更新';
  } catch (error) {
    (dialog.open ? $('adjust-status') : $('admin-status')).textContent = error.message;
  } finally {
    busy = false;
  }
};


$('clear-debts').onclick = async () => {
  if (busy) return;
  busy = true;
  try {
    if (!await confirmOperation('清空所有玩家负债', '确认将所有玩家的负债设为 0？本次操作会为每位受影响的玩家记录一笔流水。')) return;
    const { affected } = await request('clear-debts', { confirm: true });
    await list();
    $('admin-status').textContent = affected ? '已清空 ' + affected + ' 位玩家的负债' : '所有玩家的负债已为 0';
  } catch (error) {
    $('admin-status').textContent = error.message;
  } finally {
    busy = false;
  }
};
