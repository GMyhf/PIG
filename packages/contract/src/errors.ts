import { z } from 'zod';

export const PIG_ERROR_CODES = [
  'PIG_INVALID_ARGUMENT',
  'PIG_UNAUTHENTICATED',
  'PIG_FORBIDDEN',
  'PIG_NOT_FOUND',
  'PIG_CAPABILITY_UNAVAILABLE',
  'PIG_PLATFORM_UNSUPPORTED',
  'PIG_RESOURCE_EXHAUSTED',
  'PIG_ENERGY_CONSTRAINT',
  'PIG_RATE_LIMITED',
  'PIG_TIMEOUT',
  'PIG_CANCELLED',
  'PIG_PRECONDITION_FAILED',
  'PIG_LEASE_LOST',
  'PIG_CONFLICT',
  'PIG_UPSTREAM_ERROR',
  'PIG_SCHEMA_MISMATCH',
  'PIG_VERSION_INCOMPATIBLE',
  'PIG_RESYNC_REQUIRED',
  'PIG_INTERNAL',
] as const;

export const PigErrorCodeSchema = z.enum(PIG_ERROR_CODES);
export type PigErrorCode = (typeof PIG_ERROR_CODES)[number];

export const FieldViolationSchema = z.object({
  path: z.string(),
  reason: z.string(),
}).passthrough();

export type FieldViolation = z.infer<typeof FieldViolationSchema>;

export const PigErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  retryAfterMs: z.number().optional(),
  detailsRef: z.string().optional(),
  fieldViolations: z.array(FieldViolationSchema).optional(),
}).passthrough();

export type PigError = z.infer<typeof PigErrorSchema> & {
  details?: Record<string, unknown>;
};

export interface PigExceptionOptions {
  retryable?: boolean;
  retryAfterMs?: number;
  detailsRef?: string;
  fieldViolations?: FieldViolation[];
  cause?: unknown;
  details?: Record<string, unknown>;
}

const RETRYABLE_CODES = new Set<string>([
  'PIG_CAPABILITY_UNAVAILABLE',
  'PIG_RATE_LIMITED',
  'PIG_TIMEOUT',
  'PIG_UPSTREAM_ERROR',
  'PIG_RESOURCE_EXHAUSTED',
  'PIG_RESYNC_REQUIRED',
]);

export class PigException extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly detailsRef?: string;
  readonly fieldViolations?: FieldViolation[];
  readonly details?: Record<string, unknown>;
  override readonly cause?: unknown;

  constructor(code: string, message: string, opts?: PigExceptionOptions) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'PigException';
    this.code = code;
    this.retryable = opts?.retryable ?? RETRYABLE_CODES.has(code);
    this.retryAfterMs = opts?.retryAfterMs;
    this.detailsRef = opts?.detailsRef;
    this.fieldViolations = opts?.fieldViolations;
    this.details = opts?.details;
    this.cause = opts?.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toPigError(): PigError {
    const err: PigError = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.retryAfterMs !== undefined) err.retryAfterMs = this.retryAfterMs;
    if (this.detailsRef !== undefined) err.detailsRef = this.detailsRef;
    if (this.fieldViolations !== undefined) err.fieldViolations = this.fieldViolations;
    if (this.details !== undefined) err.details = this.details;
    return err;
  }
}

export function toPigException(err: unknown): PigException {
  if (err instanceof PigException) return err;
  if (err instanceof z.ZodError) {
    const fieldViolations: FieldViolation[] = err.issues.map((issue) => ({
      path: issue.path.map((seg) => String(seg)).join('.') || '$',
      reason: issue.message,
    }));
    return new PigException('PIG_INVALID_ARGUMENT', 'Invalid argument: schema validation failed', {
      retryable: false,
      fieldViolations,
      cause: err,
    });
  }
  if (typeof err === 'object' && err !== null) {
    const obj = err as { code?: unknown; message?: unknown; retryable?: unknown };
    const maybeCode = obj.code;
    if (typeof maybeCode === 'string' && PIG_ERROR_CODES.includes(maybeCode as PigErrorCode)) {
      return new PigException(
        maybeCode,
        typeof obj.message === 'string' && obj.message ? obj.message : maybeCode,
        { retryable: typeof obj.retryable === 'boolean' ? obj.retryable : undefined, cause: err },
      );
    }
    if (err instanceof Error) {
      const message = err.message || 'Internal error';
      return new PigException('PIG_INTERNAL', message, { retryable: false, cause: err });
    }
  }
  return new PigException('PIG_INTERNAL', 'Internal error', { retryable: false, cause: err });
}
