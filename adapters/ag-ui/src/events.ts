export const AG_UI_EVENT_TYPES = [
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'STEP_STARTED',
  'STEP_FINISHED',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_END',
  'TOOL_CALL_START',
  'TOOL_CALL_ARGS',
  'TOOL_CALL_END',
  'STATE_SNAPSHOT',
  'STATE_DELTA',
  'CUSTOM',
] as const;

export type AgUiEventType = (typeof AG_UI_EVENT_TYPES)[number];

export const AG_UI_EVENT = Object.freeze(
  Object.fromEntries(AG_UI_EVENT_TYPES.map((t) => [t, t])) as Record<AgUiEventType, AgUiEventType>,
);

export interface AgUiEvent {
  type: string;
  [key: string]: any;
}

export interface DisplayHint {
  kind: string;
  label?: string;
  status?: string;
  severity?: string;
  message?: string;
  text?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AgUiMapperContext {
  threadId: string;
  runId: string;
}
