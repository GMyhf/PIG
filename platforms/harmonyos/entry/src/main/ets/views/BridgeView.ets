import { api, errText } from '../common/PigApi';
import { BridgePlanItem, BridgeResultItem, BridgeStepItem, ScenarioItem, formatBridgeModeLabel, formatBridgeStatus, formatReadinessLabel } from '../common/PigModels';
import {
  COLOR_AMBER, COLOR_AMBER_BG, COLOR_BG, COLOR_BORDER, COLOR_BRAND, COLOR_BRAND_LIGHT,
  COLOR_CARD, COLOR_GREEN, COLOR_GREEN_BG, COLOR_INPUT_BG, COLOR_INK, COLOR_RED, COLOR_SUB
} from './Theme';

function emptyPlan(): BridgePlanItem {
  return {
    scenarioId: 0,
    title: '',
    canAutoBridge: false,
    bridgeReadiness: '',
    rationale: '',
    plannedStepCount: 0,
    plannedStepTitles: [],
    bindingSummary: []
  };
}

function emptyResult(): BridgeResultItem {
  return {
    ok: false,
    runId: '',
    scenarioId: 0,
    bridgeMode: '',
    status: '',
    summary: '',
    steps: [],
    missingExternalParams: []
  };
}

@Component
export struct BridgeView {
  @Prop isWide: boolean = false;
  @State scenarios: ScenarioItem[] = [];
  @State categories: string[] = ['全部'];
  @State categoryFilter: string = '全部';
  @State loading: boolean = false;
  @State errorTip: string = '';
  @State selectedId: number = -1;
  @State selectedTitle: string = '';
  @State plan: BridgePlanItem = emptyPlan();
  @State hasPlan: boolean = false;
  @State loadingPlan: boolean = false;
  @State bridgeInputText: string = '';
  @State running: boolean = false;
  @State result: BridgeResultItem = emptyResult();
  @State hasResult: boolean = false;

  aboutToAppear(): void {
    this.loadCatalog();
  }

  private async loadCatalog(): Promise<void> {
    this.loading = true;
    this.errorTip = '';
    try {
      const list = await api.getScenarios();
      this.scenarios = list;
      const cats: string[] = ['全部'];
      for (let i = 0; i < list.length; i++) {
        const c = list[i].category;
        if (c.length > 0 && cats.indexOf(c) < 0) {
          cats.push(c);
        }
      }
      this.categories = cats;
    } catch (e) {
      this.errorTip = errText(e as Object);
    } finally {
      this.loading = false;
    }
  }

  private filteredScenarios(): ScenarioItem[] {
    if (this.categoryFilter === '全部') {
      return this.scenarios;
    }
    return this.scenarios.filter((s: ScenarioItem) => s.category === this.categoryFilter);
  }

  private async openScenario(item: ScenarioItem): Promise<void> {
    this.selectedId = item.scenarioId;
    this.selectedTitle = item.title;
    this.loadingPlan = true;
    this.hasPlan = false;
    this.hasResult = false;
    this.errorTip = '';
    try {
      this.plan = await api.getBridgePlan(item.scenarioId);
      this.hasPlan = true;
    } catch (e) {
      this.errorTip = errText(e as Object);
    } finally {
      this.loadingPlan = false;
    }
  }

  private async runBridge(): Promise<void> {
    if (this.running || this.selectedId < 0) {
      return;
    }
    this.running = true;
    this.errorTip = '';
    try {
      this.result = await api.runBridge(this.selectedId, this.bridgeInputText.trim());
      this.hasResult = true;
    } catch (e) {
      this.errorTip = '桥接执行失败：' + errText(e as Object);
    } finally {
      this.running = false;
    }
  }

  @Builder
  ScenarioCard(item: ScenarioItem) {
    Column() {
      Row() {
        Text(`#${item.scenarioId}`)
          .fontSize(12)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_BRAND)
          .backgroundColor(COLOR_BRAND_LIGHT)
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .borderRadius(8)
          .margin({ right: 8 })
        Text(item.title)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(item.category)
          .fontSize(11)
          .fontColor(COLOR_SUB)
      }
      .width('100%')

      Text(item.description)
        .fontSize(12)
        .fontColor(COLOR_SUB)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .lineHeight(18)
        .margin({ top: 6 })
        .width('100%')

      Row({ space: 8 }) {
        Progress({ value: item.readyPercent, total: 100, type: ProgressType.Linear })
          .layoutWeight(1)
          .height(6)
          .color(item.readyPercent >= 80 ? COLOR_GREEN : COLOR_BRAND)
        Text(`${item.readyPercent}% · ${formatBridgeStatus(item.bridgeStatus)}`)
          .fontSize(11)
          .fontColor(item.readyPercent >= 80 ? COLOR_GREEN : COLOR_AMBER)
      }
      .width('100%')
      .margin({ top: 8 })
    }
    .alignItems(HorizontalAlign.Start)
    .padding(12)
    .width('100%')
    .backgroundColor(this.selectedId === item.scenarioId ? COLOR_BRAND_LIGHT : COLOR_CARD)
    .borderRadius(12)
    .border({ width: 1, color: this.selectedId === item.scenarioId ? COLOR_BRAND : COLOR_BORDER })
    .onClick(() => {
      this.openScenario(item);
    })
  }

  @Builder
  CatalogPanel() {
    Column() {
      Row() {
        Column() {
          Text('场景桥接目录')
            .fontSize(22)
            .fontWeight(FontWeight.Bold)
            .fontColor(COLOR_INK)
          Text(`共 ${this.scenarios.length} 个生态场景，点击查看桥接绑定`)
            .fontSize(12)
            .fontColor(COLOR_SUB)
            .margin({ top: 4 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        Button(this.loading ? '加载中' : '刷新')
          .fontSize(13)
          .height(36)
          .backgroundColor(COLOR_BRAND_LIGHT)
          .fontColor(COLOR_BRAND)
          .enabled(!this.loading)
          .onClick(() => {
            this.loadCatalog();
          })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 14 })

      Scroll() {
        Row({ space: 8 }) {
          ForEach(this.categories, (cat: string) => {
            Text(cat)
              .fontSize(12)
              .fontColor(this.categoryFilter === cat ? '#FFFFFF' : COLOR_INK)
              .backgroundColor(this.categoryFilter === cat ? COLOR_BRAND : COLOR_CARD)
              .padding({ left: 12, right: 12, top: 6, bottom: 6 })
              .borderRadius(16)
              .onClick(() => {
                this.categoryFilter = cat;
              })
          }, (cat: string) => cat)
        }
        .padding({ left: 16, right: 16, top: 12, bottom: 8 })
      }
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)

      if (this.errorTip.length > 0 && this.selectedId < 0) {
        Text(this.errorTip)
          .fontSize(12)
          .fontColor(COLOR_RED)
          .backgroundColor('#FCE8E8')
          .padding(10)
          .borderRadius(10)
          .margin({ left: 16, right: 16, bottom: 8 })
      }

      List({ space: 10 }) {
        ForEach(this.filteredScenarios(), (item: ScenarioItem) => {
          ListItem() {
            this.ScenarioCard(item)
          }
        }, (item: ScenarioItem) => `${item.scenarioId}`)
      }
      .layoutWeight(1)
      .padding({ left: 16, right: 16 })
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  DetailPanel() {
    Column() {
      Row() {
        if (!this.isWide) {
          Button('← 返回')
            .fontSize(13)
            .height(34)
            .backgroundColor(COLOR_CARD)
            .fontColor(COLOR_INK)
            .margin({ right: 8 })
            .onClick(() => {
              this.selectedId = -1;
            })
        }
        Text(this.selectedTitle)
          .fontSize(19)
          .fontWeight(FontWeight.Bold)
          .fontColor(COLOR_INK)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 14, bottom: 8 })

      List({ space: 12 }) {
        if (this.loadingPlan) {
          ListItem() {
            Text('正在加载桥接计划与能力绑定…')
              .fontSize(13)
              .fontColor(COLOR_SUB)
              .padding(16)
              .width('100%')
          }
        }
        if (this.hasPlan) {
          ListItem() {
            Column() {
              Row({ space: 8 }) {
                Text(this.plan.canAutoBridge ? '可自主桥接' : '需补充参数')
                  .fontSize(12)
                  .fontColor(this.plan.canAutoBridge ? COLOR_GREEN : COLOR_AMBER)
                  .backgroundColor(this.plan.canAutoBridge ? COLOR_GREEN_BG : COLOR_AMBER_BG)
                  .padding({ left: 8, right: 8, top: 3, bottom: 3 })
                  .borderRadius(8)
                Text(`就绪度：${formatReadinessLabel(this.plan.bridgeReadiness)}`)
                  .fontSize(12)
                  .fontColor(COLOR_SUB)
              }
              .margin({ bottom: 8 })

              if (this.plan.rationale.length > 0) {
                Text(this.plan.rationale)
                  .fontSize(13)
                  .lineHeight(20)
                  .fontColor(COLOR_INK)
                  .width('100%')
                  .margin({ bottom: 10 })
              }

              Text(`规划步骤（${this.plan.plannedStepCount}）`)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(COLOR_INK)
                .width('100%')
              ForEach(this.plan.plannedStepTitles, (line: string, idx: number) => {
                Text(line)
                  .fontSize(12)
                  .fontColor(COLOR_INK)
                  .width('100%')
                  .margin({ top: 4 })
                  .lineHeight(18)
              }, (line: string, idx: number) => `${idx}_${line}`)

              if (this.plan.bindingSummary.length > 0) {
                Text('能力绑定')
                  .fontSize(14)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(COLOR_INK)
                  .width('100%')
                  .margin({ top: 12 })
                ForEach(this.plan.bindingSummary, (line: string, idx: number) => {
                  Text(line)
                    .fontSize(12)
                    .fontColor(COLOR_SUB)
                    .width('100%')
                    .margin({ top: 4 })
                    .lineHeight(18)
                }, (line: string, idx: number) => `b_${idx}`)
              }
            }
            .alignItems(HorizontalAlign.Start)
            .width('100%')
            .padding(14)
            .backgroundColor(COLOR_CARD)
            .borderRadius(14)
            .border({ width: 1, color: COLOR_BORDER })
          }
        }

        ListItem() {
          Column() {
            Text('桥接输入（可选补充说明）')
              .fontSize(13)
              .fontColor(COLOR_INK)
              .width('100%')
            TextArea({ text: this.bridgeInputText, placeholder: '例如：帮我整理本周笔记并生成摘要（留空则使用场景默认目标）' })
              .width('100%')
              .height(76)
              .fontSize(13)
              .backgroundColor(COLOR_INPUT_BG)
              .borderRadius(10)
              .margin({ top: 8 })
              .onChange((val: string) => {
                this.bridgeInputText = val;
              })
            Button(this.running ? '自主桥接执行中…' : '一键自主桥接')
              .width('100%')
              .height(46)
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor('#FFFFFF')
              .backgroundColor(this.running ? COLOR_BORDER : COLOR_BRAND)
              .margin({ top: 10 })
              .enabled(!this.running)
              .onClick(() => {
                this.runBridge();
              })
          }
          .alignItems(HorizontalAlign.Start)
          .width('100%')
          .padding(14)
          .backgroundColor(COLOR_CARD)
          .borderRadius(14)
          .border({ width: 1, color: COLOR_BORDER })
        }

        if (this.errorTip.length > 0 && this.selectedId >= 0) {
          ListItem() {
            Text(this.errorTip)
              .fontSize(12)
              .fontColor(COLOR_RED)
              .backgroundColor('#FCE8E8')
              .padding(12)
              .borderRadius(10)
              .width('100%')
          }
        }

        if (this.hasResult) {
          ListItem() {
            Column() {
              Row() {
                Text(formatBridgeModeLabel(this.result.bridgeMode))
                  .fontSize(12)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.result.bridgeMode === 'autonomous_full' ? COLOR_GREEN : COLOR_AMBER)
                  .backgroundColor(this.result.bridgeMode === 'autonomous_full' ? COLOR_GREEN_BG : COLOR_AMBER_BG)
                  .padding({ left: 8, right: 8, top: 4, bottom: 4 })
                  .borderRadius(8)
                Text(this.result.status)
                  .fontSize(12)
                  .fontColor(COLOR_SUB)
                  .margin({ left: 10 })
              }
              .width('100%')

              if (this.result.summary.length > 0) {
                Text(this.result.summary)
                  .fontSize(14)
                  .fontColor(COLOR_INK)
                  .lineHeight(21)
                  .width('100%')
                  .margin({ top: 10 })
              }
              if (this.result.missingExternalParams.length > 0) {
                Text('待补充外部参数：' + this.result.missingExternalParams.join('、'))
                  .fontSize(12)
                  .fontColor(COLOR_AMBER)
                  .width('100%')
                  .margin({ top: 8 })
              }

              Text(`执行步骤（${this.result.steps.length}）`)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(COLOR_INK)
                .width('100%')
                .margin({ top: 12, bottom: 4 })

              ForEach(this.result.steps, (step: BridgeStepItem) => {
                Column() {
                  Row() {
                    Text(step.title)
                      .fontSize(13)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(COLOR_INK)
                      .layoutWeight(1)
                    Text(step.status)
                      .fontSize(11)
                      .fontColor(step.status === 'succeeded' || step.status === 'completed' || step.status === 'ok' ? COLOR_GREEN : COLOR_SUB)
                  }
                  .width('100%')
                  Text(`${step.capabilityId}  ·  ${step.durationMs} ms${step.mockOrFixture ? '  ·  沙箱/夹具' : ''}`)
                    .fontSize(11)
                    .fontColor(COLOR_SUB)
                    .width('100%')
                    .margin({ top: 2 })
                  if (step.outputSummary.length > 0) {
                    Text(step.outputSummary)
                      .fontSize(11)
                      .fontColor(COLOR_SUB)
                      .lineHeight(16)
                      .width('100%')
                      .margin({ top: 4 })
                  }
                }
                .alignItems(HorizontalAlign.Start)
                .padding({ top: 8, bottom: 8 })
                .width('100%')
                .border({ width: { top: 1 }, color: COLOR_BORDER })
              }, (step: BridgeStepItem) => step.stepId)
            }
            .alignItems(HorizontalAlign.Start)
            .width('100%')
            .padding(14)
            .backgroundColor(COLOR_CARD)
            .borderRadius(14)
            .border({ width: 1, color: COLOR_BORDER })
          }
        }
      }
      .layoutWeight(1)
      .padding({ left: 16, right: 16, bottom: 12 })
    }
    .width('100%')
    .height('100%')
  }

  build() {
    Column() {
      if (this.isWide) {
        Row() {
          Column() {
            this.CatalogPanel()
          }
          .width('40%')
          .height('100%')
          .border({ width: { right: 1 }, color: COLOR_BORDER })

          Column() {
            if (this.selectedId >= 0) {
              this.DetailPanel()
            } else {
              Column() {
                Text('选择左侧任意场景查看桥接计划并一键执行')
                  .fontSize(15)
                  .fontColor(COLOR_SUB)
              }
              .width('100%')
              .height('100%')
              .justifyContent(FlexAlign.Center)
              .alignItems(HorizontalAlign.Center)
            }
          }
          .layoutWeight(1)
          .height('100%')
        }
        .width('100%')
        .layoutWeight(1)
      } else {
        if (this.selectedId >= 0) {
          this.DetailPanel()
        } else {
          this.CatalogPanel()
        }
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(COLOR_BG)
  }
}
