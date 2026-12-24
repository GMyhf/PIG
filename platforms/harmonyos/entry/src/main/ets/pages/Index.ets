import { common } from '@kit.AbilityKit';
import { session } from '../common/PigApi';
import { ChatView } from '../views/ChatView';
import { BridgeView } from '../views/BridgeView';
import { ApprovalView } from '../views/ApprovalView';
import { EcoCoreView } from '../views/EcoCoreView';
import { DeviceView } from '../views/DeviceView';
import { COLOR_BG, COLOR_BORDER, COLOR_BRAND, COLOR_BRAND_LIGHT, COLOR_CARD, COLOR_GREEN, COLOR_INK, COLOR_SUB } from '../views/Theme';

const NAV_TITLES: string[] = ['对话', '场景桥接', '审批消息', '生态Core', '设备'];

@Entry
@Component
struct Index {
  @State currentTab: number = 0;
  @State isWide: boolean = false;
  @State baseUrlInput: string = session.baseUrl;
  @State hasToken: boolean = false;
  @State scopeItems: string[] = [];

  private getCtx(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  aboutToAppear(): void {
    session.initFromStore(this.getCtx());
    this.baseUrlInput = session.baseUrl;
    this.hasToken = session.token.length > 0;
    this.scopeItems = session.scopes;
  }

  private tabIcon(index: number): Resource {
    switch (index) {
      case 0:
        return $r('app.media.ic_chat');
      case 1:
        return $r('app.media.ic_bridge');
      case 2:
        return $r('app.media.ic_approval');
      case 3:
        return $r('app.media.ic_core');
      default:
        return $r('app.media.ic_device');
    }
  }

  @Builder
  PhoneTabBar(index: number) {
    Column() {
      Image(this.tabIcon(index))
        .width(23)
        .height(23)
        .opacity(this.currentTab === index ? 1 : 0.55)
      Text(NAV_TITLES[index])
        .fontSize(11)
        .fontWeight(this.currentTab === index ? FontWeight.Bold : FontWeight.Normal)
        .fontColor(this.currentTab === index ? COLOR_BRAND : COLOR_SUB)
        .margin({ top: 3 })
    }
    .width('100%')
    .height(60)
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .padding({ top: 6, bottom: 4 })
  }

  @Builder
  SidebarItem(index: number) {
    Row({ space: 12 }) {
      Image(this.tabIcon(index))
        .width(22)
        .height(22)
        .opacity(this.currentTab === index ? 1 : 0.55)
      Text(NAV_TITLES[index])
        .fontSize(15)
        .fontWeight(this.currentTab === index ? FontWeight.Bold : FontWeight.Medium)
        .fontColor(this.currentTab === index ? COLOR_BRAND : COLOR_INK)
    }
    .width('100%')
    .height(50)
    .padding({ left: 18, right: 14 })
    .backgroundColor(this.currentTab === index ? COLOR_BRAND_LIGHT : '#FFFFFF00')
    .borderRadius(12)
    .margin({ bottom: 8 })
    .onClick(() => {
      this.currentTab = index;
    })
  }

  @Builder
  SidebarPane() {
    Column() {
      Row({ space: 10 }) {
        Image($r('app.media.app_icon'))
          .width(46)
          .height(46)
          .borderRadius(23)
        Column() {
          Text('PIG 猪伙伴')
            .fontSize(19)
            .fontWeight(FontWeight.Bold)
            .fontColor(COLOR_INK)
          Text('手机 · 平板自适应')
            .fontSize(11)
            .fontColor(COLOR_SUB)
        }
        .alignItems(HorizontalAlign.Start)
      }
      .width('100%')
      .padding({ left: 18, right: 12, top: 22, bottom: 16 })

      Row({ space: 6 }) {
        Text(this.hasToken ? '已配对' : '未配对')
          .fontSize(10)
          .fontColor(this.hasToken ? COLOR_GREEN : COLOR_SUB)
          .backgroundColor(this.hasToken ? '#E5F5EC' : '#F2F0EE')
          .padding({ left: 6, right: 6, top: 2, bottom: 2 })
          .borderRadius(6)
        Text(this.baseUrlInput)
          .fontSize(10)
          .fontColor(COLOR_SUB)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .padding({ left: 16, right: 12, bottom: 16 })

      this.SidebarItem(0)
      this.SidebarItem(1)
      this.SidebarItem(2)
      this.SidebarItem(3)
      this.SidebarItem(4)

      Blank()

      Column() {
        Text('HarmonyOS ArkTS 原生客户端')
          .fontSize(11)
          .fontColor(COLOR_SUB)
          .width('100%')
        Text('bundleName: com.pig.companion')
          .fontSize(10)
          .fontColor(COLOR_SUB)
          .width('100%')
          .margin({ top: 3 })
      }
      .padding({ left: 16, right: 12, bottom: 22 })
    }
    .width(232)
    .height('100%')
    .backgroundColor(COLOR_CARD)
    .border({ width: { right: 1 }, color: COLOR_BORDER })
  }

  @Builder
  TabletContent() {
    Column() {
      if (this.currentTab === 0) {
        ChatView()
      } else if (this.currentTab === 1) {
        BridgeView({ isWide: true })
      } else if (this.currentTab === 2) {
        ApprovalView({ isWide: true })
      } else if (this.currentTab === 3) {
        EcoCoreView({ isWide: true })
      } else {
        DeviceView({
          isWide: true,
          baseUrlInput: $baseUrlInput,
          hasToken: $hasToken,
          scopeItems: $scopeItems
        })
      }
    }
    .layoutWeight(1)
    .height('100%')
  }

  build() {
    Column() {
      if (this.isWide) {
        Row() {
          this.SidebarPane()
          this.TabletContent()
        }
        .width('100%')
        .height('100%')
      } else {
        Tabs({ barPosition: BarPosition.End, index: this.currentTab }) {
          TabContent() {
            ChatView()
          }
          .tabBar(this.PhoneTabBar(0))

          TabContent() {
            BridgeView({ isWide: false })
          }
          .tabBar(this.PhoneTabBar(1))

          TabContent() {
            ApprovalView({ isWide: false })
          }
          .tabBar(this.PhoneTabBar(2))

          TabContent() {
            EcoCoreView({ isWide: false })
          }
          .tabBar(this.PhoneTabBar(3))

          TabContent() {
            DeviceView({
              isWide: false,
              baseUrlInput: $baseUrlInput,
              hasToken: $hasToken,
              scopeItems: $scopeItems
            })
          }
          .tabBar(this.PhoneTabBar(4))
        }
        .barHeight(60)
        .barMode(BarMode.Fixed)
        .animationDuration(180)
        .onChange((idx: number) => {
          this.currentTab = idx;
        })
        .width('100%')
        .height('100%')
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(COLOR_BG)
    .onAreaChange((oldArea, newArea) => {
      const w = Number(newArea.width);
      if (w > 0) {
        const nextWide = w >= 600;
        if (nextWide !== this.isWide) {
          this.isWide = nextWide;
        }
      }
    })
  }
}
