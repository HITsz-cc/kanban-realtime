/**
 * 业务逻辑层。所有函数都接收当前用户 id，并在修改前校验看板成员身份。
 * 排序采用“分数位置”：插入时取前后两个位置的中点，间距耗尽时整体重排。
 */
import { ApiError } from './errors.js';

const DEFAULT_LISTS = ['待办', '进行中', '已完成'];
const STEP = 1024;

export function createService(db) {
  const cache = new Map();
  const stmt = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const run = (sql, ...params) => stmt(sql).run(...params);
  const get = (sql, ...params) => stmt(sql).get(...params);
  const all = (sql, ...params) => stmt(sql).all(...params);
  const now = () => new Date().toISOString();

  // ---------- 用户 ----------
  function registerUser({ username, password, displayName }) {
    if (get('SELECT 1 FROM users WHERE username = ?', username)) {
      throw new ApiError(409, 'USERNAME_EXISTS', '该用户名已被注册');
    }
    const { lastInsertRowid } = run(
      'INSERT INTO users (username, password_hash, display_name, created_at) VALUES (?, ?, ?, ?)',
      username, password, displayName, now(),
    );
    return userBrief(Number(lastInsertRowid));
  }

  function userBrief(id) {
    return get('SELECT id, username, display_name FROM users WHERE id = ?', id);
  }

  function findUserByUsername(username) {
    return get('SELECT * FROM users WHERE username = ?', username);
  }

  // ---------- 成员校验 ----------
  function membership(boardId, userId, roles) {
    const member = get('SELECT * FROM board_members WHERE board_id = ? AND user_id = ?', boardId, userId);
    if (!member) throw new ApiError(403, 'NOT_MEMBER', '你不是该看板的成员');
    if (roles && !roles.includes(member.role)) throw new ApiError(403, 'FORBIDDEN', '只有看板所有者可以执行该操作');
    return member;
  }

  function boardOr404(boardId) {
    const board = get('SELECT * FROM boards WHERE id = ?', boardId);
    if (!board) throw new ApiError(404, 'BOARD_NOT_FOUND', '看板不存在');
    return board;
  }

  function listOr404(listId) {
    const list = get('SELECT * FROM lists WHERE id = ?', listId);
    if (!list) throw new ApiError(404, 'LIST_NOT_FOUND', '列表不存在');
    return list;
  }

  function cardOr404(cardId) {
    const card = get('SELECT * FROM cards WHERE id = ?', cardId);
    if (!card) throw new ApiError(404, 'CARD_NOT_FOUND', '卡片不存在');
    return card;
  }

  /** 返回给前端的卡片视图：带负责人昵称，标签解析为数组。 */
  function cardView(cardId) {
    const card = get(
      `SELECT c.*, u.display_name AS assignee_name
       FROM cards c LEFT JOIN users u ON u.id = c.assignee_id WHERE c.id = ?`, cardId);
    card.labels = JSON.parse(card.labels);
    return card;
  }

  function addActivity(boardId, userId, action, detail) {
    run('INSERT INTO activities (board_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
      boardId, userId, action, detail, now());
  }

  // ---------- 排序 ----------
  function between(prev, next) {
    if (prev === undefined && next === undefined) return STEP;
    if (prev === undefined) return next / 2;
    if (next === undefined) return prev + STEP;
    const mid = (prev + next) / 2;
    return mid === prev || mid === next ? null : mid;
  }

  /** 把查询结果按当前顺序重新编号为 1024 的倍数，返回新的位置数组。 */
  function rebalance(selectSql, updateSql, params) {
    return all(selectSql, ...params).map((row, index) => {
      const position = (index + 1) * STEP;
      run(updateSql, position, row.id);
      return position;
    });
  }

  /** 计算 insertedIndex 处的新位置；间距耗尽时先整体重排。 */
  function resolvePosition(selectSql, updateSql, params, requestedIndex) {
    let positions = all(selectSql, ...params).map((row) => row.position);
    let index = Number.isInteger(requestedIndex) ? Math.min(Math.max(requestedIndex, 0), positions.length) : positions.length;
    let position = between(positions[index - 1], positions[index]);
    if (position === null) {
      positions = rebalance(selectSql, updateSql, params);
      index = Math.min(index, positions.length);
      position = between(positions[index - 1], positions[index]);
    }
    return position;
  }

  const LIST_ORDER = 'SELECT id, position FROM lists WHERE board_id = ? ORDER BY position';
  const LIST_ORDER_EXCL = 'SELECT id, position FROM lists WHERE board_id = ? AND id != ? ORDER BY position';
  const UPDATE_LIST_POS = 'UPDATE lists SET position = ? WHERE id = ?';
  const CARD_ORDER = 'SELECT id, position FROM cards WHERE list_id = ? ORDER BY position';
  const CARD_ORDER_EXCL = 'SELECT id, position FROM cards WHERE list_id = ? AND id != ? ORDER BY position';
  const UPDATE_CARD_POS = 'UPDATE cards SET position = ? WHERE id = ?';

  // ---------- 看板 ----------
  function boardsOf(userId) {
    return all(
      `SELECT b.id, b.name, b.description, b.owner_id, b.created_at, m.role,
              (SELECT COUNT(*) FROM board_members WHERE board_id = b.id) AS member_count,
              (SELECT COUNT(*) FROM cards WHERE board_id = b.id) AS card_count
       FROM boards b JOIN board_members m ON m.board_id = b.id AND m.user_id = ?
       ORDER BY b.id DESC`, userId,
    );
  }

  function createBoard(userId, { name, description }) {
    const createdAt = now();
    const boardId = Number(run('INSERT INTO boards (name, description, owner_id, created_at) VALUES (?, ?, ?, ?)',
      name, description, userId, createdAt).lastInsertRowid);
    run('INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, ?)', boardId, userId, 'owner');
    DEFAULT_LISTS.forEach((listName, index) => {
      run('INSERT INTO lists (board_id, name, position, created_at) VALUES (?, ?, ?, ?)', boardId, listName, (index + 1) * STEP, createdAt);
    });
    addActivity(boardId, userId, 'board.create', `创建了看板「${name}」`);
    return getBoard(boardId, userId);
  }

  function getBoard(boardId, userId) {
    boardOr404(boardId);
    membership(boardId, userId);
    const board = get(
      `SELECT b.*, (SELECT COUNT(*) FROM board_members WHERE board_id = b.id) AS member_count
       FROM boards b WHERE b.id = ?`, boardId);
    const members = all(
      `SELECT u.id, u.username, u.display_name, m.role
       FROM board_members m JOIN users u ON u.id = m.user_id
       WHERE m.board_id = ? ORDER BY m.role DESC, u.id`, boardId);
    const cardsByList = new Map();
    all(
      `SELECT c.*, u.display_name AS assignee_name
       FROM cards c LEFT JOIN users u ON u.id = c.assignee_id
       WHERE c.board_id = ? ORDER BY c.position`, boardId,
    ).forEach((card) => {
      if (!cardsByList.has(card.list_id)) cardsByList.set(card.list_id, []);
      card.labels = JSON.parse(card.labels);
      cardsByList.get(card.list_id).push(card);
    });
    const lists = all('SELECT * FROM lists WHERE board_id = ? ORDER BY position', boardId)
      .map((list) => ({ ...list, cards: cardsByList.get(list.id) || [] }));
    return { ...board, members, lists };
  }

  function updateBoard(boardId, userId, { name, description }) {
    const board = boardOr404(boardId);
    membership(boardId, userId, ['owner']);
    run('UPDATE boards SET name = ?, description = ? WHERE id = ?', name, description, boardId);
    if (name !== board.name) addActivity(boardId, userId, 'board.rename', `将看板重命名为「${name}」`);
    return getBoard(boardId, userId);
  }

  function deleteBoard(boardId, userId) {
    boardOr404(boardId);
    membership(boardId, userId, ['owner']);
    run('DELETE FROM boards WHERE id = ?', boardId);
  }

  // ---------- 成员 ----------
  function addMember(boardId, userId, { username, role = 'member' }) {
    boardOr404(boardId);
    membership(boardId, userId, ['owner']);
    const target = get('SELECT id, display_name FROM users WHERE username = ?', username);
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', '未找到该用户名');
    if (isMember(boardId, target.id)) throw new ApiError(409, 'ALREADY_MEMBER', '该用户已是看板成员');
    run('INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, ?)', boardId, target.id, role);
    addActivity(boardId, userId, 'member.add', `邀请 ${target.display_name} 加入看板`);
    return target.id;
  }

  function isMember(boardId, userId) {
    return Boolean(get('SELECT 1 FROM board_members WHERE board_id = ? AND user_id = ?', boardId, userId));
  }

  function removeMember(boardId, userId, targetUserId) {
    boardOr404(boardId);
    const target = get(
      `SELECT m.role, u.display_name FROM board_members m JOIN users u ON u.id = m.user_id
       WHERE m.board_id = ? AND m.user_id = ?`, boardId, targetUserId);
    if (!target) throw new ApiError(404, 'NOT_MEMBER', '该用户不是看板成员');
    if (target.role === 'owner') throw new ApiError(400, 'OWNER_REQUIRED', '不能移除看板所有者');
    membership(boardId, userId, ['owner']);
    run('DELETE FROM board_members WHERE board_id = ? AND user_id = ?', boardId, targetUserId);
    run('UPDATE cards SET assignee_id = NULL WHERE board_id = ? AND assignee_id = ?', boardId, targetUserId);
    addActivity(boardId, userId, 'member.remove', `将 ${target.display_name} 移出看板`);
  }

  // ---------- 列表 ----------
  function createList(boardId, userId, { name }) {
    boardOr404(boardId);
    membership(boardId, userId);
    const position = resolvePosition(LIST_ORDER, UPDATE_LIST_POS, [boardId]);
    const listId = Number(run('INSERT INTO lists (board_id, name, position, created_at) VALUES (?, ?, ?, ?)',
      boardId, name, position, now()).lastInsertRowid);
    addActivity(boardId, userId, 'list.create', `新建列表「${name}」`);
    return listOr404(listId);
  }

  function updateList(listId, userId, { name, position }) {
    const list = listOr404(listId);
    membership(list.board_id, userId);
    if (Number.isInteger(position) || position === 'end') {
      const index = position === 'end' ? undefined : position;
      const pos = resolvePosition(LIST_ORDER_EXCL, UPDATE_LIST_POS, [list.board_id, listId], index);
      run('UPDATE lists SET position = ? WHERE id = ?', pos, listId);
    }
    if (name !== undefined && name !== list.name) {
      run('UPDATE lists SET name = ? WHERE id = ?', name, listId);
      addActivity(list.board_id, userId, 'list.rename', `将列表「${list.name}」重命名为「${name}」`);
    }
    return listOr404(listId);
  }

  function deleteList(listId, userId) {
    const list = listOr404(listId);
    membership(list.board_id, userId);
    const count = get('SELECT COUNT(*) AS n FROM cards WHERE list_id = ?', listId).n;
    if (count > 0) throw new ApiError(409, 'LIST_NOT_EMPTY', `列表中还有 ${count} 张卡片，请先移走或删除`);
    run('DELETE FROM lists WHERE id = ?', listId);
    addActivity(list.board_id, userId, 'list.delete', `删除了列表「${list.name}」`);
    return list.board_id;
  }

  // ---------- 卡片 ----------
  function createCard(listId, userId, { title }) {
    const list = listOr404(listId);
    membership(list.board_id, userId);
    const position = resolvePosition(CARD_ORDER, UPDATE_CARD_POS, [listId]);
    const timestamp = now();
    const cardId = Number(run(
      `INSERT INTO cards (board_id, list_id, title, position, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, list.board_id, listId, title, position, userId, timestamp, timestamp).lastInsertRowid);
    addActivity(list.board_id, userId, 'card.create', `在「${list.name}」中创建了卡片「${title}」`);
    return { card: cardView(cardId), boardId: list.board_id };
  }

  function updateCard(cardId, userId, patch) {
    const card = cardOr404(cardId);
    const boardId = card.board_id;
    membership(boardId, userId);
    const changes = [];

    if (patch.list_id !== undefined || patch.position !== undefined) {
      const targetListId = patch.list_id ?? card.list_id;
      const targetList = listOr404(targetListId);
      if (targetList.board_id !== boardId) throw new ApiError(400, 'CROSS_BOARD', '不能移动到其他看板的列表');
      const position = resolvePosition(CARD_ORDER_EXCL, UPDATE_CARD_POS, [targetListId, cardId], patch.position);
      run('UPDATE cards SET list_id = ?, position = ? WHERE id = ?', targetListId, position, cardId);
      if (targetListId !== card.list_id) {
        const from = listOr404(card.list_id).name;
        changes.push(`从「${from}」移动到「${targetList.name}」`);
      }
    }

    const fields = [];
    const params = [];
    if (patch.title !== undefined && patch.title !== card.title) {
      fields.push('title = ?');
      params.push(patch.title);
      changes.push(`标题改为「${patch.title}」`);
    }
    if (patch.description !== undefined && patch.description !== card.description) {
      fields.push('description = ?');
      params.push(patch.description);
      changes.push('更新了描述');
    }
    if (patch.assignee_id !== undefined && patch.assignee_id !== card.assignee_id) {
      if (patch.assignee_id !== null) {
        if (!isMember(boardId, patch.assignee_id)) throw new ApiError(422, 'ASSIGNEE_NOT_MEMBER', '只能指派给看板成员');
        changes.push(`指派给 ${userBrief(patch.assignee_id).display_name}`);
      } else {
        changes.push('取消了负责人');
      }
      fields.push('assignee_id = ?');
      params.push(patch.assignee_id);
    }
    if (patch.due_date !== undefined && patch.due_date !== card.due_date) {
      fields.push('due_date = ?');
      params.push(patch.due_date || null);
      changes.push(patch.due_date ? `截止日期设为 ${patch.due_date}` : '清除了截止日期');
    }
    if (patch.labels !== undefined && JSON.stringify(patch.labels) !== card.labels) {
      fields.push('labels = ?');
      params.push(JSON.stringify(patch.labels));
      changes.push('更新了标签');
    }
    if (fields.length) run(`UPDATE cards SET ${fields.join(', ')} WHERE id = ?`, ...params, cardId);

    if (changes.length) {
      run('UPDATE cards SET updated_at = ? WHERE id = ?', now(), cardId);
      addActivity(boardId, userId, 'card.update', `更新卡片「${patch.title ?? card.title}」：${changes.join('；')}`);
    }
    return { card: cardView(cardId), boardId };
  }

  function deleteCard(cardId, userId) {
    const card = cardOr404(cardId);
    membership(card.board_id, userId);
    run('DELETE FROM cards WHERE id = ?', cardId);
    addActivity(card.board_id, userId, 'card.delete', `删除了卡片「${card.title}」`);
    return card.board_id;
  }

  function listActivities(boardId, userId, limit = 50) {
    boardOr404(boardId);
    membership(boardId, userId);
    return all(
      `SELECT a.id, a.action, a.detail, a.created_at, u.display_name AS user
       FROM activities a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.board_id = ? ORDER BY a.id DESC LIMIT ?`, boardId, limit);
  }

  return {
    registerUser, userBrief, findUserByUsername, membership, isMember, boardsOf, createBoard, getBoard, updateBoard, deleteBoard,
    addMember, removeMember, createList, updateList, deleteList, createCard, updateCard, deleteCard, listActivities,
  };
}
