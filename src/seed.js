/**
 * 写入演示数据：npm run seed
 * 会清空全部数据，创建 3 个演示账号、2 个看板、若干列表、卡片和动态记录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createService } from './service.js';
import { hashPassword } from './auth.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.KANBAN_DATA_DIR ?? path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = openDb(path.join(DATA_DIR, 'kanban.db'));
const service = createService(db);

for (const table of ['activities', 'cards', 'lists', 'board_members', 'boards', 'users']) {
  db.exec(`DELETE FROM ${table}`);
}

const users = {};
for (const [username, displayName] of [['xiaoyi', '小蚁'], ['xiaohema', '河马'], ['xiaolu', '小鹿'], ['test', '测试账号']]) {
  users[username] = service.registerUser({ username, password: hashPassword('123456'), displayName });
}

function buildBoard(owner, name, description, members, columns) {
  const board = service.createBoard(users[owner].id, { name, description });
  const listIds = new Map();
  // 默认三列之外再补建其他列
  const extra = columns.map((c) => c.name).filter((n) => !board.lists.some((l) => l.name === n));
  for (const listName of extra) listIds.set(listName, service.createList(board.id, users[owner].id, { name: listName }).id);
  for (const list of board.lists) listIds.set(list.name, list.id);
  // 让列的顺序与下面 columns 的定义顺序一致
  columns.forEach((column, index) => service.updateList(listIds.get(column.name), users[owner].id, { position: index }));
  for (const username of members) service.addMember(board.id, users[owner].id, { username });
  for (const column of columns) {
    for (const [title, assignee, due, labels, description] of column.cards) {
      const { card } = service.createCard(listIds.get(column.name), users[assignee ?? owner].id, { title });
      service.updateCard(card.id, users[owner].id, {
        assignee_id: assignee ? users[assignee].id : null,
        due_date: due ?? null,
        labels: labels ?? [],
        description: description ?? '',
      });
    }
  }
  return board.id;
}

buildBoard('xiaoyi', '电商小程序 v2.0 迭代', '首页改版、支付接入与订单中心，按两周一个迭代推进', ['xiaohema', 'xiaolu'], [
  { name: '待办', cards: [
    ['商品详情页增加规格选择', 'xiaolu', '2026-01-12', ['前端'], '支持多规格 SKU 切换，库存不足时置灰。'],
    ['订单列表筛选优化', null, '2026-01-15', ['前端', '中优'], ''],
    ['优惠券满减规则配置', 'xiaohema', '2026-01-18', ['后端', '高优'], '运营后台可配置满减门槛与减免金额。'],
    ['埋点方案评审', null, null, [], ''],
  ] },
  { name: '进行中', cards: [
    ['首页改版', 'xiaolu', '2026-01-10', ['前端', '高优'], '按最新设计稿实现，含轮播图与瀑布流。'],
    ['微信支付接入', 'xiaohema', '2026-01-09', ['后端', '高优'], '统一下单、支付回调与退款。'],
  ] },
  { name: '测试中', cards: [
    ['购物车批量结算', 'xiaoyi', '2026-01-08', ['测试'], ''],
  ] },
  { name: '已完成', cards: [
    ['用户登录改造', 'xiaoyi', null, ['后端'], '手机号验证码登录，已上线。'],
    ['商品搜索接入 ES', 'xiaohema', null, ['后端'], ''],
  ] },
]);

buildBoard('xiaohema', '数据中台建设（一期）', '统一数据接入、指标口径梳理与报表平台', ['xiaoyi'], [
  { name: '待办', cards: [['指标口径文档', 'xiaoyi', '2026-02-01', ['文档'], ''], ['实时数仓选型', null, null, [], '']] },
  { name: '进行中', cards: [['日志采集接入', 'xiaohema', '2026-01-20', ['后端'], '']] },
  { name: '已完成', cards: [] },
]);

console.log('演示数据已生成：');
console.log('  小蚁  xiaoyi / 123456');
console.log('  河马  xiaohema / 123456');
console.log('  小鹿  xiaolu / 123456');
console.log('  测试  test / 123456');
db.close();
