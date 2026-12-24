import { http } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import {
  PigError, PigStore, asObj, bool, parseApprovals, parseBridgePlan, parseBridgeResult,
  parseCores, parseInbox, parseJsonObj, parsePairConfirm, parsePersonas, parsePlugins,
  parseScenarios, parseVoiceResult, str
} from './PigModels';
import type {
  ApprovalItem, BridgePlanItem, BridgeResultItem, CoreItem, InboxItem,
  PairConfirmResult, PersonaItem, PluginItem, ScenarioItem, VoiceResultItem, ChatReplyResult
} from './PigModels';

/** 全局连接配置单例（与 PigStore 持久化同步） */
export class PigSession {
  baseUrl: string = PigStore.DEFAULT_BASE_URL;
  token: string = '';
  deviceId: string = '';
  scopes: string[] = [];

  initFromStore(ctx: common.UIAbilityContext): void {
    this.baseUrl = PigStore.getString(ctx, PigStore.KEY_BASE_URL, PigStore.DEFAULT_BASE_URL);
    this.token = PigStore.getString(ctx, PigStore.KEY_TOKEN, '');
    this.deviceId = PigStore.getString(ctx, PigStore.KEY_DEVICE_ID, '');
    const scopesRaw = PigStore.getString(ctx, PigStore.KEY_SCOPES, '');
    this.scopes = scopesRaw.length > 0 ? scopesRaw.split(',').filter((s: string) => s.trim().length > 0) : [];
  }

  saveBaseUrl(ctx: common.UIAbilityContext, baseUrl: string): void {
    this.baseUrl = PigApiClient.normalizeBaseUrl(baseUrl);
    PigStore.putString(ctx, PigStore.KEY_BASE_URL, this.baseUrl);
  }

  savePairing(ctx: common.UIAbilityContext, token: string, deviceId: string, scopes: string[]): void {
    this.token = token;
    this.deviceId = deviceId;
    this.scopes = scopes;
    PigStore.putString(ctx, PigStore.KEY_TOKEN, token);
    PigStore.putString(ctx, PigStore.KEY_DEVICE_ID, deviceId);
    PigStore.putString(ctx, PigStore.KEY_SCOPES, scopes.join(','));
  }

  clearPairing(ctx: common.UIAbilityContext): void {
    this.savePairing(ctx, '', '', []);
  }

  maskToken(): string {
    if (this.token.length === 0) {
      return '未配对（无 deviceToken）';
    }
    if (this.token.length <= 12) {
      return '已配对（令牌已保存）';
    }
    return `已配对（${this.token.slice(0, 6)}…${this.token.slice(-4)}）`;
  }
}

export const session: PigSession = new PigSession();

export class PigApiClient {
  static normalizeBaseUrl(input: string): string {
    let s = input.trim();
    if (s.length === 0) {
      return PigStore.DEFAULT_BASE_URL;
    }
    if (!s.startsWith('http://') && !s.startsWith('https://')) {
      s = 'http://' + s;
    }
    while (s.endsWith('/')) {
      s = s.slice(0, s.length - 1);
    }
    return s;
  }

  private baseUrl(): string {
    return PigApiClient.normalizeBaseUrl(session.baseUrl);
  }

  private async request(method: http.RequestMethod, path: string, bodyObj: Record<string, Object> | null, timeoutMs: number = 30000): Promise<Record<string, Object>> {
    const url = this.baseUrl() + path;
    const httpRequest = http.createHttp();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Accept': 'application/json'
    };
    if (session.token.length > 0) {
      headers['Authorization'] = 'Bearer ' + session.token;
    }
    const options: http.HttpRequestOptions = {
      method: method,
      header: headers,
      expectDataType: http.HttpDataType.STRING,
      readTimeout: timeoutMs,
      connectTimeout: 15000,
      usingCache: false
    };
    if (bodyObj !== null) {
      options.extraData = JSON.stringify(bodyObj);
    }
    try {
      const response: http.HttpResponse = await httpRequest.request(url, options);
      const status = Number(response.responseCode);
      const rawText = typeof response.result === 'string' ? (response.result as string) : (JSON.stringify(response.result) ?? '');
      let parsed: Record<string, Object> = {};
      try {
        parsed = parseJsonObj(rawText);
      } catch (e) {
        if (status >= 200 && status < 300) {
          throw new PigError('INVALID_JSON', `服务器响应不是 JSON（HTTP ${status}）`, status);
        }
      }
      if (status < 200 || status >= 300) {
        const serverMsg = str(parsed['message'], str(parsed['errorMessage'], str(parsed['error'])));
        const code = str(parsed['error'], `HTTP_${status}`);
        const hint = serverMsg.length > 0 ? serverMsg : `HTTP ${status}`;
        throw new PigError(code, `请求失败：${hint}`, status);
      }
      return parsed;
    } catch (e) {
      if (e instanceof PigError) {
        throw e;
      }
      const detail = e instanceof Error ? e.message : String(e);
      throw new PigError('NETWORK_ERROR', `无法连接节点 ${this.baseUrl()}。请确认电脑端已启动、地址正确且手机/平板与电脑在同一局域网。（${detail.slice(0, 80)}）`);
    } finally {
      try {
        httpRequest.destroy();
      } catch (ignoreErr) {
        // destroy 幂等保护
      }
    }
  }

  private async get(path: string, timeoutMs: number = 30000): Promise<Record<string, Object>> {
    return this.request(http.RequestMethod.GET, path, null, timeoutMs);
  }

  private async post(path: string, bodyObj: Record<string, Object>, timeoutMs: number = 30000): Promise<Record<string, Object>> {
    return this.request(http.RequestMethod.POST, path, bodyObj, timeoutMs);
  }

  async getPersonas(): Promise<PersonaItem[]> {
    const obj = await this.get('/v1/chat/personas');
    return parsePersonas(obj);
  }

  async sendChat(message: string, threadId: string, personaId: string, images: string[]): Promise<ChatReplyResult> {
    const body: Record<string, Object> = {};
    body['message'] = message;
    body['personaId'] = personaId;
    if (threadId.length > 0) {
      body['threadId'] = threadId;
    }
    if (images.length > 0) {
      body['images'] = images;
    }
    const obj = await this.post('/v1/pet/chat', body, 120000);
    const ok = bool(obj['ok'], false);
    const answer = str(obj['answer'], str(obj['reply']));
    const errMsg = str(obj['message'], str(obj['error']));
    const reply: ChatReplyResult = {
      ok: ok,
      answer: answer.length > 0 ? answer : (errMsg.length > 0 ? `（${errMsg}）` : '小猪这次没有返回文字内容'),
      threadId: str(obj['threadId'], threadId),
      message: errMsg
    };
    return reply;
  }

  async sendVoice(audioBase64: string, threadId: string, personaId: string): Promise<VoiceResultItem> {
    const body: Record<string, Object> = {};
    body['audioBase64'] = audioBase64;
    body['personaId'] = personaId;
    if (threadId.length > 0) {
      body['threadId'] = threadId;
    }
    const obj = await this.post('/v1/pet/voice', body, 120000);
    return parseVoiceResult(obj);
  }

  async getScenarios(): Promise<ScenarioItem[]> {
    const obj = await this.get('/v1/scenarios/catalog');
    return parseScenarios(obj);
  }

  async getBridgePlan(scenarioId: number): Promise<BridgePlanItem> {
    const obj = await this.get(`/v1/scenarios/${scenarioId}/bridge-plan`);
    return parseBridgePlan(obj);
  }

  async runBridge(scenarioId: number, inputText: string): Promise<BridgeResultItem> {
    const input: Record<string, Object> = {};
    input['text'] = inputText.length > 0 ? inputText : '来自 HarmonyOS 设备的一键自主桥接请求';
    input['source'] = 'harmonyos_client';
    const body: Record<string, Object> = {};
    body['scenarioId'] = scenarioId;
    body['input'] = input;
    body['autoEnsurePlugins'] = true;
    const obj = await this.post('/v1/scenarios/bridge', body, 120000);
    return parseBridgeResult(obj);
  }

  async getApprovals(): Promise<ApprovalItem[]> {
    const obj = await this.get('/v1/approvals');
    return parseApprovals(obj);
  }

  async resolveApproval(taskId: string, decision: string): Promise<string> {
    const body: Record<string, Object> = {};
    body['taskId'] = taskId;
    body['decision'] = decision;
    const obj = await this.post('/v1/approvals/resolve', body, 60000);
    const status = str(obj['status']);
    const ok = bool(obj['ok'], true);
    return ok ? `已处理，任务状态：${status.length > 0 ? status : '已提交'}` : str(obj['message'], '审批未成功');
  }

  async getInbox(): Promise<InboxItem[]> {
    const obj = await this.get('/v1/display/inbox');
    return parseInbox(obj);
  }

  async markInboxRead(notificationId: string, all: boolean): Promise<void> {
    const body: Record<string, Object> = {};
    body['all'] = all;
    if (!all) {
      body['notificationId'] = notificationId;
      body['id'] = notificationId;
    }
    await this.post('/v1/display/mark-read', body);
  }

  async getPlugins(): Promise<PluginItem[]> {
    const obj = await this.get('/v1/plugins/catalog');
    return parsePlugins(obj);
  }

  async setPluginEnabled(pluginId: string, enable: boolean): Promise<string> {
    const body: Record<string, Object> = {};
    body['pluginId'] = pluginId;
    let obj: Record<string, Object> = {};
    if (enable) {
      body['approvedBy'] = 'harmony-user';
      obj = await this.post('/v1/plugins/enable', body, 60000);
    } else {
      obj = await this.post('/v1/plugins/disable', body, 60000);
    }
    const msg = str(obj['message'], str(obj['status']));
    if (obj['ok'] !== undefined && !bool(obj['ok'], true)) {
      return msg.length > 0 ? msg : '操作未完全成功，请检查设备权限 scopes';
    }
    return msg.length > 0 ? msg : (enable ? '插件已启用' : '插件已停用');
  }

  async getCores(): Promise<CoreItem[]> {
    const obj = await this.get('/v1/cores/status');
    return parseCores(obj);
  }

  async inspectCore(coreId: string): Promise<Record<string, Object>> {
    const body: Record<string, Object> = {};
    const encoded = encodeURIComponent(coreId);
    const obj = await this.post(`/v1/cores/inspect/${encoded}`, body, 60000);
    const data = asObj(obj['data']);
    if (Object.keys(data).length > 0) {
      return data;
    }
    return obj;
  }

  async confirmPair(sasCode: string, deviceName: string): Promise<PairConfirmResult> {
    const body: Record<string, Object> = {};
    body['sasCode'] = sasCode;
    body['deviceName'] = deviceName;
    body['platform'] = 'HarmonyOS';
    const obj = await this.post('/v1/mobile/pair/confirm', body, 30000);
    return parsePairConfirm(obj);
  }

  async requestRawPost(path: string, bodyObj: Record<string, Object>): Promise<Record<string, Object>> {
    return this.post(path, bodyObj, 60000);
  }

  async testConnection(): Promise<string> {
    const obj = await this.get('/v1/capabilities', 10000);
    const caps = obj['capabilities'];
    if (Array.isArray(caps)) {
      return `连接成功！节点可用能力 ${caps.length} 个`;
    }
    return '连接成功！节点已响应';
  }
}

export const api: PigApiClient = new PigApiClient();

export function errText(e: Object): string {
  if (e instanceof PigError) {
    return e.message;
  }
  if (e instanceof Error) {
    return e.message;
  }
  return String(e);
}
