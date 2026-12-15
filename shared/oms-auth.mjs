// OMS 登录失效的前后端统一识别规则。
// 后端把该错误转成明确 code；旧版本/其他路由只给中文 message 时，前端也能兜底识别。

export const OMS_AUTH_ERROR_CODE = 'OMS_SESSION_EXPIRED';

const AUTH_MESSAGE_RE =
  /OMS\s*登录(?:已)?(?:失效|过期|失败)|登录已过期|请重新登录|重新登录 OMS|用户名或密码(?:错误|不正确)|密码错误|账号或密码/;

/** @param {unknown} err */
export function isOmsAuthError(err) {
  if (!err) return false;
  const e = /** @type {{ code?: unknown; message?: unknown }} */ (err);
  if (e.code === OMS_AUTH_ERROR_CODE || e.code === 'OMS_LOGIN_FAILED') return true;
  return AUTH_MESSAGE_RE.test(String(e.message || ''));
}
