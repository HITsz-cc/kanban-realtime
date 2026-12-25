/**
 * 实时层：Socket.IO 握手阶段校验 JWT；客户端订阅看板后加入房间。
 * 业务变更一律通过 REST 提交，这里只负责把变更事件广播给房间内的所有人。
 */
import { verifyToken } from './auth.js';

const room = (boardId) => `board:${boardId}`;

export function attachRealtime(io, service, secret) {
  const presence = new Map(); // boardId -> Map<userId, 在线连接数>

  function broadcastPresence(boardId) {
    const online = [...(presence.get(boardId)?.keys() ?? [])].map((id) => service.userBrief(id));
    io.to(room(boardId)).emit('presence', { boardId, online });
  }

  function leaveBoard(socket, boardId) {
    const counter = presence.get(boardId);
    if (!counter) return;
    const left = (counter.get(socket.data.userId) ?? 0) - 1;
    if (left <= 0) counter.delete(socket.data.userId);
    else counter.set(socket.data.userId, left);
    if (!counter.size) presence.delete(boardId);
    else broadcastPresence(boardId);
  }

  io.use((socket, next) => {
    const payload = verifyToken(socket.handshake.auth?.token, secret);
    if (!payload) return next(new Error('UNAUTHORIZED'));
    socket.data.userId = payload.sub;
    next();
  });

  io.on('connection', (socket) => {
    socket.on('board:subscribe', (boardId, ack) => {
      try {
        service.membership(boardId, socket.data.userId);
        const isNew = !socket.rooms.has(room(boardId));
        socket.join(room(boardId));
        if (isNew) {
          if (!presence.has(boardId)) presence.set(boardId, new Map());
          const counter = presence.get(boardId);
          counter.set(socket.data.userId, (counter.get(socket.data.userId) ?? 0) + 1);
          broadcastPresence(boardId);
        }
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, message: err.message });
      }
    });

    socket.on('board:unsubscribe', (boardId) => {
      if (!socket.rooms.has(room(boardId))) return;
      socket.leave(room(boardId));
      leaveBoard(socket, boardId);
    });

    socket.on('disconnecting', () => {
      for (const joined of socket.rooms) {
        if (!joined.startsWith('board:')) continue;
        leaveBoard(socket, Number(joined.slice(6)));
      }
    });
  });

  return {
    notify(boardId, type, id) {
      if (!boardId) return;
      io.to(room(boardId)).emit('board:changed', { boardId, type, id });
    },
  };
}
