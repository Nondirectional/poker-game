/**
 * 面向用户的业务错误：消息会原样发给客户端（toast 提示）。
 * 与程序缺陷（TypeError 等）区分开——后者只记日志、回"服务器内部错误"。
 */
export class UserFacingError extends Error {
  override readonly name = 'UserFacingError';
  constructor(message: string) {
    super(message);
  }
}

/** 是否为业务校验失败（应该把 message 原样展示给用户） */
export function isUserFacing(e: unknown): e is UserFacingError {
  return e instanceof UserFacingError;
}
