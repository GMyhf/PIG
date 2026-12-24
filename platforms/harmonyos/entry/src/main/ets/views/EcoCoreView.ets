import { api, errText } from '../common/PigApi';
import {
  CoreItem, KeyValueItem, PluginCapabilityItem, PluginItem, summarizeFields
} from '../common/PigModels';
import {
  COLOR_AMBER, COLOR_AMBER_BG, COLOR_BG, COLOR_BORDER, COLOR_BRAND, COLOR_BRAND_LIGHT,
  COLOR_CARD, COLOR_GREEN, COLOR_GREEN_BG, COLOR_INK, COLOR_RED, COLOR_SUB
} from './Theme';

function copyPlugin(p: PluginItem, busy: boolean): PluginItem {
  const copy: PluginItem = {
    pluginId: p.pluginId,
    name: p.name,
    version: p.version,
    description: p.description,
    installed: p.installed,
    enabled: p.enabled,
    activeVersion: p.activeVersion,
    capabilities: p.capabilities,
    busy: busy
  };
  return copy;
}

function copyCore(c: CoreItem, expanded: boolean, loadingDetail: boolean, details: KeyValueItem[]): CoreItem {
  const copy: CoreItem = {
    name: c.name,
    coreKey: c.coreKey,
    entry: c.entry,
    packageName: c.packageName,
    instantiated: c.instantiated,
    status: c.status,
    note: c.note,
    deliveryClass: c.deliveryClass,
    expanded: expanded,
    loadingDetail: loadingDetail,
    details: details
  };
  return copy;
}

@Component
export struct EcoCoreView {
  @Prop isWide: boolean = false;
  @State subTab: number = 0; // 0 = 官方插件, 1 = Core 状态
  @State plugins: PluginItem[] = [];
  @State loadingPlugins: boolean = false;
  @State pluginTip: string = '';
  @State cores: CoreItem[] = [];
  @State loadingCores: boolean = false;
  @State coreTip: string = '';
  @State coresLoaded: boolean = false;

  aboutToAppear(): void {
    this.loadPlugins();
  }

  private async loadPlugins(): Promise<void> {
    this.loadingPlugins = true;
    try {
      this.plugins = await api.getPlugins();
      this.pluginTip = '';
    } catch (e) {
      this.pluginTip = errText(e as Object);
    } finally {
      this.loadingPlugins = false;
    }
  }

  private async loadCores(): Promise<void> {
    this.loadingCores = true;
    try {
      this.cores = await api.getCores();
      this.coresLoaded = true;
      this.coreTip = '';
    } catch (e) {
      this.coreTip = errText(e as Object);
    } finally {
      this.loadingCores = false;
    }
  }

  private async togglePlugin(item: PluginItem): Promise<void> {
    if (item.busy) {
      return;
    }
    const next: PluginItem[] = [];
    for (let i = 0; i < this.plugins.length; i++) {
      next.push(this.plugins[i].pluginId === item.pluginId ? copyPlugin(item, true) : this.plugins[i]);
    }
    this.plugins = next;
    try {
      const msg = await api.setPluginEnabled(item.pluginId, !item.enabled);
      this.pluginTip = `${item.name}：${msg}`;
      await this.loadPlugins();
    } catch (e) {
      this.pluginTip = `操作失败：${errText(e as Object)}`;
      this.plugins = next.map((p: PluginItem) => p.pluginId === item.pluginId ? copyPlugin(p, false) : p);
    }
  }

  private async toggleCore(c: CoreItem, index: number): Promise<void> {
    const expand = !c.expanded;
    const next: CoreItem[] = this.cores.slice();
    next[index] = copyCore(c, expand, expand && c.details.length === 0, c.details);
    this.cores = next;
    if (expand && c.details.length === 0) {
      try {
        const data = await api.inspectCore(c.coreKey);
        const summary = summarizeFields(data, 20, 180);
        const updated: CoreItem[] = this.cores.slice();
        for (let i = 0; i < updated.length; i++) {
          if (updated[i].coreKey === c.coreKey) {
            updated[i] = copyCore(updated[i], true, false, summary);
          }
        }
        this.cores = updated;
      } catch (e) {
        const errRow: KeyValueItem = { key: '读取失败', value: errText(e as Object) };
        const updated: CoreItem[] = this.cores.slice();
        for (let i = 0; i < updated.length; i++) {
          if (updated[i].coreKey === c.coreKey) {
            updated[i] = copyCore(updated[i], true, false, [errRow]);
          }
        }
        this.cores = updated;
      }
    }
  }

  @Builder
  PluginCard(item: PluginItem) {
    Column() {
      Row() {
        Text(item.name)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(item.enabled ? '已启用' : '未启用')
          .fontSize(11)
          .fontColor(item.enabled ? COLOR_GREEN : COLOR_SUB)
          .backgroundColor(item.enabled ? COLOR_GREEN_BG : '#F2F0EE')
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .borderRadius(8)
      }
      .width('100%')

      Text(`版本 ${item.version}${item.activeVersion.length > 0 ? ' · 激活 ' + item.activeVersion : ''} · ${item.pluginId}`)
        .fontSize(11)
        .fontColor(COLOR_SUB)
        .width('100%')
        .margin({ top: 4 })

      if (item.description.length > 0) {
        Text(item.description)
          .fontSize(13)
          .fontColor(COLOR_INK)
          .lineHeight(19)
          .width('100%')
          .margin({ top: 8 })
      }

      if (item.capabilities.length > 0) {
        Column() {
          ForEach(item.capabilities.slice(0, 5), (cap: PluginCapabilityItem) => {
            Row({ space: 6 }) {
              Text(cap.riskClass)
                .fontSize(10)
                .fontColor(cap.riskClass === 'read_only' ? COLOR_GREEN : COLOR_AMBER)
                .backgroundColor(cap.riskClass === 'read_only' ? COLOR_GREEN_BG : COLOR_AMBER_BG)
                .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                .borderRadius(4)
              Text(cap.capabilityId)
                .fontSize(12)
                .fontColor(COLOR_INK)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            .margin({ top: 4 })
          }, (cap: PluginCapabilityItem, idx: number) => `${item.pluginId}_c${idx}`)
          if (item.capabilities.length > 5) {
            Text(`等 ${item.capabilities.length} 项能力`)
              .fontSize(11)
              .fontColor(COLOR_SUB)
              .margin({ top: 4 })
          }
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
        .margin({ top: 8 })
      }

      Row() {
        Blank().layoutWeight(1)
        Button(item.busy ? '处理中…' : (item.enabled ? '停用插件' : '启用插件'))
          .height(38)
          .fontSize(13)
          .padding({ left: 20, right: 20 })
          .backgroundColor(item.enabled ? '#F3F1EF' : COLOR_BRAND)
          .fontColor(item.enabled ? COLOR_INK : '#FFFFFF')
          .enabled(!item.busy)
          .onClick(() => {
            this.togglePlugin(item);
          })
      }
      .width('100%')
      .margin({ top: 10 })
    }
    .alignItems(HorizontalAlign.Start)
    .padding(14)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: COLOR_BORDER })
  }

  @Builder
  CoreCard(item: CoreItem, idx: number) {
    Column() {
      Row({ space: 8 }) {
        Text('●')
          .fontSize(12)
          .fontColor(item.instantiated ? COLOR_GREEN : COLOR_AMBER)
        Text(item.name)
          .fontSize(15)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(item.status)
          .fontSize(11)
          .fontColor(item.status === 'active' ? COLOR_GREEN : COLOR_SUB)
      }
      .width('100%')

      Text(`${item.entry}  ·  ${item.packageName}`)
        .fontSize(11)
        .fontColor(COLOR_SUB)
        .width('100%')
        .margin({ top: 4 })
      if (item.note.length > 0) {
        Text(item.note)
          .fontSize(12)
          .fontColor(COLOR_INK)
          .lineHeight(18)
          .width('100%')
          .margin({ top: 6 })
      }

      Row() {
        Text(item.expanded ? '收起内部状态 ▲' : '点击展开内部状态 ▼')
          .fontSize(12)
          .fontColor(COLOR_BRAND)
          .layoutWeight(1)
      }
      .width('100%')
      .margin({ top: 8 })

      if (item.expanded) {
        Column() {
          if (item.loadingDetail) {
            Text('正在读取 Core 内部状态…')
              .fontSize(12)
              .fontColor(COLOR_SUB)
              .padding(6)
          }
          ForEach(item.details, (kv: KeyValueItem, kIdx: number) => {
            Row() {
              Text(kv.key)
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(COLOR_SUB)
                .width('32%')
              Text(kv.value)
                .fontSize(12)
                .fontColor(COLOR_INK)
                .layoutWeight(1)
                .lineHeight(18)
            }
            .width('100%')
            .alignItems(VerticalAlign.Top)
            .margin({ top: 5 })
          }, (kv: KeyValueItem, kIdx: number) => `${item.coreKey}_${kIdx}_${kv.key}`)
        }
        .alignItems(HorizontalAlign.Start)
        .width('100%')
        .padding(10)
        .backgroundColor('#F8F6F3')
        .borderRadius(10)
        .margin({ top: 8 })
      }
    }
    .alignItems(HorizontalAlign.Start)
    .padding(14)
    .backgroundColor(COLOR_CARD)
    .borderRadius(14)
    .border({ width: 1, color: item.expanded ? COLOR_BRAND : COLOR_BORDER })
    .onClick(() => {
      this.toggleCore(item, idx);
    })
  }

  @Builder
  PluginsPane() {
    Column() {
      Row() {
        Text(`官方插件生态 (${this.plugins.length})`)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
        Button(this.loadingPlugins ? '加载中' : '刷新')
          .height(34)
          .fontSize(12)
          .backgroundColor(COLOR_BRAND_LIGHT)
          .fontColor(COLOR_BRAND)
          .enabled(!this.loadingPlugins)
          .onClick(() => {
            this.loadPlugins();
          })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 10, bottom: 8 })

      if (this.pluginTip.length > 0) {
        Text(this.pluginTip)
          .fontSize(12)
          .fontColor(COLOR_SUB)
          .width('100%')
          .padding(10)
          .backgroundColor('#EFECE8')
          .borderRadius(8)
          .margin({ left: 16, right: 16, bottom: 8 })
      }

      List({ space: 10 }) {
        if (this.plugins.length === 0) {
          ListItem() {
            Text(this.loadingPlugins ? '正在读取官方插件目录…' : (this.pluginTip.length > 0 ? '插件目录暂不可用' : '暂无可展示插件'))
              .fontSize(13)
              .fontColor(COLOR_SUB)
              .width('100%')
              .padding(20)
              .textAlign(TextAlign.Center)
          }
        }
        ForEach(this.plugins, (item: PluginItem) => {
          ListItem() {
            this.PluginCard(item)
          }
        }, (item: PluginItem) => item.pluginId)
      }
      .layoutWeight(1)
      .padding({ left: 16, right: 16 })
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  CoresPane() {
    Column() {
      Row() {
        Text(`官方 Core 状态 (${this.cores.length})`)
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
        Button(this.loadingCores ? '加载中' : '刷新')
          .height(34)
          .fontSize(12)
          .backgroundColor(COLOR_BRAND_LIGHT)
          .fontColor(COLOR_BRAND)
          .enabled(!this.loadingCores)
          .onClick(() => {
            this.loadCores();
          })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 10, bottom: 8 })

      if (this.coreTip.length > 0) {
        Text(this.coreTip)
          .fontSize(12)
          .fontColor(COLOR_RED)
          .width('100%')
          .padding(10)
          .backgroundColor('#FCE8E8')
          .borderRadius(8)
          .margin({ left: 16, right: 16, bottom: 8 })
      }

      List({ space: 10 }) {
        ForEach(this.cores, (item: CoreItem, idx: number) => {
          ListItem() {
            this.CoreCard(item, idx)
          }
        }, (item: CoreItem) => `${item.entry}_${item.name}`)
      }
      .layoutWeight(1)
      .padding({ left: 16, right: 16 })
    }
    .width('100%')
    .height('100%')
  }

  build() {
    Column() {
      Column() {
        Text('生态与 Core')
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .width('100%')
          .padding({ left: 16, right: 16, top: 14, bottom: 8 })
        Row({ space: 10 }) {
          Button('官方插件')
            .layoutWeight(1)
            .height(40)
            .fontSize(14)
            .backgroundColor(this.subTab === 0 ? COLOR_BRAND : COLOR_CARD)
            .fontColor(this.subTab === 0 ? '#FFFFFF' : COLOR_INK)
            .onClick(() => {
              this.subTab = 0;
            })
          Button('Core 状态')
            .layoutWeight(1)
            .height(40)
            .fontSize(14)
            .backgroundColor(this.subTab === 1 ? COLOR_BRAND : COLOR_CARD)
            .fontColor(this.subTab === 1 ? '#FFFFFF' : COLOR_INK)
            .onClick(() => {
              this.subTab = 1;
              if (!this.coresLoaded && !this.loadingCores) {
                this.loadCores();
              }
            })
        }
        .padding({ left: 16, right: 16, bottom: 6 })
      }
      .width('100%')

      Column() {
        if (this.subTab === 0) {
          this.PluginsPane()
        } else {
          this.CoresPane()
        }
      }
      .layoutWeight(1)
      .width('100%')
    }
    .width('100%')
    .height('100%')
    .backgroundColor(COLOR_BG)
  }
}
