/* 协同看板前端：原生 JS 单页应用。写操作走 REST，其他人通过 Socket.IO 收到变更后重新拉取看板。 */
(function () {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const COLORS = ['#4f6ef7', '#22a06b', '#f59e0b', '#8b5cf4', '#ec4899', '#14b8a6', '#ef6c4d'];
  const state = {
    token: localStorage.getItem('token'),
    user: null,
    mode: 'login',
    socket: null,
    board: null,
    subscribed: null,
    online: new Set(),
    activities: [],
    showActivity: false,
    composer: null,
    drag: null,
    pendingRedraw: false,
  };
  let refreshTimer = null;

  // ---------- 工具 ----------
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function colorFor(text) {
    let hash = 0;
    for (const ch of String(text)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return COLORS[hash % COLORS.length];
  }

  function avatar(user, online) {
    return '<span class="avatar' + (online ? ' online' : '') + '" style="background:' + colorFor(user.username) + '" title="' +
      esc(user.display_name) + (online ? '（在线）' : '') + '">' + esc(Array.from(user.display_name).slice(0, 2).join('')) + '</span>';
  }

  function timeAgo(iso) {
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 7 * 86400000) return Math.floor(diff / 86400000) + ' 天前';
    return new Date(iso).toLocaleDateString('zh-CN');
  }

  function today() {
    return new Date().toLocaleDateString('sv-SE');
  }

  function toast(message, type = 'success') {
    const node = document.createElement('div');
    node.className = 'toast ' + type;
    node.textContent = message;
    $('#toast-root').appendChild(node);
    setTimeout(() => node.remove(), 2600);
  }

  async function api(path, options = {}) {
    const headers = {};
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    const config = { method: options.method || 'GET', headers };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      config.body = JSON.stringify(options.body);
    }
    const res = await fetch('/api' + path, config);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && state.user) logout(data.message);
    if (!res.ok) throw new Error(data.message || '请求失败（' + res.status + '）');
    return data;
  }

  function openModal({ title, body, submitText = '保存', onSubmit, danger, onDelete }) {
    const root = $('#modal-root');
    root.innerHTML = '<div class="modal-mask"><form class="modal" id="modal-form"><h3>' + esc(title) + '</h3>' + body +
      '<div class="err" id="modal-error"></div><div class="actions">' +
      (onDelete ? '<button type="button" class="btn danger" id="modal-delete">删除</button>' : '<span></span>') +
      '<div class="right"><button type="button" class="btn" id="modal-cancel">取消</button>' +
      '<button type="submit" class="btn' + (danger ? ' danger' : ' primary') + '" id="modal-submit">' + esc(submitText) + '</button></div></div></form></div>';
    const close = () => { root.innerHTML = ''; };
    $('#modal-cancel').onclick = close;
    $('.modal-mask').onclick = (e) => { if (e.target.classList.contains('modal-mask')) close(); };
    if (onDelete) $('#modal-delete').onclick = async () => {
      if (!window.confirm(onDelete.confirm)) return;
      try { await onDelete.run(); close(); } catch (err) { $('#modal-error').textContent = err.message; }
    };
    $('#modal-form').onsubmit = async (e) => {
      e.preventDefault();
      const button = $('#modal-submit');
      button.disabled = true;
      try {
        const keepOpen = await onSubmit(new FormData(e.target));
        if (!keepOpen) close();
      } catch (err) {
        $('#modal-error').textContent = err.message;
      } finally {
        button.disabled = false;
      }
    };
    const first = $('#modal-form input, #modal-form textarea');
    if (first) first.focus();
  }

  // ---------- 登录 / 注册 ----------
  function showAuth() {
    $('#app-view').hidden = true;
    $('#auth-view').hidden = false;
  }

  function logout(message) {
    if (state.socket) state.socket.close();
    state.token = null;
    state.user = null;
    state.socket = null;
    localStorage.removeItem('token');
    showAuth();
    if (message) toast(message, 'error');
  }

  function applyAuthMode() {
    document.querySelectorAll('#auth-mode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.mode));
    $('.register-only').hidden = state.mode === 'login';
    $('#auth-submit').textContent = state.mode === 'login' ? '登录' : '注册并登录';
  }

  $('#auth-mode').onclick = (e) => {
    const button = e.target.closest('[data-mode]');
    if (!button) return;
    state.mode = button.dataset.mode;
    applyAuthMode();
  };

  $('#auth-form').onsubmit = async (e) => {
    e.preventDefault();
    $('#auth-error').textContent = '';
    const form = new FormData(e.target);
    const body = { username: String(form.get('username')).trim().toLowerCase(), password: form.get('password') };
    if (state.mode === 'register' && form.get('displayName').trim()) body.displayName = form.get('displayName').trim();
    $('#auth-submit').disabled = true;
    try {
      const data = await api(state.mode === 'login' ? '/auth/login' : '/auth/register', { method: 'POST', body });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('token', data.token);
      await enterApp();
    } catch (err) {
      $('#auth-error').textContent = err.message;
    } finally {
      $('#auth-submit').disabled = false;
    }
  };

  $('#logout').onclick = () => logout();

  // ---------- 实时连接 ----------
  function connectSocket() {
    const socket = io({ auth: { token: state.token } });
    socket.on('board:changed', (event) => {
      if (!state.board || event.boardId !== state.board.id) return;
      if (event.type === 'board.delete') {
        toast('看板已被所有者删除', 'error');
        return showBoards();
      }
      // 短时间内连续变更只刷新一次
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => refreshBoard().catch((err) => toast(err.message, 'error')), 150);
    });
    socket.on('presence', (event) => {
      if (!state.board || event.boardId !== state.board.id) return;
      state.online = new Set(event.online.map((user) => user.id));
      drawBoardHead();
    });
    socket.on('connect_error', (err) => {
      if (err.message === 'UNAUTHORIZED') logout('登录已失效，请重新登录');
    });
    state.socket = socket;
  }

  async function refreshBoard() {
    try {
      state.board = await api('/boards/' + state.board.id);
    } catch (err) {
      if (err.message.includes('成员')) {
        toast('你已被移出该看板', 'error');
        return showBoards();
      }
      throw err;
    }
    drawBoard();
  }

  // ---------- 看板列表 ----------
  async function showBoards() {
    if (state.socket && state.subscribed !== null) {
      state.socket.emit('board:unsubscribe', state.subscribed);
      state.subscribed = null;
    }
    state.board = null;
    state.online = new Set();
    const boards = await api('/boards');
    $('#board-head').hidden = true;
    $('#page').innerHTML = '<div class="page-title"><h2>我的看板</h2><button class="btn primary" data-action="new-board">新建看板</button></div>' +
      (boards.length
        ? '<div class="board-grid">' + boards.map((b) =>
          '<button class="board-card" data-action="open-board" data-id="' + b.id + '">' +
          '<span class="role">' + (b.role === 'owner' ? '我创建的' : '已加入') + '</span><h3>' + esc(b.name) + '</h3>' +
          '<div class="desc">' + esc(b.description) + '</div>' +
          '<div class="meta">' + b.member_count + ' 位成员 · ' + b.card_count + ' 张卡片 · 创建于 ' + new Date(b.created_at).toLocaleDateString('zh-CN') + '</div></button>').join('') + '</div>'
        : '<div class="empty">还没有看板，点击右上角「新建看板」开始协作</div>');
  }

  function openNewBoardModal() {
    openModal({
      title: '新建看板',
      body: '<div class="field"><label>看板名称</label><input name="name" maxlength="50" required></div>' +
        '<div class="field"><label>看板简介</label><input name="description" maxlength="200"></div>',
      submitText: '创建',
      onSubmit: async (form) => {
        const board = await api('/boards', { method: 'POST', body: { name: form.get('name').trim(), description: form.get('description').trim() } });
        await openBoard(board.id);
      },
    });
  }

  // ---------- 看板详情 ----------
  function isOwner() {
    return state.board.members.find((m) => m.id === state.user.id)?.role === 'owner';
  }

  async function openBoard(boardId) {
    try {
      state.board = await api('/boards/' + boardId);
    } catch (err) {
      toast(err.message, 'error');
      return showBoards();
    }
    if (state.subscribed !== boardId) {
      if (state.subscribed !== null) state.socket.emit('board:unsubscribe', state.subscribed);
      state.subscribed = boardId;
      state.socket.emit('board:subscribe', boardId, (ack) => {
        if (!ack.ok) toast(ack.message, 'error');
      });
    }
    state.online = new Set();
    state.composer = null;
    drawBoard();
    loadActivities();
  }

  function drawBoardHead() {
    const b = state.board;
    const head = $('#board-head');
    head.innerHTML = '<button class="back" data-action="back">← 我的看板</button>' +
      '<span class="name">' + esc(b.name) + '</span><span class="desc">' + esc(b.description) + '</span>' +
      '<div class="members">' + b.members.map((m) => avatar(m, state.online.has(m.id))).join('') + '</div>' +
      (isOwner() ? '<div class="invite"><input id="invite-input" placeholder="输入用户名"><button class="bar-btn" data-action="invite">邀请</button></div>' : '') +
      '<button class="bar-btn' + (state.showActivity ? ' active' : '') + '" data-action="toggle-activity">动态</button>' +
      (isOwner() ? '<button class="bar-btn" data-action="delete-board">删除看板</button>' : '');
    head.hidden = false;
  }

  function drawBoard() {
    // 用户正在输入时不重绘，避免打断；失焦后再补一次
    const active = document.activeElement;
    const typing = active && ['INPUT', 'TEXTAREA'].includes(active.tagName) && $('#page').contains(active);
    if (typing) {
      state.pendingRedraw = true;
      return;
    }
    state.pendingRedraw = false;
    drawBoardHead();
    const b = state.board;
    $('#page').innerHTML = '<div class="board-wrap"><div class="columns">' + b.lists.map(listHtml).join('') +
      '<button class="btn add-list" data-action="add-list">＋ 新建列表</button></div>' +
      (state.showActivity ? '<aside class="activity"><h3>看板动态</h3><div id="activity-list">' + activityHtml() + '</div></aside>' : '') +
      '</div>';
  }

  function listHtml(list) {
    const composing = state.composer === list.id;
    return '<section class="list" data-list-id="' + list.id + '">' +
      '<div class="list-head"><span class="name" data-action="rename-list" title="点击重命名">' + esc(list.name) + '</span>' +
      '<span class="count">' + list.cards.length + '</span>' +
      (list.cards.length ? '' : '<button class="icon-btn" data-action="delete-list" title="删除列表（仅限空列表）">×</button>') + '</div>' +
      '<div class="list-body">' + list.cards.map(cardHtml).join('') + '</div>' +
      (composing
        ? '<div class="composer"><textarea id="composer-input" placeholder="卡片标题，Enter 添加，Shift+Enter 换行"></textarea>' +
          '<div class="composer-btns"><button class="btn primary sm" data-action="submit-card">添加</button><button class="btn sm" data-action="cancel-card">取消</button></div></div>'
        : '<button class="add-card" data-action="add-card">＋ 添加卡片</button>') +
      '</section>';
  }

  function cardHtml(card) {
    const assignee = card.assignee_id ? state.board.members.find((m) => m.id === card.assignee_id) : null;
    const due = card.due_date
      ? '<span class="due' + (card.due_date < today() ? ' overdue' : card.due_date === today() ? ' today' : '') + '">截止 ' + esc(card.due_date) + '</span>'
      : '<span></span>';
    return '<article class="card" draggable="true" data-card-id="' + card.id + '" data-action="open-card">' +
      (card.labels.length ? '<div class="labels">' + card.labels.map((l) =>
        '<span class="label" style="background:' + colorFor(l) + '">' + esc(l) + '</span>').join('') + '</div>' : '') +
      '<div class="title">' + esc(card.title) + '</div>' +
      ((card.due_date || assignee) ? '<div class="card-foot">' + due + (assignee ? avatar(assignee, false) : '') + '</div>' : '') +
      '</article>';
  }

  async function loadActivities() {
    if (!state.showActivity || !state.board) return;
    state.activities = await api('/boards/' + state.board.id + '/activities?limit=30');
    const target = $('#activity-list');
    if (target) target.innerHTML = activityHtml();
  }

  function activityHtml() {
    return state.activities.length
      ? state.activities.map((a) => '<div class="activity-item"><b>' + esc(a.user) + '</b> ' + esc(a.detail) +
        '<div class="when">' + esc(timeAgo(a.created_at)) + '</div></div>').join('')
      : '<div class="empty">暂无动态</div>';
  }

  function openCardModal(cardId) {
    const card = state.board.lists.flatMap((l) => l.cards).find((c) => c.id === cardId);
    if (!card) return;
    const list = state.board.lists.find((l) => l.id === card.list_id);
    const options = '<option value="">未指派</option>' + state.board.members.map((m) =>
      '<option value="' + m.id + '"' + (m.id === card.assignee_id ? ' selected' : '') + '>' + esc(m.display_name) + '</option>').join('');
    openModal({
      title: '编辑卡片',
      body: '<div class="field"><input id="c-title" value="' + esc(card.title) + '" maxlength="200" required></div>' +
        '<div class="hint" style="color:var(--muted);margin:-6px 0 14px">位于「' + esc(list.name) + '」 · 更新于 ' + esc(timeAgo(card.updated_at)) + '</div>' +
        '<div class="field"><label>描述</label><textarea id="c-desc" maxlength="2000">' + esc(card.description) + '</textarea></div>' +
        '<div class="row"><div class="field"><label>负责人</label><select id="c-assignee">' + options + '</select></div>' +
        '<div class="field"><label>截止日期</label><input type="date" id="c-due" value="' + esc(card.due_date ?? '') + '"></div></div>' +
        '<div class="field"><label>标签（用逗号分隔，最多 5 个）</label><input id="c-labels" value="' + esc(card.labels.join('，')) + '"></div>',
      submitText: '保存',
      onSubmit: async () => {
        const labels = $('#c-labels').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        const patch = { title: $('#c-title').value.trim(), description: $('#c-desc').value, assignee_id: $('#c-assignee').value ? Number($('#c-assignee').value) : null,
          due_date: $('#c-due').value, labels };
        await api('/cards/' + card.id, { method: 'PUT', body: patch });
        toast('卡片已保存');
      },
      onDelete: {
        confirm: '确定删除卡片「' + card.title + '」？',
        run: async () => {
          await api('/cards/' + card.id, { method: 'DELETE' });
          toast('卡片已删除');
        },
      },
    });
  }

  let submittingCard = false;

  async function submitCard(listId) {
    if (submittingCard) return;
    const input = $('#composer-input');
    const title = input.value.trim();
    if (!title) return;
    submittingCard = true;
    try {
      await api('/lists/' + listId + '/cards', { method: 'POST', body: { title } });
      state.composer = null;
      // 输入框仍有焦点时 drawBoard 会推迟重绘，所以先让它失焦
      input.blur();
      return await refreshBoard();
    } finally {
      submittingCard = false;
    }
  }

  // ---------- 事件处理 ----------
  document.addEventListener('click', async (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const listEl = target.closest('.list');
    const listId = listEl ? Number(listEl.dataset.listId) : null;
    const cardId = target.dataset.cardId ? Number(target.dataset.cardId) : Number(target.closest('.card')?.dataset.cardId);
    try {
      switch (target.dataset.action) {
        case 'new-board': return openNewBoardModal();
        case 'open-board': return openBoard(Number(target.dataset.id));
        case 'back': return showBoards();
        case 'toggle-activity':
          state.showActivity = !state.showActivity;
          drawBoard();
          return loadActivities();
        case 'invite': {
          const input = $('#invite-input');
          await api('/boards/' + state.board.id + '/members', { method: 'POST', body: { username: input.value.trim().toLowerCase() } });
          input.value = '';
          toast('已邀请加入看板');
          return refreshBoard();
        }
        case 'delete-board':
          if (window.confirm('确定删除看板「' + state.board.name + '」？所有列表和卡片都会被删除。')) {
            await api('/boards/' + state.board.id, { method: 'DELETE' });
            toast('看板已删除');
            return showBoards();
          }
          return;
        case 'add-card':
          state.composer = listId;
          drawBoard();
          $('#composer-input')?.focus();
          return;
        case 'cancel-card':
          state.composer = null;
          return drawBoard();
        case 'submit-card': return submitCard(listId);
        case 'open-card': return openCardModal(cardId);
        case 'add-list':
          return openModal({
            title: '新建列表',
            body: '<div class="field"><input name="name" maxlength="30" placeholder="列表名称" required></div>',
            submitText: '创建',
            onSubmit: async (form) => {
              await api('/boards/' + state.board.id + '/lists', { method: 'POST', body: { name: form.get('name').trim() } });
              return refreshBoard();
            },
          });
        case 'delete-list':
          await api('/lists/' + listId, { method: 'DELETE' });
          toast('列表已删除');
          return refreshBoard();
        case 'rename-list': {
          const nameEl = target;
          const input = document.createElement('input');
          input.value = nameEl.textContent;
          input.maxLength = 30;
          nameEl.replaceWith(input);
          input.focus();
          input.select();
          const commit = async () => {
            const name = input.value.trim();
            if (name && name !== nameEl.textContent) {
              await api('/lists/' + listId, { method: 'PUT', body: { name } });
              return refreshBoard();
            }
            drawBoard();
          };
          input.onblur = () => commit().catch((err) => toast(err.message, 'error'));
          input.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); } };
          return;
        }
        default:
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // 新建卡片输入框：Enter 提交，Shift+Enter 换行
  $('#page').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && e.target.id === 'composer-input') {
      e.preventDefault();
      submitCard(Number(e.target.closest('.list').dataset.listId)).catch((err) => toast(err.message, 'error'));
    }
  });

  // 用户结束输入后，补上被推迟的重绘
  $('#page').addEventListener('focusout', () => setTimeout(() => { if (state.pendingRedraw && state.board) { loadActivities(); drawBoard(); } }, 0));

  // ---------- 拖拽移动卡片 ----------
  $('#page').addEventListener('dragstart', (e) => {
    const cardEl = e.target.closest('.card');
    if (!cardEl) return;
    state.drag = { cardId: Number(cardEl.dataset.cardId) };
    cardEl.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(state.drag.cardId));
  });

  $('#page').addEventListener('dragend', () => {
    document.querySelectorAll('.card.dragging').forEach((el) => el.classList.remove('dragging'));
    document.querySelectorAll('.list.drag-over').forEach((el) => el.classList.remove('drag-over'));
    document.querySelectorAll('.card.drop-before').forEach((el) => el.classList.remove('drop-before'));
    state.drag = null;
  });

  $('#page').addEventListener('dragover', (e) => {
    const listEl = e.target.closest('.list');
    if (!listEl || !state.drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    document.querySelectorAll('.list.drag-over').forEach((el) => { if (el !== listEl) el.classList.remove('drag-over'); });
    listEl.classList.add('drag-over');
    document.querySelectorAll('.card.drop-before').forEach((el) => el.classList.remove('drop-before'));
    const cardEl = e.target.closest('.card');
    if (cardEl && Number(cardEl.dataset.cardId) !== state.drag.cardId) cardEl.classList.add('drop-before');
  });

  $('#page').addEventListener('drop', async (e) => {
    const listEl = e.target.closest('.list');
    if (!listEl || !state.drag) return;
    e.preventDefault();
    const { cardId } = state.drag;
    const toListId = Number(listEl.dataset.listId);
    const body = { list_id: toListId };
    // 放在某张卡片上方：插到它前面；放在列表空白处：放到末尾
    const targetCard = e.target.closest('.card');
    if (targetCard && Number(targetCard.dataset.cardId) !== cardId) {
      const ids = [...listEl.querySelectorAll('.card')].map((el) => Number(el.dataset.cardId)).filter((id) => id !== cardId);
      body.position = ids.indexOf(Number(targetCard.dataset.cardId));
    }
    try {
      await api('/cards/' + cardId, { method: 'PUT', body });
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // ---------- 启动 ----------
  async function enterApp() {
    $('#auth-view').hidden = true;
    $('#app-view').hidden = false;
    $('#me-name').textContent = state.user.display_name;
    connectSocket();
    await showBoards();
  }

  $('#brand').onclick = () => showBoards().catch((err) => toast(err.message, 'error'));

  (async function boot() {
    applyAuthMode();
    if (!state.token) return showAuth();
    try {
      state.user = await api('/auth/me');
      await enterApp();
    } catch (err) {
      logout(err.message);
    }
  })();
})();
