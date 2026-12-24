import { api, errText } from '../common/PigApi';
import { ApprovalItem, InboxItem, KeyValueItem } from '../common/PigModels';
import {
  COLOR_AMBER, COLOR_AMBER_BG, COLOR_BG, COLOR_BORDER, COLOR_BRAND, COLOR_BRAND_LIGHT,
  COLOR_CARD, COLOR_GREEN, COLOR_GREEN_BG, COLOR_INK, COLOR_RED, COLOR_RED_BG, COLOR_SUB
} from './Theme';

@Component
export struct ApprovalView {
  @Prop isWide: boolean = false;
  @State approvals: ApprovalItem[] = [];
  @State inbox: InboxItem[] = [];
  @State loading: boolean = false;
  @State busyAction: boolean = false;
  @State bannerText: string = '';
  @State bannerIsError: boolean = false;
  @State phoneTab: number = 0; // 手机端 0=审批 1=通知

  aboutToAppear(): void {
    this.refreshAll();
  }

  private async refreshAll(): Promise<void> {
    this.loading = true;
    try {
      this.approvals = await api.getApprovals();
      this.inbox = await api.getInbox();
    } catch (e) {
      this.bannerText = errText(e as Object);
      this.bannerIsError = true;
    } finally {
      this.loading = false;
    }
  }

  private async refreshApprovalsQuiet(): Promise<void> {
    try {
      this.approvals = await api.getApprovals();
    } catch (e) {
      // 静默刷新失败忽略
    }
  }

  private async resolve(item: ApprovalItem, decision: string): Promise<void> {
    if (this.busyAction || item.taskId.length === 0) {
      return;
    }
    this.busyAction = true;
    try {
      const msg = await api.resolveApproval(item.taskId, decision);
      this.bannerText = msg;
      this.bannerIsError = false;
      await this.refreshAll();
    } catch (e) {
      this.bannerText = errText(e as Object);
      this.bannerIsError = true;
    } finally {
      this.busyAction = false;
    }
  }

  private async createDemoApproval(): Promise<void> {
    if (this.busyAction) {
      return;
    }
    this.busyAction = true;
    try {
      // 使用通用底层入口触发后端演示审批任务（ui-api.ts 已提供该路由）
      const okMsg = await this.callDemoEndpoint();
      this.bannerText = okMsg;
      this.bannerIsError = false;
      this.phoneTab = 0;
      await this.refreshAll();
    } catch (e) {
      this.bannerText = errText(e as Object);
      this.bannerIsError = true;
    } finally {
      this.busyAction = false;
    }
  }

  private async callDemoEndpoint(): Promise<string> {
    // 通过 api 内部通用请求发起 POST /v1/ui/demo-approval-task
    const res = await api.requestRawPost('/v1/ui/demo-approval-task', {});
    return res.ok ? '已生成一条演示审批请求，可直接测试下方按钮' : '演示任务已提交';
  }

  private async markRead(item: InboxItem): Promise<void> {
    try {
      await api.markInboxRead(item.notificationId, false);
      await this.refreshInboxOnly();
    } catch (e) {
      this.bannerText = errText(e as Object);
      this.bannerIsError = true;
    }
  }

  private async markAllRead(): Promise<void> {
    try {
      await api.markInboxRead('', true);
      await this.refreshInboxOnly();
    } catch (e) {
      this.bannerText = errText(e as Object);
      this.bannerIsError = true;
    }
  }

  private async refreshInboxOnly(): Promise<void> {
    try {
      this.inbox = await api.getInbox();
    } catch (e) {
      // ignore
    }
  }

  private unreadCount(): number {
    let n = 0;
    for (let i = 0; i < this.inbox.length; i++) {
      if (!this.inbox[i].read) {
        n++;
      }
    }
    return n;
  }

  @Builder
  ApprovalCard(item: ApprovalItem) {
    Column() {
      Row() {
        Text('待审批')
          .fontSize(11)
          .fontColor(COLOR_AMBER)
          .backgroundColor(COLOR_AMBER_BG)
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .borderRadius(6)
        Text(item.createdAt)
          .fontSize(11)
          .fontColor(COLOR_SUB)
          .margin({ left: 10 })
      }
      .width('100%')

      Text(item.goal)
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor(COLOR_INK)
        .lineHeight(21)
        .width('100%')
        .margin({ top: 8 })
      if (item.capabilityId.length > 0) {
        Text('能力：' + item.capabilityId)
          .fontSize(12)
          .fontColor(COLOR_SUB)
          .width('100%')
          .margin({ top: 4 })
      }

      if (item.paramsSummary.length > 0 && !(item.paramsSummary.length === 1 && item.paramsSummary[0].value === '暂无详细字段')) {
        Column() {
          ForEach(item.paramsSummary, (kv: KeyValueItem) => {
            Row() {
              Text(kv.key)
                .fontSize(11)
                .fontColor(COLOR_SUB)
                .width('34%')
              Text(kv.value)
                .fontSize(11)
                .fontColor(COLOR_INK)
                .layoutWeight(1)
                .maxLines(2)
            }
            .width('100%')
            .margin({ top: 2 })
          }, (kv: KeyValueItem, idx: number) => `${item.taskId}_${idx}`)
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
        .padding(8)
        .backgroundColor('#FAF8F5')
        .borderRadius(8)
        .margin({ top: 8 })
      }

      Row({ space: 8 }) {
        Button('批准一次')
          .layoutWeight(1)
          .height(40)
          .fontSize(13)
          .backgroundColor(COLOR_BRAND)
          .fontColor('#FFFFFF')
          .enabled(!this.busyAction)
          .onClick(() => {
            this.resolve(item, 'approve_once');
          })
        Button('批准会话')
          .layoutWeight(1)
          .height(40)
          .fontSize(13)
          .backgroundColor(COLOR_GREEN_BG)
          .fontColor(COLOR_GREEN)
          .enabled(!this.busyAction)
          .onClick(() => {
            this.resolve(item, 'approve_task');
          })
        Button('拒绝')
          .layoutWeight(1)
          .height(40)
          .fontSize(13)
          .backgroundColor(COLOR_RED_BG)
          .fontColor(COLOR_RED)
          .enabled(!this.busyAction)
          .onClick(() => {
            this.resolve(item, 'deny');
          })
      }
      .width('100%')
      .margin({ top: 12 })
    }
    .alignItems(HorizontalAlign.Start)
    .padding(14)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: COLOR_BORDER })
  }

  @Builder
  ApprovalsPane() {
    Column() {
      Row() {
        Text(`审批请求 (${this.approvals.length})`)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
        Text('生成演示')
          .fontSize(12)
          .fontColor(COLOR_BRAND)
          .padding(6)
          .onClick(() => {
            this.createDemoApproval();
          })
        Text('刷新')
          .fontSize(12)
          .fontColor(COLOR_SUB)
          .padding(6)
          .margin({ left: 6 })
          .onClick(() => {
            this.refreshAll();
          })
      }
      .width('100%')
      .margin({ bottom: 8 })

      List({ space: 10 }) {
        if (this.approvals.length === 0) {
          ListItem() {
            Text(this.loading ? '正在加载审批请求…' : '当前没有待审批请求。\n可点击右上角「生成演示」体验审批流。')
              .fontSize(13)
              .fontColor(COLOR_SUB)
              .lineHeight(22)
              .width('100%')
              .padding(20)
              .textAlign(TextAlign.Center)
              .backgroundColor(COLOR_CARD)
              .borderRadius(14)
          }
        }
        ForEach(this.approvals, (item: ApprovalItem) => {
          ListItem() {
            this.ApprovalCard(item)
          }
        }, (item: ApprovalItem) => item.taskId)
      }
      .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 14, right: 14, top: 10, bottom: 8 })
  }

  @Builder
  InboxPane() {
    Column() {
      Row() {
        Text(`通知消息 (${this.unreadCount()} 未读)`)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
        Text('全部标已读')
          .fontSize(12)
          .fontColor(COLOR_BRAND)
          .padding(6)
          .onClick(() => {
            this.markAllRead();
          })
        Text('刷新')
          .fontSize(12)
          .fontColor(COLOR_SUB)
          .padding(6)
          .margin({ left: 6 })
          .onClick(() => {
            this.refreshInboxOnly();
          })
      }
      .width('100%')
      .margin({ bottom: 8 })

      List({ space: 10 }) {
        if (this.inbox.length === 0) {
          ListItem() {
            Text(this.loading ? '正在加载通知…' : '收件箱暂无通知')
              .fontSize(13)
              .fontColor(COLOR_SUB)
              .width('100%')
              .padding(20)
              .textAlign(TextAlign.Center)
              .backgroundColor(COLOR_CARD)
              .borderRadius(14)
          }
        }
        ForEach(this.inbox, (item: InboxItem) => {
          ListItem() {
            Column() {
              Row() {
                if (!item.read) {
                  Text('●')
                    .fontSize(10)
                    .fontColor(COLOR_BRAND)
                    .margin({ right: 6 })
                }
                Text(item.title)
                  .fontSize(14)
                  .fontWeight(item.read ? FontWeight.Normal : FontWeight.Bold)
                  .fontColor(COLOR_INK)
                  .layoutWeight(1)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                if (!item.read) {
                  Text('标已读')
                    .fontSize(12)
                    .fontColor(COLOR_BRAND)
                    .padding(4)
                    .onClick(() => {
                      this.markRead(item);
                    })
                }
              }
              .width('100%')
              if (item.body.length > 0) {
                Text(item.body)
                  .fontSize(12)
                  .fontColor(COLOR_SUB)
                  .lineHeight(19)
                  .width('100%')
                  .margin({ top: 6 })
              }
              Text(`${item.category} · ${item.createdAt}`)
                .fontSize(10)
                .fontColor(COLOR_SUB)
                .width('100%')
                .margin({ top: 6 })
            }
            .alignItems(HorizontalAlign.Start)
            .padding(12)
            .backgroundColor(item.read ? COLOR_CARD : '#FFFBFC')
            .borderRadius(12)
            .border({ width: 1, color: item.read ? COLOR_BORDER : COLOR_BRAND_LIGHT })
          }
        }, (item: InboxItem) => item.notificationId)
      }
      .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 14, right: 14, top: 10, bottom: 8 })
  }

  build() {
    Column() {
      Column() {
        Text('审批与消息中心')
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
              .padding(8)
              .borderRadius(8)
              .layoutWeight(1)
            Text('×')
              .fontSize(16)
              .fontColor(COLOR_SUB)
              .padding({ left: 8, right: 12 })
              .onClick(() => {
                this.bannerText = '';
              })
          }
          .width('100%')
          .padding({ left: 12, right: 4, bottom: 6 })
        }
        if (!this.isWide) {
          Row({ space: 10 }) {
            Button(`审批 (${this.approvals.length})`)
              .layoutWeight(1)
              .height(40)
              .fontSize(14)
              .backgroundColor(this.phoneTab === 0 ? COLOR_BRAND : COLOR_CARD)
              .fontColor(this.phoneTab === 0 ? '#FFFFFF' : COLOR_INK)
              .onClick(() => {
                this.phoneTab = 0;
              })
            Button(`通知 (${this.unreadCount()})`)
              .layoutWeight(1)
              .height(40)
              .fontSize(14)
              .backgroundColor(this.phoneTab === 1 ? COLOR_BRAND : COLOR_CARD)
              .fontColor(this.phoneTab === 1 ? '#FFFFFF' : COLOR_INK)
              .onClick(() => {
                this.phoneTab = 1;
              })
          }
          .padding({ left: 14, right: 14, top: 2, bottom: 4 })
        }
      }
      .width('100%')

      if (this.isWide) {
        Row() {
          Column() {
            this.ApprovalsPane()
          }
          .layoutWeight(1)
          .height('100%')
          .border({ width: { right: 1 }, color: COLOR_BORDER })

          Column() {
            this.InboxPane()
          }
          .layoutWeight(1)
          .height('100%')
        }
        .layoutWeight(1)
        .width('100%')
      } else {
        Column() {
          if (this.phoneTab === 0) {
            this.ApprovalsPane()
          } else {
            this.InboxPane()
          }
        }
        .layoutWeight(1)
        .width('100%')
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(COLOR_BG)
  }
}
