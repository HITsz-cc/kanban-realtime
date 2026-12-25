/**
 * 应用工厂：把数据库、认证、路由、实时层组装在一起。测试中也会直接使用它。
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { attachRealtime } from './realtime.js';
import { createRouter } from './routes.js';
import { createService } from './service.js';
import { errorHandler, notFoundHandler } from './errors.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const DEFAULT_SECRET = 'dev-secret-change-me-in-production-0123456789';

export function createApp({ db, secret = DEFAULT_SECRET }) {
  const service = createService(db);
  let notify = () => {};
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use('/api', createRouter(service, secret, (...args) => notify(...args)));
  app.use(express.static(PUBLIC_DIR));
  // 前端为单页应用，除 /api 与静态资源外的 GET 请求都返回入口页面
  app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = http.createServer(app);
  const io = new Server(server);
  const realtime = attachRealtime(io, service, secret);
  notify = realtime.notify;

  return { app, server, io, service };
}
