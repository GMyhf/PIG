import { z } from 'zod';

/**
 * CloudEvents 1.0 信封 Schema（带 PIG 扩展字段，passthrough 允许透传未知扩展属性）。
 */
export const CloudEventSchema = z
  .object({
    specversion: z.literal('1.0').default('1.0'),
    id: z.string().min(1),
    source: z.string().min(1),
    type: z.string().min(1),
    subject: z.string().optional(),
    time: z.string().min(1),
    datacontenttype: z.string().optional(),
    data: z.unknown().optional(),
    traceparent: z.string().optional(),
    correlationid: z.string().optional(),
    sequence: z.number().int().nonnegative().optional(),
    partitionkey: z.string().optional(),
    namespace: z.string().optional(),
    acl: z.unknown().optional(),
  })
  .passthrough();

export type CloudEvent = z.infer<typeof CloudEventSchema>;

/**
 * 本地发布输入：id / time / specversion / source 均可省略（由 EventBus 自动填充）。
 */
export type CloudEventInput = Omit<
  z.input<typeof CloudEventSchema>,
  'specversion' | 'id' | 'time' | 'source'
> & {
  specversion?: '1.0';
  id?: string;
  time?: string;
  source?: string;
};
