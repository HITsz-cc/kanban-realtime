// 启动入口：node src/server.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { openDb } from './db.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.KANBAN_DATA_DIR ?? path.join(ROOT, 'data');
const PORT = Number(process.env.PORT) || 3000;
// 生产环境必须设置 KANBAN_SECRET，否则任何人都能伪造登录令牌
const SECRET = process.env.KANBAN_SECRET ?? 'dev-secret-change-me-in-production-0123456789';

if (!process.env.KANBAN_SECRET) {
  console.warn('[warn] 未设置 KANBAN_SECRET，正在使用开发密钥，请勿用于生产环境');
}
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = openDb(path.join(DATA_DIR, 'kanban.db'));
const { server } = createApp({ db, secret: SECRET });

server.listen(PORT, () => {
  console.log(`看板服务已启动：http://localhost:${PORT}`);
});
