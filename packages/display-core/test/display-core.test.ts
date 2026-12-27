import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RoutineCore } from '@pig/routine-core';
import { DisplayCore, NotificationCardSchema } from '@pig/display-core';

const tmpDirs: string[] = [];
const closeables: Array<{ close: () => void }> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-display-test-'));
  tmpDirs.push(dir);
  return dir;
}

function track<T extends { close: () => void }>(c: T): T {
  closeables.push(c);
  return c;
}

afterEach(() => {
  while (closeables.length) {
    try {
      closeables.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length) {
    try {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('DisplayCore', () => {
  it('routes quiet-hours notifications to inbox only (with injected routine) and resumes popup afterwards', async () => {
    const dataDir = makeTmpDir();
    const routine = track(new RoutineCore({ dataDir, quietHours: { start: '23:00', end: '08:00' } }));
    const busEvents: any[] = [];
    const events = { publish: (e: any) => busEvents.push(e) };

    const d1 = track(new DisplayCore({ dataDir, routine, events, activeScreens: ['screen-1'] }));
    const quietNow = new Date('2026-12-24T23:45:00').getTime();
    const quietCard = await d1.sendNotification({
      title: '夜间普通提醒',
      body: '夜间只进收件箱',
      category: 'study',
      priority: 'normal',
      now: quietNow,
    });
    expect(quietCard.status).toBe('inbox_only');
    expect(quietCard.osNotification).toBe(false);
    expect(NotificationCardSchema.safeParse(quietCard).success).toBe(true);
    expect(d1.getUiEventLog(50).filter((e) => e.type === 'notification.popup').length).toBe(0);
    expect(busEvents.length).toBe(0);
    expect(d1.getInbox({ unreadOnly: true }).length).toBe(1);

    // Emergency during quiet hours pops up.
    const emergencyCard = await d1.sendNotification({
      title: '紧急告警',
      body: '安全告警',
      category: 'safety',
      urgency: 'emergency',
      priority: 'urgent',
      now: quietNow,
    });
    expect(emergencyCard.status).toBe('delivered_popup');
    expect(emergencyCard.osNotification).toBe(false);
    expect(emergencyCard.osNotificationRequested).toBe(true);
    expect(emergencyCard.deliveredChannel).toBe('ui_popup');
    expect(d1.getUiEventLog(50).filter((e) => e.type === 'notification.popup').length).toBe(1);
    expect(busEvents.some((e) => e.type === 'ai.pig.display.notification')).toBe(true);

    // Reopen DisplayCore on same dataDir to verify inbox persistence.
    d1.close();
    const d2 = track(new DisplayCore({ dataDir, routine, events, activeScreens: ['screen-1'] }));
    expect(d2.getInbox().length).toBe(2);
    expect(d2.getInbox({ unreadOnly: true }).some((n: any) => n.title === '夜间普通提醒')).toBe(true);

    // After quiet hours (daytime 10:00), normal notifications popup again.
    const dayNow = new Date('2026-12-25T10:00:00').getTime();
    const dayCard = await d2.sendNotification({
      title: '白天提醒',
      body: '正常弹窗',
      category: 'day',
      priority: 'normal',
      now: dayNow,
    });
    expect(dayCard.status).toBe('delivered_popup');
    expect(dayCard.osNotification).toBe(false);
    expect(dayCard.osNotificationRequested).toBe(true);
    expect(d2.getUiEventLog(50).filter((e) => e.type === 'notification.popup').length).toBe(2);
  });

  it('uses quietHours option fallback when no routine is injected', async () => {
    const dataDir = makeTmpDir();
    const d = track(new DisplayCore({ dataDir, quietHours: { start: '22:00', end: '07:00' } }));
    const at2330 = new Date('2026-12-24T23:30:00').getTime();
    const res = await d.sendNotification({ title: '静默', body: '静默测试', now: at2330 });
    expect(res.status).toBe('inbox_only');
    expect(res.osNotification).toBe(false);
    expect(d.getUiEventLog().some((e) => e.type === 'notification.popup')).toBe(false);
  });

  it('supports requestPermissionCard, actOnNotification, subscribeUi and pet commands', async () => {
    const dataDir = makeTmpDir();
    const d1 = track(new DisplayCore({ dataDir, activeScreens: ['main'] }));
    const received: any[] = [];
    const unsubscribe = d1.subscribeUi((e) => received.push(e));
    const handled: any[] = [];
    d1.registerActionHandler('permission_decision', (ctx) => {
      handled.push(ctx);
      return { resumed: true };
    });

    // Note: our permission card actionType is the decision string itself; also register per decision.
    d1.registerActionHandler('approve_once', (ctx) => {
      handled.push(ctx);
      return { resumed: true, decision: ctx.payload.decision };
    });

    const perm = await d1.requestPermissionCard({
      taskId: 'task_9',
      interruptId: 'int_9',
      capability: 'fs.write',
      target: 'D:/demo.txt',
      summary: '写入演示文件',
      riskFactors: ['修改本地文件'],
    });
    expect(perm.actions?.length).toBe(4);
    expect(perm.actions?.map((a: any) => a.id)).toEqual([
      'approve_once',
      'approve_task',
      'approve_persistent',
      'deny',
    ]);

    const acted = await d1.actOnNotification(perm.notificationId, 'approve_once');
    expect(acted.payload).toMatchObject({ decision: 'approve_once', interruptId: 'int_9', taskId: 'task_9' });
    expect(acted.result).toEqual({ resumed: true, decision: 'approve_once' });
    expect(handled.length).toBe(1);
    expect(d1.getInbox({ unreadOnly: true }).find((n: any) => n.notificationId === perm.notificationId)).toBeUndefined();

    expect(received.some((e) => e.type === 'notification.action')).toBe(true);
    unsubscribe();
    const before = received.length;
    d1.markUnread(perm.notificationId);
    d1.markRead(perm.notificationId);
    expect(received.length).toBe(before);

    const adapterCalls: any[] = [];
    d1.registerPetAdapter({
      setMood: (m: string) => adapterCalls.push(['mood', m]),
      handleCommand: (cmd: any) => adapterCalls.push(['cmd', cmd.kind]),
    });
    const petRes = d1.petCommand({ kind: 'mood', value: 'happy' });
    expect(petRes.ok).toBe(true);
    expect(d1.getUiEventLog(10).some((e) => e.type === 'pet.command')).toBe(true);
    expect(adapterCalls.length).toBeGreaterThanOrEqual(1);

    // Reopen: permission card persisted on disk.
    d1.close();
    const d2 = track(new DisplayCore({ dataDir }));
    expect(d2.getInbox().some((n: any) => n.notificationId === perm.notificationId)).toBe(true);
  });
});
