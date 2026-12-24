import { common } from '@kit.AbilityKit';
import { api, errText } from '../common/PigApi';
import {
  ChatMessageItem, SelectedImageItem, makeChatMsg, PersonaItem
} from '../common/PigModels';
import { checkMicGranted, pickGalleryImages, readImageAsDataUri, requestMicPermission, WavReplyPlayer } from '../common/MediaUtils';
import { VoiceRecorder } from '../common/VoiceRecorder';
import {
  COLOR_AMBER, COLOR_AMBER_BG, COLOR_BG, COLOR_BORDER, COLOR_BRAND, COLOR_BRAND_LIGHT,
  COLOR_CARD, COLOR_GREEN, COLOR_INPUT_BG, COLOR_INK, COLOR_RED, COLOR_SUB
} from './Theme';

@Component
export struct ChatView {
  @State messages: ChatMessageItem[] = [];
  @State inputText: string = '';
  @State personas: PersonaItem[] = [];
  @State selectedPersona: string = 'companion';
  @State threadId: string = '';
  @State sending: boolean = false;
  @State pickingImage: boolean = false;
  @State selectedImages: SelectedImageItem[] = [];
  @State showUrlInput: boolean = false;
  @State imageUrlText: string = '';
  @State statusTip: string = '';
  @State recording: boolean = false;
  @State recordSeconds: number = 0;
  @State micGranted: boolean = false;
  @State playingAudio: boolean = false;

  private scroller: Scroller = new Scroller();
  private recorder: VoiceRecorder = new VoiceRecorder();
  private recordTimer: number = -1;
  private player: WavReplyPlayer | null = null;

  aboutToAppear(): void {
    this.micGranted = checkMicGranted(this.getCtx());
    if (this.messages.length === 0) {
      this.messages = [makeChatMsg('assistant', '你好呀，我是猪伙伴小P 🐷\n可以打字、发相册图片，或者点麦克风跟我语音聊天。电脑上配对后我就能同步你的设备权限哦。', [])];
    }
    this.loadPersonas();
  }

  aboutToDisappear(): void {
    this.clearRecordTimer();
    if (this.recording) {
      this.recorder.cancel();
      this.recording = false;
    }
  }

  private getCtx(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private async loadPersonas(): Promise<void> {
    try {
      const list = await api.getPersonas();
      if (list.length > 0) {
        this.personas = list;
      }
    } catch (e) {
      this.personas = [
        { personaId: 'companion', name: '温柔伙伴·小P', description: '' },
        { personaId: 'rigorous', name: '严谨研究助手', description: '' },
        { personaId: 'concise', name: '极简效率助手', description: '' }
      ];
    }
  }

  private clearRecordTimer(): void {
    if (this.recordTimer !== -1) {
      clearInterval(this.recordTimer);
      this.recordTimer = -1;
    }
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      this.scroller.scrollEdge(Edge.Bottom);
    }, 80);
  }

  private showToast(text: string): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message: text, duration: 2200 });
    } catch (e) {
      this.statusTip = text;
    }
  }

  private async pickPhotos(): Promise<void> {
    if (this.pickingImage) {
      return;
    }
    const remain = 4 - this.selectedImages.length;
    if (remain <= 0) {
      this.showToast('一次最多附带 4 张图片');
      return;
    }
    this.pickingImage = true;
    try {
      const uris = await pickGalleryImages(remain);
      const next: SelectedImageItem[] = [];
      for (let i = 0; i < this.selectedImages.length; i++) {
        next.push(this.selectedImages[i]);
      }
      let added = 0;
      for (let i = 0; i < uris.length; i++) {
        const uri = uris[i];
        let exists = false;
        for (let j = 0; j < next.length; j++) {
          if (next[j].uri === uri) {
            exists = true;
          }
        }
        if (exists) {
          continue;
        }
        try {
          const dataUri = readImageAsDataUri(uri);
          const item: SelectedImageItem = { uri: uri, dataUri: dataUri };
          next.push(item);
          added++;
        } catch (readErr) {
          this.statusTip = '部分图片读取失败：' + errText(readErr as Object);
        }
      }
      this.selectedImages = next;
      if (added > 0) {
        this.statusTip = '';
      }
    } catch (e) {
      this.statusTip = '相册选图未完成：' + errText(e as Object);
    } finally {
      this.pickingImage = false;
    }
  }

  private addImageByInput(): void {
    const raw = this.imageUrlText.trim();
    if (raw.length === 0) {
      return;
    }
    try {
      let previewUri = raw;
      let payload = raw;
      if (raw.startsWith('data:image/')) {
        previewUri = raw;
      } else if (raw.startsWith('http://') || raw.startsWith('https://')) {
        previewUri = raw;
      } else {
        payload = readImageAsDataUri(raw);
        previewUri = payload;
      }
      if (this.selectedImages.length >= 4) {
        this.showToast('最多附带 4 张图片');
        return;
      }
      const item: SelectedImageItem = { uri: previewUri, dataUri: payload };
      this.selectedImages = this.selectedImages.concat([item]);
      this.imageUrlText = '';
      this.showUrlInput = false;
      this.statusTip = '';
    } catch (e) {
      this.statusTip = '图片地址/文件读取失败：' + errText(e as Object);
    }
  }

  private removeImage(index: number): void {
    const next: SelectedImageItem[] = [];
    for (let i = 0; i < this.selectedImages.length; i++) {
      if (i !== index) {
        next.push(this.selectedImages[i]);
      }
    }
    this.selectedImages = next;
  }

  private async sendMessage(): Promise<void> {
    if (this.sending || this.recording) {
      return;
    }
    const text = this.inputText.trim();
    if (text.length === 0 && this.selectedImages.length === 0) {
      return;
    }
    const payloads: string[] = [];
    const previewUris: string[] = [];
    for (let i = 0; i < this.selectedImages.length; i++) {
      payloads.push(this.selectedImages[i].dataUri);
      previewUris.push(this.selectedImages[i].uri);
    }
    this.messages = this.messages.concat([makeChatMsg('user', text.length > 0 ? text : '（发送图片）', previewUris)]);
    this.inputText = '';
    this.selectedImages = [];
    this.statusTip = '';
    this.sending = true;
    this.scrollToBottom();
    try {
      const res = await api.sendChat(text, this.threadId, this.selectedPersona, payloads);
      if (res.threadId.length > 0) {
        this.threadId = res.threadId;
      }
      this.messages = this.messages.concat([makeChatMsg('assistant', res.answer, [], !res.ok)]);
    } catch (e) {
      this.messages = this.messages.concat([makeChatMsg('assistant', '连接电脑节点失败：' + errText(e as Object) + '\n\n请到「设备」页检查节点地址与配对令牌。', [], true)]);
    } finally {
      this.sending = false;
      this.scrollToBottom();
    }
  }

  private async toggleRecord(): Promise<void> {
    if (this.sending) {
      return;
    }
    const ctx = this.getCtx();
    if (!this.recording) {
      const granted = await requestMicPermission(ctx);
      this.micGranted = granted;
      if (!granted) {
        this.statusTip = '麦克风权限未授予。请点击下方「申请麦克风权限」按钮授权，或在系统设置中允许 PIG 使用麦克风。';
        return;
      }
      try {
        await this.recorder.start();
        this.recording = true;
        this.recordSeconds = 0;
        this.statusTip = '';
        this.clearRecordTimer();
        this.recordTimer = setInterval(() => {
          this.recordSeconds += 1;
          if (this.recordSeconds >= 30) {
            this.stopAndSendVoice();
          }
        }, 1000);
      } catch (e) {
        this.statusTip = errText(e as Object);
      }
    } else {
      await this.stopAndSendVoice();
    }
  }

  private async stopAndSendVoice(): Promise<void> {
    if (!this.recording) {
      return;
    }
    this.clearRecordTimer();
    try {
      const wavBase64 = await this.recorder.stop();
      this.recording = false;
      this.sending = true;
      this.statusTip = '语音识别与小猪思考中，请稍候…';
      this.messages = this.messages.concat([makeChatMsg('user', '🎤 [语音消息]', [])]);
      this.scrollToBottom();
      const res = await api.sendVoice(wavBase64, this.threadId, this.selectedPersona);
      if (res.threadId.length > 0) {
        this.threadId = res.threadId;
      }
      if (res.ok) {
        this.statusTip = '';
        if (res.transcript.length > 0) {
          this.messages = this.messages.concat([makeChatMsg('user', '语音转写：' + res.transcript, [])]);
        }
        const replyText = res.reply.length > 0 ? res.reply : '小猪收到了你的语音，但这次没有生成文字回复。';
        this.messages = this.messages.concat([makeChatMsg('assistant', replyText, [], false, res.audioBase64)]);
        if (res.audioBase64.length > 0) {
          this.playVoice(res.audioBase64);
        }
      } else {
        this.statusTip = res.message.length > 0 ? res.message : '语音处理未成功';
        this.messages = this.messages.concat([makeChatMsg('assistant', res.message.length > 0 ? res.message : '语音处理未完成，请稍后重试。', [], true)]);
      }
    } catch (e) {
      this.recording = false;
      this.statusTip = errText(e as Object);
      this.messages = this.messages.concat([makeChatMsg('assistant', '语音发送失败：' + errText(e as Object), [], true)]);
    } finally {
      this.sending = false;
      this.scrollToBottom();
    }
  }

  private async playVoice(b64: string): Promise<void> {
    if (this.playingAudio) {
      return;
    }
    this.playingAudio = true;
    const player = new WavReplyPlayer(() => {
      this.playingAudio = false;
    });
    this.player = player;
    try {
      await player.play(this.getCtx(), b64);
    } catch (e) {
      this.playingAudio = false;
      this.showToast('语音播放失败：' + errText(e as Object));
    }
  }

  @Builder
  MessageBubble(item: ChatMessageItem) {
    Row() {
      if (item.role !== 'user') {
        Image($r('app.media.app_icon'))
          .width(34)
          .height(34)
          .borderRadius(17)
          .margin({ right: 8 })
          .alignSelf(ItemAlign.Start)
      }
      Column() {
        if (item.imageUris.length > 0) {
          Flex({ wrap: FlexWrap.Wrap }) {
            ForEach(item.imageUris, (uri: string) => {
              Image(uri)
                .width(120)
                .height(120)
                .objectFit(ImageFit.Cover)
                .borderRadius(10)
                .margin({ right: 6, bottom: 6 })
            }, (uri: string) => uri)
          }
          .margin({ bottom: item.text.length > 0 ? 6 : 0 })
        }
        if (item.text.length > 0) {
          Text(item.text)
            .fontSize(15)
            .lineHeight(22)
            .fontColor(item.isError ? COLOR_RED : COLOR_INK)
        }
        Row() {
          Text(item.timeText)
            .fontSize(10)
            .fontColor(COLOR_SUB)
          if (item.audioBase64.length > 0) {
            Text(this.playingAudio ? '播放中…' : '▶ 重播语音')
              .fontSize(11)
              .fontColor(COLOR_BRAND)
              .margin({ left: 12 })
              .padding(4)
              .onClick(() => {
                this.playVoice(item.audioBase64);
              })
          }
        }
        .margin({ top: 4 })
      }
      .alignItems(HorizontalAlign.Start)
      .padding(12)
      .backgroundColor(item.role === 'user' ? COLOR_BRAND_LIGHT : COLOR_CARD)
      .borderRadius(16)
      .constraintSize({ maxWidth: '78%' })

      if (item.role === 'user') {
        Blank().width(34).margin({ left: 8 })
      }
    }
    .width('100%')
    .justifyContent(item.role === 'user' ? FlexAlign.End : FlexAlign.Start)
    .alignItems(VerticalAlign.Top)
    .padding({ left: 12, right: 12, top: 4, bottom: 4 })
  }

  @Builder
  ComposerBar() {
    Column() {
      if (this.selectedImages.length > 0) {
        Scroll() {
          Row({ space: 8 }) {
            ForEach(this.selectedImages, (img: SelectedImageItem, idx: number) => {
              Stack({ alignContent: Alignment.TopEnd }) {
                Image(img.uri)
                  .width(72)
                  .height(72)
                  .objectFit(ImageFit.Cover)
                  .borderRadius(8)
                Text('×')
                  .fontSize(16)
                  .fontWeight(FontWeight.Bold)
                  .fontColor('#FFFFFF')
                  .backgroundColor('#99000000')
                  .width(22)
                  .height(22)
                  .textAlign(TextAlign.Center)
                  .borderRadius(11)
                  .onClick(() => {
                    this.removeImage(idx);
                  })
              }
            }, (img: SelectedImageItem, idx: number) => `${img.uri}_${idx}`)
          }
          .padding({ left: 12, right: 12, top: 8 })
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
      }

      if (this.showUrlInput) {
        Row({ space: 8 }) {
          TextInput({ text: this.imageUrlText, placeholder: '图片 URL 或本地 file:// 路径' })
            .layoutWeight(1)
            .height(40)
            .fontSize(13)
            .backgroundColor(COLOR_INPUT_BG)
            .onChange((val: string) => {
              this.imageUrlText = val;
            })
          Button('添加')
            .height(40)
            .fontSize(13)
            .backgroundColor(COLOR_BRAND)
            .onClick(() => {
              this.addImageByInput();
            })
        }
        .padding({ left: 12, right: 12, top: 8 })
      }

      if (this.statusTip.length > 0) {
        Row() {
          Text(this.statusTip)
            .fontSize(12)
            .fontColor(COLOR_AMBER)
            .layoutWeight(1)
            .backgroundColor(COLOR_AMBER_BG)
            .padding(8)
            .borderRadius(8)
          Text('×')
            .fontSize(16)
            .fontColor(COLOR_SUB)
            .padding({ left: 8, right: 4 })
            .onClick(() => {
              this.statusTip = '';
            })
        }
        .padding({ left: 12, right: 12, top: 6 })
      }

      Row({ space: 8 }) {
        TextArea({ text: this.inputText, placeholder: this.recording ? `录音中 ${this.recordSeconds}s，再点麦克风发送` : '和小猪说点什么…' })
          .layoutWeight(1)
          .height(46)
          .fontSize(14)
          .maxLines(4)
          .backgroundColor(COLOR_INPUT_BG)
          .borderRadius(22)
          .padding({ left: 14, right: 14, top: 10, bottom: 8 })
          .enabled(!this.recording)
          .onChange((val: string) => {
            this.inputText = val;
          })

        Button(this.pickingImage ? '选图中' : '图片')
          .width(58)
          .height(46)
          .fontSize(13)
          .backgroundColor(COLOR_INPUT_BG)
          .fontColor(COLOR_INK)
          .onClick(() => {
            this.pickPhotos();
          })

        Button(this.recording ? '停止' : '语音')
          .width(58)
          .height(46)
          .fontSize(13)
          .fontColor(this.recording ? '#FFFFFF' : COLOR_INK)
          .backgroundColor(this.recording ? COLOR_RED : COLOR_INPUT_BG)
          .onClick(() => {
            this.toggleRecord();
          })

        Button(this.sending ? '…' : '发送')
          .width(64)
          .height(46)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .backgroundColor(this.sending ? COLOR_BORDER : COLOR_BRAND)
          .fontColor('#FFFFFF')
          .enabled(!this.sending)
          .onClick(() => {
            this.sendMessage();
          })
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 8, bottom: 10 })

      Row({ space: 14 }) {
        Text('🔗 图片链接/路径')
          .fontSize(12)
          .fontColor(COLOR_SUB)
          .onClick(() => {
            this.showUrlInput = !this.showUrlInput;
          })
        Text(this.micGranted ? '✓ 麦克风已授权' : '⚠ 麦克风未授权（点话筒申请）')
          .fontSize(12)
          .fontColor(this.micGranted ? COLOR_GREEN : COLOR_AMBER)
          .onClick(async () => {
            this.micGranted = await requestMicPermission(this.getCtx());
          })
      }
      .width('100%')
      .padding({ left: 16, right: 12, bottom: 8 })
    }
    .width('100%')
    .backgroundColor(COLOR_CARD)
    .border({ width: { top: 1 }, color: COLOR_BORDER })
  }

  build() {
    Column() {
      // 顶部人格选择栏
      Column() {
        Row() {
          Image($r('app.media.app_icon'))
            .width(36)
            .height(36)
            .borderRadius(18)
            .margin({ right: 10 })
          Column() {
            Text('猪伙伴对话')
              .fontSize(20)
              .fontWeight(FontWeight.Bold)
              .fontColor(COLOR_INK)
            Text(this.threadId.length > 0 ? `会话 ${this.threadId.slice(0, 14)}` : '支持文字 · 相册看图 · 原生语音对话')
              .fontSize(11)
              .fontColor(COLOR_SUB)
          }
          .alignItems(HorizontalAlign.Start)
          Blank()
          if (this.sending) {
            Text('思考中…')
              .fontSize(12)
              .fontColor(COLOR_BRAND)
          }
        }
        .width('100%')
        .padding({ left: 16, right: 16, top: 12, bottom: 8 })

        Scroll() {
          Row({ space: 8 }) {
            ForEach(this.personas, (p: PersonaItem) => {
              Text(p.name)
                .fontSize(13)
                .fontWeight(this.selectedPersona === p.personaId ? FontWeight.Medium : FontWeight.Normal)
                .fontColor(this.selectedPersona === p.personaId ? COLOR_BRAND : COLOR_SUB)
                .backgroundColor(this.selectedPersona === p.personaId ? COLOR_BRAND_LIGHT : COLOR_CARD)
                .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                .borderRadius(16)
                .onClick(() => {
                  this.selectedPersona = p.personaId;
                })
            }, (p: PersonaItem) => p.personaId)
          }
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .width('100%')
        .padding({ left: 16, bottom: 8 })
      }
      .width('100%')

      List({ scroller: this.scroller, space: 4 }) {
        ForEach(this.messages, (item: ChatMessageItem) => {
          ListItem() {
            this.MessageBubble(item)
          }
        }, (item: ChatMessageItem) => item.id)
      }
      .layoutWeight(1)
      .width('100%')
      .padding({ top: 4 })

      this.ComposerBar()
    }
    .width('100%')
    .height('100%')
    .backgroundColor(COLOR_BG)
  }
}
