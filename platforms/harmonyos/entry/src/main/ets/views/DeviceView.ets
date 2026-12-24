import { common } from '@kit.AbilityKit';
import { api, errText, session } from '../common/PigApi';
import { checkMicGranted, requestMicPermission } from '../common/MediaUtils';
import {
  COLOR_AMBER, COLOR_AMBER_BG, COLOR_BG, COLOR_BORDER, COLOR_BRAND, COLOR_BRAND_LIGHT,
  COLOR_CARD, COLOR_GREEN, COLOR_GREEN_BG, COLOR_INPUT_BG, COLOR_INK, COLOR_RED, COLOR_RED_BG, COLOR_SUB
} from './Theme';

@Component
export struct DeviceView {
  @Prop isWide: boolean = false;
  @Link baseUrlInput: string;
  @Link hasToken: boolean;
  @Link scopeItems: string[];

  @State sasInput: string = '';
  @State deviceNameInput: string = 'HarmonyOS 设备';
  @State pairing: boolean = false;
  @State testing: boolean = false;
  @State requestingMic: boolean = false;
  @State micGranted: boolean = false;
  @State bannerText: string = '';
  @State bannerIsError: boolean = false;
  @State deviceIdText: string = '';
  @State tokenMaskText: string = '';

  aboutToAppear(): void {
    this.micGranted = checkMicGranted(this.getCtx());
    this.syncSessionLabels();
  }

  private getCtx(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private syncSessionLabels(): void {
    this.deviceIdText = session.deviceId.length > 0 ? session.deviceId : '未绑定设备 ID';
    this.tokenMaskText = session.maskToken();
  }

  private setBanner(msg: string, isError: boolean = false): void {
    this.bannerText = msg;
    this.bannerIsError = isError;
  }

  private saveBaseUrl(): void {
    const normalized = session.baseUrl;
    session.saveBaseUrl(this.getCtx(), this.baseUrlInput);
    this.baseUrlInput = session.baseUrl;
    this.setBanner(`节点地址已保存：${session.baseUrl}（之前为 ${normalized}）`, false);
  }

  private async testConnection(): Promise<void> {
    session.saveBaseUrl(this.getCtx(), this.baseUrlInput);
    this.baseUrlInput = session.baseUrl;
    this.testing = true;
    try {
      const msg = await api.testConnection();
      this.setBanner(msg + `（${session.baseUrl}）`, false);
    } catch (e) {
      this.setBanner(errText(e as Object), true);
    } finally {
      this.testing = false;
    }
  }

  private async doPair(): Promise<void> {
    const code = this.sasInput.trim();
    if (code.length !== 6) {
      this.setBanner('请输入完整的 6 位数字 SAS 配对码', true);
      return;
    }
    session.saveBaseUrl(this.getCtx(), this.baseUrlInput);
    this.baseUrlInput = session.baseUrl;
    this.pairing = true;
    try {
      const name = this.deviceNameInput.trim().length > 0 ? this.deviceNameInput.trim() : 'HarmonyOS 设备';
      const res = await api.confirmPair(code, name);
      if (res.ok && res.deviceToken.length > 0) {
        session.savePairing(this.getCtx(), res.deviceToken, res.deviceId, res.scopes);
        this.hasToken = true;
        this.scopeItems = res.scopes;
        this.sasInput = '';
        this.syncSessionLabels();
        this.setBanner(`配对成功！已保存 deviceToken，获得 ${res.scopes.length} 项权限 scopes，立即生效。`, false);
      } else {
        this.setBanner(res.message.length > 0 ? res.message : '配对失败：后端未返回 deviceToken', true);
      }
    } catch (e) {
      this.setBanner('配对失败：' + errText(e as Object), true);
    } finally {
      this.pairing = false;
    }
  }

  private clearToken(): void {
    session.clearPairing(this.getCtx());
    this.hasToken = false;
    this.scopeItems = [];
    this.syncSessionLabels();
    this.setBanner('已清除本机保存的 deviceToken。', false);
  }

  private async applyMic(): Promise<void> {
    if (this.requestingMic) {
      return;
    }
    this.requestingMic = true;
    try {
      const ok = await requestMicPermission(this.getCtx());
      this.micGranted = ok;
      if (ok) {
        this.setBanner('麦克风权限已授予，现在可以在「对话」页点击「语音」录音了。', false);
      } else {
        this.setBanner('麦克风权限未授予（用户拒绝或需前往系统设置开启）。可在系统「设置 → 应用 → PIG 猪伙伴 → 权限」中开启。', true);
      }
    } finally {
      this.requestingMic = false;
    }
  }

  @Builder
  BaseUrlCard() {
    Column() {
      Text('1. 电脑节点地址设置')
        .fontSize(16)
        .fontWeight(FontWeight.Bold)
        .fontColor(COLOR_INK)
        .width('100%')
      Text('默认提示填写电脑局域网 IP:17890（例如 http://192.168.1.23:17890）。')
        .fontSize(12)
        .fontColor(COLOR_SUB)
        .width('100%')
        .margin({ top: 4 })

      TextInput({ text: this.baseUrlInput, placeholder: 'http://电脑局域网IP:17890' })
        .width('100%')
        .height(46)
        .fontSize(14)
        .backgroundColor(COLOR_INPUT_BG)
        .margin({ top: 10 })
        .onChange((val: string) => {
          this.baseUrlInput = val;
        })

      Text('提示：手机/平板需与电脑连接同一 Wi-Fi；模拟器访问宿主机通常用 http://10.0.2.2:17890。')
        .fontSize(11)
        .fontColor(COLOR_SUB)
        .width('100%')
        .margin({ top: 6 })

      Row({ space: 10 }) {
        Button('保存地址')
          .layoutWeight(1)
          .height(40)
          .fontSize(14)
          .backgroundColor(COLOR_BRAND)
          .fontColor('#FFFFFF')
          .onClick(() => {
            this.saveBaseUrl();
          })
        Button(this.testing ? '测试中…' : '保存并测试连接')
          .layoutWeight(1)
          .height(40)
          .fontSize(14)
          .backgroundColor(COLOR_BRAND_LIGHT)
          .fontColor(COLOR_BRAND)
          .enabled(!this.testing)
          .onClick(() => {
            this.testConnection();
          })
      }
      .width('100%')
      .margin({ top: 12 })
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(16)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: COLOR_BORDER })
  }

  @Builder
  PairCard() {
    Column() {
      Text('2. SAS 安全配对（获取 deviceToken）')
        .fontSize(16)
        .fontWeight(FontWeight.Bold)
        .fontColor(COLOR_INK)
        .width('100%')
      Text('在电脑端 PIG 控制台打开「移动端配对」获取 6 位验证码（5 分钟内有效），输入后自动换取并持久化 deviceToken。')
        .fontSize(12)
        .fontColor(COLOR_SUB)
        .lineHeight(18)
        .width('100%')
        .margin({ top: 4 })

      TextInput({ text: this.sasInput, placeholder: '输入 6 位数字 SAS 码' })
        .width('100%')
        .height(48)
        .fontSize(20)
        .letterSpacing(4)
        .type(InputType.Number)
        .maxLength(6)
        .backgroundColor(COLOR_INPUT_BG)
        .margin({ top: 10 })
        .onChange((val: string) => {
          this.sasInput = val;
        })

      TextInput({ text: this.deviceNameInput, placeholder: '设备名称' })
        .width('100%')
        .height(44)
        .fontSize(14)
        .backgroundColor(COLOR_INPUT_BG)
        .margin({ top: 8 })
        .onChange((val: string) => {
          this.deviceNameInput = val;
        })

      Row({ space: 10 }) {
        Button(this.pairing ? '配对确认中…' : '确认配对')
          .layoutWeight(2)
          .height(44)
          .fontSize(14)
          .fontColor('#FFFFFF')
          .backgroundColor(this.pairing ? COLOR_BORDER : COLOR_BRAND)
          .enabled(!this.pairing)
          .onClick(() => {
            this.doPair();
          })
        if (this.hasToken) {
          Button('解除配对')
            .layoutWeight(1)
            .height(44)
            .fontSize(13)
            .backgroundColor(COLOR_RED_BG)
            .fontColor(COLOR_RED)
            .onClick(() => {
              this.clearToken();
            })
        }
      }
      .width('100%')
      .margin({ top: 12 })
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(16)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: COLOR_BORDER })
  }

  @Builder
  StatusCard() {
    Column() {
      Text('3. 当前连接与权限 scopes')
        .fontSize(16)
        .fontWeight(FontWeight.Bold)
        .fontColor(COLOR_INK)
        .width('100%')

      Row() {
        Text('令牌状态')
          .fontSize(13)
          .fontColor(COLOR_SUB)
          .width(90)
        Text(this.tokenMaskText)
          .fontSize(13)
          .fontColor(this.hasToken ? COLOR_GREEN : COLOR_AMBER)
          .layoutWeight(1)
      }
      .width('100%')
      .margin({ top: 10 })
      Row() {
        Text('设备 ID')
          .fontSize(13)
          .fontColor(COLOR_SUB)
          .width(90)
        Text(this.deviceIdText)
          .fontSize(12)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
      }
      .width('100%')
      .margin({ top: 6 })

      Text('已授权 scopes')
        .fontSize(13)
        .fontColor(COLOR_SUB)
        .width('100%')
        .margin({ top: 10 })
      if (this.scopeItems.length === 0) {
        Text('暂无已绑定 scopes。未配对状态下也可访问本机开放接口（若后端开启鉴权则需先配对）。')
          .fontSize(11)
          .fontColor(COLOR_SUB)
          .width('100%')
          .margin({ top: 4 })
      } else {
        Flex({ wrap: FlexWrap.Wrap }) {
          ForEach(this.scopeItems, (sc: string) => {
            Text(sc)
              .fontSize(11)
              .fontColor(COLOR_GREEN)
              .backgroundColor(COLOR_GREEN_BG)
              .padding({ left: 8, right: 8, top: 4, bottom: 4 })
              .borderRadius(8)
              .margin({ right: 6, bottom: 6 })
          }, (sc: string) => sc)
        }
        .width('100%')
        .margin({ top: 6 })
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(16)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: COLOR_BORDER })
  }

  @Builder
  MicCard() {
    Column() {
      Row() {
        Text('4. 麦克风动态权限')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
        Text(this.micGranted ? '已授权' : '未授权')
          .fontSize(12)
          .fontColor(this.micGranted ? COLOR_GREEN : COLOR_AMBER)
          .backgroundColor(this.micGranted ? COLOR_GREEN_BG : COLOR_AMBER_BG)
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .borderRadius(8)
      }
      .width('100%')
      Text('对应 ohos.permission.MICROPHONE（user_grant）。仅在你主动录音时通过 AudioCapturer 采集 16kHz PCM 并封装 WAV 发送至电脑节点。')
        .fontSize(12)
        .fontColor(COLOR_SUB)
        .lineHeight(18)
        .width('100%')
        .margin({ top: 6 })

      Row({ space: 10 }) {
        Button(this.requestingMic ? '请求中…' : '动态申请麦克风权限')
          .layoutWeight(1)
          .height(40)
          .fontSize(13)
          .backgroundColor(COLOR_BRAND)
          .fontColor('#FFFFFF')
          .enabled(!this.requestingMic)
          .onClick(() => {
            this.applyMic();
          })
        Button('刷新状态')
          .height(40)
          .fontSize(13)
          .backgroundColor(COLOR_INPUT_BG)
          .fontColor(COLOR_INK)
          .onClick(() => {
            this.micGranted = checkMicGranted(this.getCtx());
          })
      }
      .width('100%')
      .margin({ top: 12 })
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(16)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: COLOR_BORDER })
  }

  build() {
    Column() {
      Column() {
        Text('设备与权限')
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .width('100%')
          .padding({ left: 16, right: 16, top: 14, bottom: 8 })
        if (this.bannerText.length > 0) {
          Row() {
            Text(this.bannerText)
              .fontSize(12)
              .fontColor(this.bannerIsError ? COLOR_RED : COLOR_GREEN)
              .backgroundColor(this.bannerIsError ? COLOR_RED_BG : COLOR_GREEN_BG)
              .lineHeight(18)
              .padding(10)
              .borderRadius(8)
              .layoutWeight(1)
            Text('×')
              .fontSize(16)
              .fontColor(COLOR_SUB)
              .padding({ left: 10, right: 14 })
              .onClick(() => {
                this.bannerText = '';
              })
          }
          .width('100%')
          .padding({ left: 12, right: 4, bottom: 4 })
        }
      }
      .width('100%')

      Scroll() {
        Column({ space: 14 }) {
          this.BaseUrlCard()
          this.PairCard()
          this.StatusCard()
          this.MicCard()
        }
        .alignItems(HorizontalAlign.Center)
        .width('100%')
        .constraintSize({ maxWidth: 880 })
        .padding({ left: 16, right: 16, bottom: 24, top: 6 })
      }
      .layoutWeight(1)
      .width('100%')
    }
    .width('100%')
    .height('100%')
    .backgroundColor(COLOR_BG)
    .alignItems(HorizontalAlign.Center)
  }
}
