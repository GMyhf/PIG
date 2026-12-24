import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';

/** 带中文提示的业务异常类型（ArkTS 严格要求 throw Error 实例） */
export class PigError extends Error {
  code: string;
  statusCode: number;

  constructor(code: string, message: string, statusCode: number = 0) {
    super(message);
    this.name = 'PigError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function asObj(v: Object | null | undefined): Record<string, Object> {
  if (v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, Object>;
  }
  const empty: Record<string, Object> = {};
  return empty;
}

export function asArr(v: Object | null | undefined): Object[] {
  if (Array.isArray(v)) {
    return v as Object[];
  }
  const empty: Object[] = [];
  return empty;
}

export function objList(v: Object | null | undefined): Array<Record<string, Object>> {
  const raw: Object[] = asArr(v);
  const out: Array<Record<string, Object>> = [];
  for (let i = 0; i < raw.length; i++) {
    out.push(asObj(raw[i]));
  }
  return out;
}

export function str(v: Object | null | undefined, defValue: string = ''): string {
  if (v === null || v === undefined) {
    return defValue;
  }
  if (typeof v === 'string') {
    return v as string;
  }
  if (typeof v === 'number' || typeof v === 'boolean') {
    return String(v);
  }
  return defValue;
}

export function num(v: Object | null | undefined, defValue: number = 0): number {
  if (typeof v === 'number') {
    const n = v as number;
    return Number.isFinite(n) ? n : defValue;
  }
  if (typeof v === 'string') {
    const n = Number(v as string);
    return Number.isFinite(n) ? n : defValue;
  }
  return defValue;
}

export function bool(v: Object | null | undefined, defValue: boolean = false): boolean {
  if (typeof v === 'boolean') {
    return v as boolean;
  }
  if (typeof v === 'number') {
    return (v as number) !== 0;
  }
  if (typeof v === 'string') {
    return (v as string).toLowerCase() === 'true';
  }
  return defValue;
}

export function strList(v: Object | null | undefined): string[] {
  const raw: Object[] = asArr(v);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = str(raw[i]).trim();
    if (s.length > 0) {
      out.push(s);
    }
  }
  return out;
}

export function parseJsonObj(text: string): Record<string, Object> {
  try {
    const parsed: Object = JSON.parse(text) as Object;
    if (Array.isArray(parsed)) {
      throw new PigError('INVALID_JSON_SHAPE', '服务器返回了数组而非对象');
    }
    return asObj(parsed);
  } catch (e) {
    if (e instanceof PigError) {
      throw e;
    }
    throw new PigError('INVALID_JSON', '服务器响应不是有效的 JSON 对象');
  }
}

export interface KeyValueItem {
  key: string;
  value: string;
}

/** 将任意 JSON 对象压缩为可读的键值摘要列表，避免在移动端渲染大段不可读原始 JSON */
export function summarizeFields(v: Object | null | undefined, maxItems: number = 16, maxValueLen: number = 180): KeyValueItem[] {
  const obj: Record<string, Object> = asObj(v);
  const out: KeyValueItem[] = [];
  const keys: string[] = Object.keys(obj);
  const limit = Math.min(keys.length, maxItems);
  for (let i = 0; i < limit; i++) {
    const k: string = keys[i];
    const raw: Object | undefined = obj[k];
    let valText: string = '';
    if (raw === null || raw === undefined) {
      valText = '—';
    } else if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
      valText = str(raw);
    } else if (Array.isArray(raw)) {
      const arr: Object[] = asArr(raw);
      if (arr.length === 0) {
        valText = '[]';
      } else if (arr.length <= 4) {
        const parts: string[] = [];
        for (let j = 0; j < arr.length; j++) {
          parts.push(str(arr[j], JSON.stringify(arr[j])));
        }
        valText = '[' + parts.join(', ') + ']';
      } else {
        valText = `共 ${arr.length} 项`;
      }
    } else {
      valText = JSON.stringify(raw) ?? '{}';
    }
    if (valText.length > maxValueLen) {
      valText = valText.slice(0, maxValueLen) + '…';
    }
    const kv: KeyValueItem = { key: k, value: valText };
    out.push(kv);
  }
  if (keys.length > maxItems) {
    const kvMore: KeyValueItem = { key: '…', value: `另有 ${keys.length - maxItems} 个字段` };
    out.push(kvMore);
  }
  if (out.length === 0) {
    const kvEmpty: KeyValueItem = { key: '状态', value: '暂无详细字段' };
    out.push(kvEmpty);
  }
  return out;
}

export interface ChatMessageItem {
  id: string;
  role: string;
  text: string;
  imageUris: string[];
  timeText: string;
  isError: boolean;
  audioBase64: string;
}

export function makeChatMsg(role: string, text: string, imageUris: string[], isError: boolean = false, audioBase64: string = ''): ChatMessageItem {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const item: ChatMessageItem = {
    id: `m_${Date.now()}_${Math.floor(Math.random() * 100000)}`,
    role: role,
    text: text,
    imageUris: imageUris,
    timeText: `${hh}:${mm}`,
    isError: isError,
    audioBase64: audioBase64
  };
  return item;
}

export interface PersonaItem {
  personaId: string;
  name: string;
  description: string;
}

export function parsePersonas(obj: Record<string, Object>): PersonaItem[] {
  const list: Array<Record<string, Object>> = objList(obj['personas']);
  const out: PersonaItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const item: PersonaItem = {
      personaId: str(list[i]['personaId'], 'companion'),
      name: str(list[i]['name'], '伙伴'),
      description: str(list[i]['description'])
    };
    if (item.personaId.length > 0) {
      out.push(item);
    }
  }
  if (out.length === 0) {
    const fallback: PersonaItem[] = [
      { personaId: 'companion', name: '温柔伙伴·小P', description: '温暖耐心、善于倾听与共情' },
      { personaId: 'rigorous', name: '严谨研究助手', description: '证据优先、逻辑严密' },
      { personaId: 'concise', name: '极简效率助手', description: '直给结论、少废话' }
    ];
    return fallback;
  }
  return out;
}

export interface SelectedImageItem {
  uri: string;
  dataUri: string;
}

export interface ChatReplyResult {
  ok: boolean;
  answer: string;
  threadId: string;
  message: string;
}

export interface ScenarioItem {
  scenarioId: number;
  title: string;
  category: string;
  description: string;
  bridgeStatus: string;
  readyPercent: number;
}

export function parseScenarios(obj: Record<string, Object>): ScenarioItem[] {
  const list: Array<Record<string, Object>> = objList(obj['scenarios']);
  const out: ScenarioItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const rawRatio = num(list[i]['readyRatio'], 0);
    const pct = Math.max(0, Math.min(100, Math.round(rawRatio <= 1 ? rawRatio * 100 : rawRatio)));
    const item: ScenarioItem = {
      scenarioId: num(list[i]['scenarioId'], 0),
      title: str(list[i]['title'], `场景 ${str(list[i]['scenarioId'])}`),
      category: str(list[i]['category'], '通用'),
      description: str(list[i]['description']),
      bridgeStatus: str(list[i]['bridgeStatus'], 'unknown'),
      readyPercent: pct
    };
    out.push(item);
  }
  return out;
}

export interface BridgePlanItem {
  scenarioId: number;
  title: string;
  canAutoBridge: boolean;
  bridgeReadiness: string;
  rationale: string;
  plannedStepCount: number;
  plannedStepTitles: string[];
  bindingSummary: string[];
}

export function parseBridgePlan(obj: Record<string, Object>): BridgePlanItem {
  const steps: Array<Record<string, Object>> = objList(obj['plannedSteps']);
  const titles: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const t = str(steps[i]['title'], str(steps[i]['stepId'], `步骤 ${i + 1}`));
    const cap = str(steps[i]['capabilityId']);
    titles.push(cap.length > 0 ? `${i + 1}. ${t}（${cap}）` : `${i + 1}. ${t}`);
  }
  const bindings: Array<Record<string, Object>> = objList(obj['capabilityBindings']);
  const bindLines: string[] = [];
  for (let i = 0; i < bindings.length && i < 10; i++) {
    const b = bindings[i];
    const capId = str(b['capabilityId'], str(b['capability'], ''));
    const role = str(b['role']);
    const providerId = str(b['providerId'], str(b['providerType'], str(b['pluginId'])));
    const available = bool(b['available'], true);
    const mock = bool(b['isMockOrFixture'], false);
    let line = role.length > 0 ? `${role}: ${capId}` : (capId.length > 0 ? capId : `绑定 ${i + 1}`);
    if (providerId.length > 0) {
      line += ` → ${providerId}`;
    }
    line += available ? ' [可用]' : ' [需安装]';
    if (mock) {
      line += ' [夹具]';
    }
    bindLines.push(line);
  }
  if (bindLines.length === 0) {
    const rawBindings: Object[] = asArr(obj['capabilityBindings']);
    for (let i = 0; i < rawBindings.length && i < 10; i++) {
      bindLines.push(str(rawBindings[i], JSON.stringify(rawBindings[i]) ?? ''));
    }
  }
  const item: BridgePlanItem = {
    scenarioId: num(obj['scenarioId'], 0),
    title: str(obj['title'], '桥接计划'),
    canAutoBridge: bool(obj['canAutoBridge'], false),
    bridgeReadiness: str(obj['bridgeReadiness'], '—'),
    rationale: str(obj['rationale']),
    plannedStepCount: steps.length,
    plannedStepTitles: titles,
    bindingSummary: bindLines
  };
  return item;
}

export interface BridgeStepItem {
  stepId: string;
  title: string;
  capabilityId: string;
  status: string;
  durationMs: number;
  outputSummary: string;
  mockOrFixture: boolean;
}

export interface BridgeResultItem {
  ok: boolean;
  runId: string;
  scenarioId: number;
  bridgeMode: string;
  status: string;
  summary: string;
  steps: BridgeStepItem[];
  missingExternalParams: string[];
}

export function parseBridgeResult(obj: Record<string, Object>): BridgeResultItem {
  const rawSteps: Array<Record<string, Object>> = objList(obj['steps']);
  const steps: BridgeStepItem[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    const outRaw: Object | undefined = s['outputSummary'];
    const step: BridgeStepItem = {
      stepId: str(s['stepId'], `s${i + 1}`),
      title: str(s['title'], `步骤 ${i + 1}`),
      capabilityId: str(s['capabilityId']),
      status: str(s['status'], '—'),
      durationMs: num(s['durationMs'], 0),
      outputSummary: typeof outRaw === 'string' ? str(outRaw) : (outRaw ? (JSON.stringify(outRaw) ?? '') : ''),
      mockOrFixture: bool(s['mockOrFixture'], false)
    };
    if (step.outputSummary.length > 260) {
      step.outputSummary = step.outputSummary.slice(0, 260) + '…';
    }
    steps.push(step);
  }
  const item: BridgeResultItem = {
    ok: bool(obj['ok'], false),
    runId: str(obj['runId']),
    scenarioId: num(obj['scenarioId'], 0),
    bridgeMode: str(obj['bridgeMode'], 'unknown'),
    status: str(obj['status'], '—'),
    summary: str(obj['summary'], str(obj['message'])),
    steps: steps,
    missingExternalParams: strList(obj['missingExternalParams'])
  };
  return item;
}

export interface ApprovalItem {
  taskId: string;
  goal: string;
  status: string;
  capabilityId: string;
  interruptId: string;
  createdAt: string;
  paramsSummary: KeyValueItem[];
  resolving: boolean;
}

export function parseApprovals(obj: Record<string, Object>): ApprovalItem[] {
  let list: Array<Record<string, Object>> = objList(obj['items']);
  if (list.length === 0) {
    list = objList(obj['approvals']);
  }
  const out: ApprovalItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    const item: ApprovalItem = {
      taskId: str(o['taskId']),
      goal: str(o['goal'], '未命名审批任务'),
      status: str(o['status'], 'paused_input_required'),
      capabilityId: str(o['capabilityId']),
      interruptId: str(o['interruptId']),
      createdAt: str(o['createdAt']).slice(0, 19).replace('T', ' '),
      paramsSummary: summarizeFields(o['params'], 6, 90),
      resolving: false
    };
    if (item.taskId.length > 0) {
      out.push(item);
    }
  }
  return out;
}

export interface InboxItem {
  notificationId: string;
  title: string;
  body: string;
  category: string;
  createdAt: string;
  read: boolean;
  status: string;
}

export function parseInbox(obj: Record<string, Object>): InboxItem[] {
  const list: Array<Record<string, Object>> = objList(obj['inbox']);
  const out: InboxItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    const item: InboxItem = {
      notificationId: str(o['notificationId'], str(o['id'])),
      title: str(o['title'], '通知'),
      body: str(o['body'], str(o['text'], '')),
      category: str(o['category'], 'general'),
      createdAt: str(o['createdAt']).slice(0, 19).replace('T', ' '),
      read: bool(o['read'], false),
      status: str(o['status'])
    };
    if (item.notificationId.length > 0) {
      out.push(item);
    }
  }
  return out;
}

export interface PluginCapabilityItem {
  capabilityId: string;
  riskClass: string;
  description: string;
}

export interface PluginItem {
  pluginId: string;
  name: string;
  version: string;
  description: string;
  installed: boolean;
  enabled: boolean;
  activeVersion: string;
  capabilities: PluginCapabilityItem[];
  busy: boolean;
}

export function parsePlugins(obj: Record<string, Object>): PluginItem[] {
  const list: Array<Record<string, Object>> = objList(obj['plugins']);
  const out: PluginItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    const capsRaw: Array<Record<string, Object>> = objList(o['capabilities']);
    const caps: PluginCapabilityItem[] = [];
    for (let j = 0; j < capsRaw.length; j++) {
      const c: PluginCapabilityItem = {
        capabilityId: str(capsRaw[j]['capabilityId']),
        riskClass: str(capsRaw[j]['riskClass'], 'read_only'),
        description: str(capsRaw[j]['description'])
      };
      caps.push(c);
    }
    const item: PluginItem = {
      pluginId: str(o['pluginId']),
      name: str(o['name'], str(o['pluginId'])),
      version: str(o['version'], '1.0.0'),
      description: str(o['description']),
      installed: bool(o['installed'], true),
      enabled: bool(o['enabled'], false),
      activeVersion: str(o['activeVersion']),
      capabilities: caps,
      busy: false
    };
    if (item.pluginId.length > 0) {
      out.push(item);
    }
  }
  return out;
}

export interface CoreItem {
  name: string;
  coreKey: string;
  entry: string;
  packageName: string;
  instantiated: boolean;
  status: string;
  note: string;
  deliveryClass: string;
  expanded: boolean;
  loadingDetail: boolean;
  details: KeyValueItem[];
}

export function parseCores(obj: Record<string, Object>): CoreItem[] {
  const list: Array<Record<string, Object>> = objList(obj['cores']);
  const out: CoreItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    const entry = str(o['entry']);
    const name = str(o['name'], entry);
    const key = entry.length > 0 ? entry.split('.')[0] : name.toLowerCase().replace(' core', '').replace('（', ' ').split(' ')[0];
    const item: CoreItem = {
      name: name,
      coreKey: key,
      entry: entry,
      packageName: str(o['package'], '@pig/runtime'),
      instantiated: bool(o['instantiated'], false),
      status: str(o['status'], 'unknown'),
      note: str(o['note']),
      deliveryClass: str(o['deliveryClass'], 'official_core'),
      expanded: false,
      loadingDetail: false,
      details: []
    };
    out.push(item);
  }
  return out;
}

export interface PairConfirmResult {
  ok: boolean;
  deviceToken: string;
  deviceId: string;
  scopes: string[];
  message: string;
}

export function parsePairConfirm(obj: Record<string, Object>): PairConfirmResult {
  const token = str(obj['deviceToken'], str(obj['token']));
  const item: PairConfirmResult = {
    ok: bool(obj['ok'], token.length > 0) && token.length > 0,
    deviceToken: token,
    deviceId: str(obj['deviceId']),
    scopes: strList(obj['scopes']),
    message: str(obj['message'], str(obj['error']))
  };
  return item;
}

export interface VoiceResultItem {
  ok: boolean;
  transcript: string;
  reply: string;
  threadId: string;
  audioBase64: string;
  message: string;
}

export function parseVoiceResult(obj: Record<string, Object>): VoiceResultItem {
  const item: VoiceResultItem = {
    ok: bool(obj['ok'], false),
    transcript: str(obj['transcript']),
    reply: str(obj['reply']),
    threadId: str(obj['threadId']),
    audioBase64: str(obj['audioBase64']),
    message: str(obj['message'])
  };
  return item;
}

export function formatBridgeModeLabel(mode: string): string {
  if (mode === 'autonomous_full') {
    return '完全自主桥接';
  }
  if (mode === 'bridged_with_sandbox_fixture') {
    return '沙箱夹具桥接（部分外部参数未接入）';
  }
  return mode;
}

export function formatBridgeStatus(s: string): string {
  if (s === 'ready_autonomous') {
    return '就绪可自主';
  }
  if (s === 'needs_plugin_install') {
    return '需补装插件';
  }
  if (s === 'external_params_only') {
    return '需外部参数';
  }
  return s;
}

export function formatReadinessLabel(s: string): string {
  if (s === 'ready_now') {
    return '立即可执行';
  }
  if (s === 'needs_official_plugins') {
    return '桥接时自动补装官方插件';
  }
  if (s === 'sandbox_fixture_required') {
    return '部分环节需沙箱夹具';
  }
  if (s === 'blocked') {
    return '当前阻塞';
  }
  return s;
}

/** 本地偏好持久化（节点地址、deviceToken、设备 ID、scopes） */
export class PigStore {
  static readonly PREF_NAME: string = 'pig_harmony_prefs';
  static readonly KEY_BASE_URL: string = 'baseUrl';
  static readonly KEY_TOKEN: string = 'deviceToken';
  static readonly KEY_DEVICE_ID: string = 'deviceId';
  static readonly KEY_SCOPES: string = 'scopes';
  static readonly DEFAULT_BASE_URL: string = 'http://192.168.1.100:17890';

  static getPrefs(ctx: common.UIAbilityContext): preferences.Preferences {
    const options: preferences.Options = { name: PigStore.PREF_NAME };
    return preferences.getPreferencesSync(ctx, options);
  }

  static getString(ctx: common.UIAbilityContext, key: string, defValue: string): string {
    try {
      const prefs = PigStore.getPrefs(ctx);
      return String(prefs.getSync(key, defValue) as string);
    } catch (e) {
      return defValue;
    }
  }

  static putString(ctx: common.UIAbilityContext, key: string, value: string): void {
    try {
      const prefs = PigStore.getPrefs(ctx);
      prefs.putSync(key, value);
      prefs.flush();
    } catch (e) {
      // 本地偏好写入失败不阻断当前会话内逻辑
    }
  }
}
