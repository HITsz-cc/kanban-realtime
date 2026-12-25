/** 业务异常与 Express 错误处理。*/
export class ApiError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code   业务错误码，前端据此区分处理
   * @param {string} message 给用户看的提示
   */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function notFoundHandler(req, res) {
  res.status(404).json({ code: 'NOT_FOUND', message: '接口不存在' });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ code: err.code, message: err.message });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ code: 'BAD_JSON', message: '请求体不是合法的 JSON' });
  }
  console.error('[error]', err);
  res.status(500).json({ code: 'INTERNAL_ERROR', message: '服务器内部错误' });
}

/** 把路径参数转成正整数，转换失败返回 404。 */
export function parseId(raw) {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== raw) throw new ApiError(404, 'NOT_FOUND', '资源不存在');
  return id;
}
