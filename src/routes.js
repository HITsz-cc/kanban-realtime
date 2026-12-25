/**
 * REST 接口。每次写操作成功后调用 notify()，由实时层向看板房间广播变更。
 */
import express from 'express';
import { hashPassword, requireAuth, signToken, verifyPassword } from './auth.js';
import { ApiError, parseId } from './errors.js';

const MAX_LABELS = 5;

function badRequest(message) {
  return new ApiError(422, 'VALIDATION_ERROR', message);
}

/** 截断首尾空白并校验长度；allowEmpty 为 true 时允许空字符串。 */
function cleanText(value, name, { min = 1, max = 200, allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw badRequest(`${name}格式不正确`);
  const text = value.trim();
  if (!text && allowEmpty) return '';
  if (text.length < min || text.length > max) throw badRequest(`${name}长度需在 ${min}-${max} 个字符之间`);
  return text;
}

function cleanLabels(value) {
  if (!Array.isArray(value) || value.length > MAX_LABELS) throw badRequest(`标签最多 ${MAX_LABELS} 个`);
  return [...new Set(value.map((label) => cleanText(label, '标签', { max: 10 })))];
}

function cleanDueDate(value) {
  if (value === '' || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw badRequest('截止日期格式应为 YYYY-MM-DD');
  }
  return value;
}

export function createRouter(service, secret, notify) {
  const router = express.Router();
  const auth = requireAuth(secret);

  router.post('/auth/register', (req, res) => {
    const body = req.body || {};
    const username = cleanText(body.username, '用户名', { min: 3, max: 32 }).toLowerCase();
    if (!/^[a-z0-9_]+$/.test(username)) throw badRequest('用户名只能包含字母、数字和下划线');
    if (typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 72) throw badRequest('密码长度需在 6-72 位之间');
    const displayName = body.displayName ? cleanText(body.displayName, '昵称', { max: 30 }) : username;
    const user = service.registerUser({ username, password: hashPassword(body.password), displayName });
    res.status(201).json({ token: signToken(user.id, secret), user });
  });

  router.post('/auth/login', (req, res) => {
    const body = req.body || {};
    const row = service.findUserByUsername(body.username);
    if (!row || !verifyPassword(body.password, row.password_hash)) throw new ApiError(401, 'BAD_CREDENTIALS', '用户名或密码错误');
    res.json({ token: signToken(row.id, secret), user: service.userBrief(row.id) });
  });

  router.get('/auth/me', auth, (req, res) => res.json(service.userBrief(req.user.id)));

  router.get('/boards', auth, (req, res) => res.json(service.boardsOf(req.user.id)));

  router.post('/boards', auth, (req, res, next) => {
    const board = service.createBoard(req.user.id, {
      name: cleanText(req.body?.name, '看板名称', { max: 50 }),
      description: cleanText(req.body?.description ?? '', '看板简介', { max: 200, allowEmpty: true }),
    });
    req.result = board;
    next();
  }, respondAndNotify('board'));

  router.get('/boards/:id', auth, (req, res) => res.json(service.getBoard(parseId(req.params.id), req.user.id)));
  router.get('/boards/:id/activities', auth, (req, res) => {
    const limit = Math.min(Number.parseInt(req.query.limit, 10) || 50, 200);
    res.json(service.listActivities(parseId(req.params.id), req.user.id, limit));
  });

  router.put('/boards/:id', auth, (req, res, next) => {
    req.result = service.updateBoard(parseId(req.params.id), req.user.id, {
      name: cleanText(req.body?.name, '看板名称', { max: 50 }),
      description: cleanText(req.body?.description ?? '', '看板简介', { max: 200, allowEmpty: true }),
    });
    next();
  }, respondAndNotify('board'));

  router.delete('/boards/:id', auth, (req, res) => {
    const boardId = parseId(req.params.id);
    service.deleteBoard(boardId, req.user.id);
    notify(boardId, 'board.delete', boardId);
    res.json({ message: '看板已删除' });
  });

  router.post('/boards/:id/members', auth, (req, res, next) => {
    const boardId = parseId(req.params.id);
    service.addMember(boardId, req.user.id, { username: cleanText(req.body?.username, '用户名', { max: 32 }).toLowerCase() });
    req.result = service.getBoard(boardId, req.user.id);
    next();
  }, respondAndNotify('member'));

  router.delete('/boards/:id/members/:userId', auth, (req, res, next) => {
    const boardId = parseId(req.params.id);
    const targetId = parseId(req.params.userId);
    service.removeMember(boardId, req.user.id, targetId);
    req.result = service.getBoard(boardId, req.user.id);
    next();
  }, respondAndNotify('member'));

  router.post('/boards/:id/lists', auth, (req, res, next) => {
    const boardId = parseId(req.params.id);
    const list = service.createList(boardId, req.user.id, { name: cleanText(req.body?.name, '列表名称', { max: 30 }) });
    req.result = list;
    next();
  }, respondAndNotify('list'));

  router.put('/lists/:id', auth, (req, res, next) => {
    const listId = parseId(req.params.id);
    const body = req.body || {};
    const position = body.position === 'end' ? 'end' : body.position;
    if (position !== undefined && position !== 'end' && !Number.isInteger(position)) throw badRequest('position 需为整数');
    req.result = service.updateList(listId, req.user.id, {
      name: body.name === undefined ? undefined : cleanText(body.name, '列表名称', { max: 30 }),
      position,
    });
    next();
  }, respondAndNotify('list'));

  router.delete('/lists/:id', auth, (req, res, next) => {
    req.deletedId = parseId(req.params.id);
    req.boardId = service.deleteList(req.deletedId, req.user.id);
    req.result = { message: '列表已删除' };
    next();
  }, respondAndNotify('list'));

  router.post('/lists/:id/cards', auth, (req, res, next) => {
    const listId = parseId(req.params.id);
    const { card, boardId } = service.createCard(listId, req.user.id, { title: cleanText(req.body?.title, '卡片标题', { max: 200 }) });
    req.result = card;
    req.boardId = boardId;
    next();
  }, respondAndNotify('card'));

  router.put('/cards/:id', auth, (req, res, next) => {
    const cardId = parseId(req.params.id);
    const body = req.body || {};
    const patch = {};
    if (body.title !== undefined) patch.title = cleanText(body.title, '卡片标题', { max: 200 });
    if (body.description !== undefined) patch.description = cleanText(body.description, '卡片描述', { max: 2000, allowEmpty: true });
    if (body.labels !== undefined) patch.labels = cleanLabels(body.labels);
    if (body.due_date !== undefined) patch.due_date = cleanDueDate(body.due_date);
    if (body.assignee_id !== undefined) {
      if (body.assignee_id !== null) parseId(String(body.assignee_id));
      patch.assignee_id = body.assignee_id;
    }
    if (body.list_id !== undefined) patch.list_id = parseId(String(body.list_id));
    if (body.position !== undefined) {
      if (!Number.isInteger(body.position) || body.position < 0) throw badRequest('position 需为非负整数');
      patch.position = body.position;
    }
    const { card, boardId } = service.updateCard(cardId, req.user.id, patch);
    req.result = card;
    req.boardId = boardId;
    next();
  }, respondAndNotify('card'));

  router.delete('/cards/:id', auth, (req, res, next) => {
    req.deletedId = parseId(req.params.id);
    req.boardId = service.deleteCard(req.deletedId, req.user.id);
    req.result = { message: '卡片已删除' };
    next();
  }, respondAndNotify('card'));

  /**
   * 统一收尾：写操作在 service 成功后，把结果返回给调用方，并通知实时层。
   * 广播的看板 id 优先取资源自身的 board_id，删除操作通过 req.boardId 传入。
   */
  function respondAndNotify(type) {
    return (req, res) => {
      const boardId = req.result.board_id ?? req.result.id ?? req.boardId;
      notify(boardId, type, req.deletedId ?? req.result.id);
      res.status(req.method === 'POST' ? 201 : 200).json(req.result);
    };
  }

  return router;
}
