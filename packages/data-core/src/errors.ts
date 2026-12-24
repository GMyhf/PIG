import { PigException } from '@pig/contract';

export function pigError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  opts?: { retryable?: boolean; cause?: unknown },
): PigException {
  const err = new PigException(code, message, {
    ...(opts?.retryable !== undefined ? { retryable: opts.retryable } : {}),
    ...(opts?.cause !== undefined ? { cause: opts.cause } : {}),
    ...(details !== undefined ? { details } : {}),
  }) as PigException & { details?: Record<string, unknown> };
  if (details) err.details = { ...(err.details ?? {}), ...details };
  return err;
}
