(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const local = new LocalGame();
  const board = el('board');
  const panel = el('connection');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let remote = null;
  let status = 'offline';
  let linkMessage = '';
  let pending = false;
  let hints = false;
  let lastGrid = '';
  const state = () => remote ?? local.state;
  const blocked = () => pending || (remote ? status !== 'online' : status !== 'offline');

  // Keep the same button per number across snapshots, including BLE polls.
  const tiles = new Map();
  const slots = [];
  for (let i = 0; i < 9; ++i) {
    const slot = document.createElement('span');
    slot.className = 'slot';
    slot.style.gridArea = cell(i);
    slot.setAttribute('aria-hidden', 'true');
    slots.push(slot);
    board.append(slot);
    if (!i) continue;
    const button = document.createElement('button');
    button.className = 'tile';
    button.textContent = i;
    button.addEventListener('click', () => act(i));
    board.append(button);
    tiles.set(i, button);
  }

  function cell(index) {
    return (Math.floor(index / 3) + 1) + ' / ' + (index % 3 + 1);
  }

  function positionTiles(s) {
    const grid = s.board.join('') + s.filled;
    if (grid === lastGrid) return;
    const changed = s.board.filter((n, i) => String(n) !== lastGrid[i]).length;
    const slide = changed === 2 && s.filled === 9 && lastGrid[9] === '9' && !reduced.matches;
    lastGrid = grid;
    slots.forEach((slot, index) => {
      slot.className = 'slot' + (index >= s.filled ? ' empty' : s.board[index] ? '' : ' blank');
    });
    for (const [n, tile] of tiles) {
      const i = s.board.indexOf(n);
      tile.hidden = i < 0 || i >= s.filled;
      if (tile.hidden || tile.style.gridArea === cell(i)) continue;
      const start = slide && tile.getBoundingClientRect();
      tile.style.gridArea = cell(i);
      if (slide && tile.animate) {
        const end = tile.getBoundingClientRect();
        tile.animate([
          { transform: 'translate(' + (start.left - end.left) + 'px,' + (start.top - end.top) + 'px)' },
          { transform: 'none' }
        ], { duration: 155, easing: 'ease-out' });
      }
    }
  }

  function describe(s) {
    if (remote && status !== 'online')
      return status === 'offline' ? '连接已断开，保留上次棋局。' : linkMessage;
    if (s.demo) return ['等待演示', '演示进行中', '演示已通关', '演示统计', '等待演示'][s.phase] + '，请按 S4 继续';
    if (s.initError) return '录入有误，请在板上重新输入这一格';
    if (s.phase === 0) return s.filled ? '已录入 ' + s.filled + ' / 9 格，请在板上按 S2 继续' : '在板上按 S4 随机开局，或按 S2 逐格录入';
    if (s.phase === 2 || s.phase === 3) return s.phase === 2 ? '恭喜通关！数字已全部归位。' : '已通关，开发板正在显示步数';
    if (s.moveError) return '这一步无效，请选与空格相邻的数字';
    if (hints) return '点击带有橙色圆点的数字即可移动';
    return '点击空格旁的数字，将它移入空格';
  }

  function render() {
    const s = state();
    const play = s.phase === 1 && !s.demo;
    const won = s.phase === 2 || s.phase === 3;
    const lock = blocked() || s.demo;
    positionTiles(s);
    for (const [n, tile] of tiles) {
      const marked = hints && play && !!(s.hint & (1 << (8 - n)));
      tile.classList.toggle('hint', marked);
      tile.setAttribute('aria-label', String(n) + (marked ? '，可移动' : ''));
      tile.disabled = lock || !play;
    }
    el('mode').textContent = !remote ? '本地试玩' : status !== 'online' ? '上次棋局' :
      s.demo ? '演示模式' : s.phase === 0 ? '录入棋盘' : '开发板实况';
    el('parity').hidden = s.filled !== 9;
    el('parity').classList.toggle('odd', !s.solvable);
    el('parity').querySelector('use').setAttribute('href', s.solvable ? '#check' : '#x');
    el('parity').querySelector('span').textContent = won ? '已通关' : s.solvable ? '有解' : '无解';
    el('valid').textContent = String(s.valid).padStart(2, '0');
    el('invalid').textContent = String(s.invalid).padStart(2, '0');
    el('invalid').classList.toggle('nonzero', s.invalid > 0);
    el('hints').setAttribute('aria-checked', String(hints));
    el('hints').disabled = !play;
    el('undo').disabled = lock || !s.canUndo;
    el('redo').disabled = lock || !s.canRedo;
    el('shuffle').hidden = !!remote;
    el('shuffle').disabled = blocked();
    el('boardHelp').hidden = !remote || status === 'offline';
    el('resume').hidden = !remote || status !== 'offline';
    const message = describe(s);
    if (el('message').textContent !== message) el('message').textContent = message;
    el('message').className = remote && status !== 'online' || s.moveError || s.initError ? 'error' : won ? 'win' : '';
  }

  async function act(cmd) {
    if (blocked() || state().demo) return;
    if (!remote) {
      local.send(cmd);
      render();
      return;
    }
    pending = true;
    render();
    let failure;
    try {
      await ble.send(cmd);
    } catch (error) {
      // A missed reply can hide a completed move. Never send it twice.
      failure = error.message;
    } finally {
      pending = false;
      render();
      if (failure && status === 'online') el('message').textContent = failure;
    }
  }

  function renderConnection() {
    const available = BoardBLE.supported();
    const active = status !== 'offline';
    el('link').classList.toggle('live', status === 'online');
    el('link').querySelector('span').textContent = {
      offline: remote ? '重新连接' : '连接开发板', connecting: '连接中',
      online: '已连接 EGO1', reconnecting: '重连中'
    }[status];
    el('settings').hidden = active;
    el('connect').hidden = active || !available;
    el('disconnect').hidden = !active;
    el('disconnect').textContent = remote ? '断开连接，回到本地试玩' : '取消连接';
    el('linkStatus').className = status === 'online' ? 'good' : '';
    el('linkStatus').textContent = !window.isSecureContext ? '请通过 HTTPS 打开本页，普通局域网 HTTP 地址无法使用网页蓝牙。' :
      !available ? '当前浏览器未提供网页蓝牙。安卓手机可用 Chrome 通过 HTTPS 打开本页，本地试玩不受影响。' :
      status === 'online' ? '已同步 EGO1。断开连接会保留板上的棋局。' : linkMessage;
  }

  const ble = new BoardBLE({
    onStatus(next, message) {
      status = next;
      linkMessage = message;
      renderConnection();
      if (status !== 'online') render();
    },
    onState(snapshot) {
      remote = snapshot;
      render();
    }
  });

  function resume() {
    remote = null;
    ble.disconnect('');
    panel.close();
  }

  el('link').onclick = () => {
    renderConnection();
    panel.showModal();
  };
  el('connect').onclick = async () => {
    try {
      await ble.connect({ service: el('service').value, write: el('write').value, notify: el('notify').value });
      panel.close();
    } catch {
      // The transport reports the specific reason through onStatus.
    }
  };
  el('resume').onclick = el('disconnect').onclick = resume;
  panel.addEventListener('close', () => {
    if (status === 'connecting') ble.disconnect('');
  });
  el('boardHelp').onclick = el('help').onclick = () => el('guide').showModal();
  document.querySelectorAll('.close').forEach(button => {
    button.onclick = () => button.closest('dialog').close();
  });
  el('shuffle').onclick = () => { local.shuffle(); render(); };
  el('hints').onclick = () => { hints = !hints; render(); };
  el('undo').onclick = () => act(9);
  el('redo').onclick = () => act(10);
  document.addEventListener('keydown', event => {
    if (event.repeat || document.querySelector('dialog[open]') || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      event.preventDefault();
      el(key === 'y' || event.shiftKey ? 'redo' : 'undo').click();
    } else if (/^[1-8]$/.test(event.key)) {
      tiles.get(Number(event.key)).click();
    }
  });
  renderConnection();
  render();
})();
