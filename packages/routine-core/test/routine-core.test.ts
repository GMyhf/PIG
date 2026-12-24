import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RoutineCore } from '@pig/routine-core';

const tmpDirs: string[] = [];
const instances: RoutineCore[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-routine-test-'));
  tmpDirs.push(dir);
  return dir;
}

function track(c: RoutineCore): RoutineCore {
  instances.push(c);
  return c;
}

afterEach(() => {
  while (instances.length) {
    try {
      instances.pop()!.close();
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

describe('RoutineCore', () => {
  it('supports CRUD and tick triggers gateway/workflow on schedule and persists updates', async () => {
    const dataDir = makeTmpDir();
    const invoked: Array<{ cap: string; payload: any }> = [];
    const gateway = {
      invoke: async (cap: string, payload: any) => {
        invoked.push({ cap, payload });
        return { ok: true };
      },
    };
    const wfTasks: any[] = [];
    const workflow = {
      createTask: (spec: any) => {
        wfTasks.push(spec);
        return 'wf_task_1';
      },
      executeTask: async (id: string) => ({ taskId: id, status: 'succeeded' }),
    };

    const core1 = track(new RoutineCore({ dataDir, gateway, workflow }));
    const now = Date.now();
    const onceId = core1.addRoutine({
      name: 'once-gateway',
      kind: 'once',
      runAt: now - 500,
      action: { capabilityId: 'notify.test', payload: { hello: 1 } },
    });
    const dailyId = core1.addRoutine({
      name: 'daily-wf',
      kind: 'daily',
      timeOfDay: '09:30',
      action: { goal: '晨间摘要', workflowSpec: { steps: [{ stepId: 's1', kind: 'llm' }] } },
    });
    const intervalId = core1.addRoutine({
      name: 'interval-check',
      kind: 'interval',
      intervalMs: 60_000,
      action: { capabilityId: 'sys.check' },
    });
    expect(core1.listRules().length).toBe(3);
    expect(core1.getRule(dailyId)!.nextRunAt).toBeTruthy();

    // tick in non-quiet daytime (12:00 local)
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    // Advance once rule runAt into past relative to noon via update
    core1.updateRoutine(onceId, { runAt: noon.getTime() - 1000 });
    const t1 = await core1.tick(noon.getTime());
    expect(t1.triggered.some((t: any) => t.ruleId === onceId)).toBe(true);
    expect(invoked.some((i) => i.cap === 'notify.test' && i.payload.hello === 1)).toBe(true);
    expect(core1.getRule(onceId)!.enabled).toBe(false);

    // Trigger daily workflow rule deterministically at a non-quiet scheduled time
    const dailyNext = new Date('2026-12-25T09:30:00').getTime();
    core1.db.raw.prepare('UPDATE routine_rules SET next_run_at = ? WHERE rule_id = ?').run(
      new Date(dailyNext).toISOString(),
      dailyId,
    );
    const beforeWf = wfTasks.length;
    const t2 = await core1.tick(dailyNext + 10);
    expect(t2.triggered.some((t: any) => t.ruleId === dailyId)).toBe(true);
    expect(wfTasks.length).toBe(beforeWf + 1);
    expect(core1.getRule(dailyId)!.nextRunAt).toBeTruthy();
    expect(Date.parse(core1.getRule(dailyId)!.nextRunAt!) > dailyNext).toBe(true);
    core1.close();

    const core2 = track(new RoutineCore({ dataDir, gateway, workflow }));
    expect(core2.getRule(onceId)!.enabled).toBe(false);
    expect(core2.getRule(onceId)!.lastRunAt).toBeTruthy();
    core2.enableRule(onceId, true);
    expect(core2.getRule(onceId)!.enabled).toBe(true);
    expect(core2.removeRule(intervalId)).toBe(true);
    expect(core2.getRule(intervalId)).toBeUndefined();
  });

  it('defers non-urgent routines during quiet hours but runs emergency ones', async () => {
    const dataDir = makeTmpDir();
    const invoked: string[] = [];
    const gateway = { invoke: async (cap: string) => { invoked.push(cap); return 1; } };
    const core = track(new RoutineCore({ dataDir, gateway }));
    const rNormal = core.addRoutine({
      name: '夜间普通提醒',
      kind: 'daily',
      timeOfDay: '23:20',
      action: { capabilityId: 'remind.normal' },
    });
    const rUrgent = core.addRoutine({
      name: '夜间紧急提醒',
      kind: 'daily',
      timeOfDay: '23:10',
      action: { capabilityId: 'remind.urgent', urgency: 'emergency' },
    });
    const at2330 = new Date('2026-12-24T23:30:00').getTime();
    core.db.raw.prepare('UPDATE routine_rules SET next_run_at = ? WHERE rule_id IN (?, ?)').run(
      new Date('2026-12-24T23:25:00').toISOString(),
      rNormal,
      rUrgent,
    );

    const res = await core.tick(at2330);
    expect(res.deferred).toContain(rNormal);
    expect(invoked).toEqual(['remind.urgent']);
    expect(core.getRule(rNormal)!.nextRunAt).toBe(new Date('2026-12-25T08:00:00').toISOString());
  });

  it('evaluates cross-midnight quiet hours (23:30, 07:00), cooldown and hourly cap persistently', async () => {
    const dataDir = makeTmpDir();
    const core1 = track(new RoutineCore({ dataDir, maxProactivePerHour: 3, cooldownMs: 2 * 3600_000 }));
    const t2330 = new Date('2026-12-24T23:30:00').getTime();
    const t0700 = new Date('2026-12-25T07:00:00').getTime();
    const t1200 = new Date('2026-12-24T12:00:00').getTime();

    for (const ts of [t2330, t0700]) {
      const normal = core1.evaluateProactive({
        category: 'study', title: '喝水', body: '该喝水了', urgency: 'normal', now: ts,
      });
      expect(normal.channel).toBe('inbox_badge');
      expect(normal.deliver).toBe(true);
      const high = core1.evaluateProactive({
        category: 'course', title: '上课', body: '马上下节课', urgency: 'high', now: ts,
      });
      expect(high.channel).toBe('inbox_badge');
      const emergency = core1.evaluateProactive({
        category: 'safety', title: '火警', body: '紧急疏散', urgency: 'emergency', now: ts,
      });
      expect(emergency.channel).toBe('popup');
      expect(emergency.deliver).toBe(true);
    }

    // Daytime: first popup then same-category cooldown
    const first = core1.evaluateProactive({
      category: 'study', title: '复习', body: '复习数学', urgency: 'normal', now: t1200,
    });
    expect(first.channel).toBe('popup');
    const second = core1.evaluateProactive({
      category: 'study', title: '复习2', body: '再复习数学', urgency: 'low', now: t1200 + 30 * 60_000,
    });
    expect(second.channel).toBe('deferred');
    expect(second.deliver).toBe(false);
    expect(second.reason).toBe('category_cooldown');
    core1.close();

    // Reopen instance: cooldown and hourly quota must persist in SQLite.
    const core2 = track(new RoutineCore({ dataDir, maxProactivePerHour: 3, cooldownMs: 2 * 3600_000 }));
    const cooldownAfterReopen = core2.evaluateProactive({
      category: 'study', title: '复习3', body: '仍冷却', urgency: 'normal', now: t1200 + 45 * 60_000,
    });
    expect(cooldownAfterReopen.reason).toBe('category_cooldown');
    expect(cooldownAfterReopen.deliver).toBe(false);

    // 2 more distinct category popups fill maxProactivePerHour=3 (1 already sent at t1200)
    for (const cat of ['health', 'finance']) {
      const r = core2.evaluateProactive({ category: cat, title: cat, body: cat, urgency: 'high', now: t1200 + 50 * 60_000 });
      expect(r.channel).toBe('popup');
    }
    const overCap = core2.evaluateProactive({
      category: 'social', title: 'social', body: 'social', urgency: 'normal', now: t1200 + 55 * 60_000,
    });
    expect(overCap.channel).toBe('inbox_badge');
    expect(overCap.reason).toBe('max_proactive_per_hour');

    // Meeting DND suppresses non-emergency popups, emergency still passes.
    core2.setInMeeting(true);
    core2.close();
    const core3 = track(new RoutineCore({ dataDir, maxProactivePerHour: 3, cooldownMs: 2 * 3600_000 }));
    expect(core3.isInMeeting()).toBe(true);
    const meetingMsg = core3.evaluateProactive({
      category: 'social2', title: '消息', body: '消息', urgency: 'high', now: t1200 + 3 * 3600_000,
    });
    expect(meetingMsg.channel).toBe('inbox_badge');
    const meetingEmergency = core3.evaluateProactive({
      category: 'safety', title: '急', body: '急', urgency: 'emergency', now: t1200 + 3 * 3600_000,
    });
    expect(meetingEmergency.channel).toBe('popup');

    const expired = core3.evaluateProactive({
      category: 'homework',
      title: '交作业',
      body: '已过期',
      urgency: 'normal',
      deadlineAt: t1200 - 20 * 60_000,
      now: t1200 + 4 * 3600_000,
    });
    expect(expired.deliver).toBe(false);
    expect(expired.reason).toBe('expired_not_resent');
  });
});
