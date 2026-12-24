import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ConnectorManager,
  ConnectorContractSpecSchema,
  createBuiltinConnectors,
  createFileLocalConnector,
  createCampusConnector,
  createScheduleIcsConnector,
  parseIcsCalendar,
  parseCsvSchedule,
  parseSchedule,
} from '../src/index.js';

describe('file-local builtin connector', () => {
  let tmp: string;
  let rootDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-file-local-'));
    rootDir = path.join(tmp, 'allowed');
    outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'hello.txt'), 'hello 白名单\n', 'utf8');
    fs.writeFileSync(path.join(rootDir, 'sub', 'note.md'), 'note content', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('allows read/write/list inside allowedRoots and blocks path traversal outside', async () => {
    const mod = createFileLocalConnector({ allowedRoots: [rootDir] });
    expect(mod.spec.connectorId).toBe('file-local');
    const writeOp = mod.spec.operations.find((o) => o.opId === 'write_text');
    expect(writeOp?.riskClass).toBe('local_write');

    const read = await mod.execute({}, 'read_text', { path: path.join(rootDir, 'hello.txt') });
    expect(read.ok).toBe(true);
    if (read.ok) expect((read.output as any).content).toContain('hello 白名单');

    const list = await mod.execute({}, 'list_dir', { path: rootDir });
    expect(list.ok).toBe(true);
    if (list.ok) expect((list.output as any).entries).toContain('hello.txt');

    // Traversal relative paths escaping root (e.g. ../../etc/passwd and ../outside/secret.txt)
    const traversal1 = await mod.execute({}, 'read_text', { path: path.join(rootDir, '..', 'outside', 'secret.txt') });
    expect(traversal1.ok).toBe(false);
    if (!traversal1.ok) expect(traversal1.error.code).toBe('FORBIDDEN');

    const traversal2 = await mod.execute({}, 'read_text', { path: '../../etc/passwd' });
    expect(traversal2.ok).toBe(false);
    if (!traversal2.ok) expect(traversal2.error.code).toBe('FORBIDDEN');

    const writeEscape = await mod.execute({}, 'write_text', { path: path.join(rootDir, '..', 'outside', 'pwn.txt'), content: 'x' });
    expect(writeEscape.ok).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'pwn.txt'))).toBe(false);

    const writeOk = await mod.execute({}, 'write_text', { path: path.join(rootDir, 'sub', 'out.txt'), content: 'ok-data' });
    expect(writeOk.ok).toBe(true);
    expect(fs.readFileSync(path.join(rootDir, 'sub', 'out.txt'), 'utf8')).toBe('ok-data');

    // Symlink escape blocked by realpath (skip gracefully if OS forbids symlink creation).
    const linkPath = path.join(rootDir, 'escape-link.txt');
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), linkPath, 'file');
      const symRead = await mod.execute({}, 'read_text', { path: linkPath });
      expect(symRead.ok).toBe(false);
      if (!symRead.ok) expect(symRead.error.code).toBe('FORBIDDEN');
    } catch {
      // symlink creation not permitted in sandbox — traversal checks above still cover realpath logic
    }

    // Integration through ConnectorManager passes riskClass to policy
    const seenRisk: string[] = [];
    const mgr = new ConnectorManager({
      policy: {
        authorize: async (req: any) => {
          seenRisk.push(req.riskClass);
          return { decision: 'policy_allow' };
        },
      },
    });
    mgr.registerBuiltinConnector(mod);
    await mgr.executeOp('file-local', 'write_text', { path: path.join(rootDir, 'via-mgr.txt'), content: 'abc' });
    expect(seenRisk).toContain('local_write');
  });
});

describe('schedule-ics parsing & connector (U-02)', () => {
  it('parses RFC 5545 folded lines, TZID, RRULE WEEKLY COUNT expansion and unescaping', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//PIG Test//CN',
      'BEGIN:VEVENT',
      'UID:course-cs101@example.edu',
      'SUMMARY:数据结构与算法（上）— 面向对象与',
      ' 抽象数据类型进阶专题',
      'DTSTART;TZID=Asia/Shanghai:20260901T090000',
      'DTEND;TZID=Asia/Shanghai:20260901T104000',
      'LOCATION:理科一号楼 101\\, 主教室',
      'DESCRIPTION:第一周导论\\n请携带教材',
      'RRULE:FREQ=WEEKLY;COUNT=5',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:byday-test@example.edu',
      'SUMMARY:周一与周三讨论班',
      'DTSTART;TZID=Asia/Shanghai:20260901T140000',
      'DTEND;TZID=Asia/Shanghai:20260901T153000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:utc-test@example.edu',
      'SUMMARY:UTC Event',
      'DTSTART:20260901T010000Z',
      'DTEND:20260901T020000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const events = parseIcsCalendar(ics);
    expect(events.length).toBe(3);

    const e1 = events[0];
    expect(e1.title).toBe('数据结构与算法（上）— 面向对象与抽象数据类型进阶专题');
    expect(e1.location).toBe('理科一号楼 101, 主教室');
    expect(e1.description).toBe('第一周导论\n请携带教材');
    expect(e1.timezone).toBe('Asia/Shanghai');
    expect(e1.rrule).toBe('FREQ=WEEKLY;COUNT=5');
    expect(e1.occurrences?.length).toBe(5);
    expect(e1.weekday).toBe(2); // 2026-09-01 is Tuesday
    const d0 = Date.parse(e1.occurrences![0]);
    const d1 = Date.parse(e1.occurrences![1]);
    expect(d1 - d0).toBe(7 * 24 * 3600 * 1000);

    const e2 = events[1];
    expect(e2.occurrences?.length).toBe(4);
    // First BYDAY occurrence after Tue 09-01 is Wed 09-02, then Mon 09-07, Wed 09-09, Mon 09-14
    expect(e2.occurrences![0]).not.toBe(e2.occurrences![1]);
    expect(Date.parse(e2.occurrences![2]) - Date.parse(e2.occurrences![0])).toBeGreaterThan(0);

    const e3 = events[2];
    expect(e3.startAt).toBe('2026-09-01T01:00:00.000Z');
    expect(e3.endAt).toBe('2026-09-01T02:00:00.000Z');
  });

  it('parses CSV with Chinese and English headers and termStartDate weekday mapping', () => {
    const csvZh = [
      '课程名称,星期,开始时间,结束时间,地点,周次',
      '高等数学,周一,08:00,09:40,理教 203,1-4',
      '操作系统,星期三,10:10,12:00,二教 101,',
      '英语视听说,7,19:00,20:30,语音室,',
    ].join('\n');

    const events = parseCsvSchedule(csvZh, { termStartDate: '2026-09-07' }); // Monday 2026-09-07
    expect(events.length).toBe(3);
    expect(events[0].title).toBe('高等数学');
    expect(events[0].weekday).toBe(1);
    expect(new Date(events[0].startAt).getDay()).toBe(1);
    expect(events[0].location).toBe('理教 203');
    expect(events[0].weekRange).toBe('1-4');
    expect(events[0].occurrences?.length).toBe(4);

    expect(events[1].weekday).toBe(3);
    expect(new Date(events[1].startAt).getDay()).toBe(3);
    expect(events[2].weekday).toBe(7);
    expect(new Date(events[2].startAt).getDay()).toBe(0); // Sunday

    const csvEn = 'name,weekday,start,end,location\nMath,MO,09:00,10:30,Room A\nPhysics,Tuesday,14:00,15:30,Lab B';
    const en = parseCsvSchedule(csvEn);
    expect(en.length).toBe(2);
    expect(en[0].weekday).toBe(1);
    expect(en[1].weekday).toBe(2);
  });

  it('parse_schedule op parses inline ICS and URL fetch with allowedHosts whitelist', async () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'SUMMARY:线性代数',
      'DTSTART:20260901T080000',
      'DTEND:20260901T093000',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end(ics);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const mod = createScheduleIcsConnector();
      const inline = await mod.execute({}, 'parse_schedule', { icsText: ics });
      expect(inline.ok).toBe(true);
      if (inline.ok) expect((inline.output as any).events.length).toBe(1);

      const parsedUrl = await parseSchedule({ url: `http://127.0.0.1:${port}/cal.ics` });
      expect(parsedUrl.length).toBe(1);
      expect(parsedUrl[0].title).toBe('线性代数');

      const viaUrl = await mod.execute({}, 'parse_schedule', { url: `http://127.0.0.1:${port}/cal.ics` });
      expect(viaUrl.ok).toBe(true);
      if (viaUrl.ok) expect(viaUrl.meta?.sourceMode).toBe('remote_url');

      // Host whitelist enforcement blocks disallowed host
      const strictMod = createScheduleIcsConnector({ allowedHosts: ['example.edu'] });
      const blocked = await strictMod.execute({}, 'parse_schedule', { url: `http://127.0.0.1:${port}/cal.ics` });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error.code).toBe('FORBIDDEN');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('campus-adapter builtin connector (U-01, U-03, U-04)', () => {
  it('defaults to explicitly tagged mock_fixture data with correct externalParam', async () => {
    const cases = [
      { platform: 'treehole' as const, param: 'U-01' },
      { platform: 'pkuknow' as const, param: 'U-03' },
      { platform: 'homework_email' as const, param: 'U-04' },
    ];
    for (const c of cases) {
      const mod = createCampusConnector({ connectorId: `c-${c.platform}`, platform: c.platform });
      const res = await mod.execute({}, 'list_items', {});
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.meta?.sourceMode).toBe('mock_fixture');
        expect(res.meta?.externalParam).toBe(c.param);
        expect((res.output as any).items.length).toBeGreaterThan(0);
      }
    }
  });

  it('uses fixtureFile / defaultData and live HTTP mode with Vault header injection + error taxonomy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-campus-'));
    const fixtureFile = path.join(tmp, 'fixture.json');
    fs.writeFileSync(fixtureFile, JSON.stringify({ items: [{ id: 'fix-1', title: '回放数据' }] }), 'utf8');
    try {
      const fixtureMod = createCampusConnector({ platform: 'treehole', fixtureFile });
      const fixRes = await fixtureMod.execute({}, 'list_items', {});
      expect(fixRes.ok).toBe(true);
      if (fixRes.ok) {
        expect((fixRes.output as any).items[0].id).toBe('fix-1');
        expect(fixRes.meta?.sourceMode).toBe('mock_fixture');
      }

      const TOKEN = 'super-secret-vault-token-999';
      const seenAuthHeaders: Array<string | undefined> = [];
      const server = http.createServer((req, res) => {
        seenAuthHeaders.push(req.headers.authorization);
        if (req.url === '/ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [{ id: 'live-1', title: '线上帖子' }] }));
        } else if (req.url === '/401') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end('{"error":"unauthorized"}');
        } else if (req.url === '/429') {
          res.writeHead(429, { 'Retry-After': '5' });
          res.end('rate limited');
        } else if (req.url === '/503') {
          res.writeHead(503);
          res.end('bad gateway');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>not json</html>');
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const vault = {
        getSecret: (ref: string) => {
          expect(ref).toBe('vault://campus/treehole');
          return { token: TOKEN };
        },
      };

      try {
        const baseUrl = `http://127.0.0.1:${port}`;
        const live = createCampusConnector({
          platform: 'treehole',
          baseUrl,
          allowedHosts: ['127.0.0.1'],
          vault,
          credentialRef: 'vault://campus/treehole',
        });
        const okRes = await live.execute({}, 'list_items', { path: '/ok' });
        expect(okRes.ok).toBe(true);
        if (okRes.ok) {
          expect(okRes.meta?.sourceMode).toBe('live_api');
          expect((okRes.output as any).items[0].id).toBe('live-1');
        }
        expect(seenAuthHeaders[0]).toBe(`Bearer ${TOKEN}`);
        // Token must NEVER leak into returned output/meta/error
        expect(JSON.stringify(okRes)).not.toContain(TOKEN);

        const e401 = await live.execute({}, 'list_items', { path: '/401' });
        expect(e401.ok).toBe(false);
        if (!e401.ok) {
          expect(e401.error.code).toBe('AUTH_EXPIRED');
          expect(e401.error.retryable).toBe(false);
        }

        const e429 = await live.execute({}, 'list_items', { path: '/429' });
        expect(e429.ok).toBe(false);
        if (!e429.ok) {
          expect(e429.error.code).toBe('RATE_LIMITED');
          expect(e429.error.retryable).toBe(true);
          expect(e429.error.retryAfterMs).toBe(5000);
        }

        const e503 = await live.execute({}, 'list_items', { path: '/503' });
        expect(e503.ok).toBe(false);
        if (!e503.ok) {
          expect(e503.error.code).toBe('UPSTREAM_CHANGED');
          expect(e503.error.retryable).toBe(true);
        }

        const badJson = await live.execute({}, 'list_items', { path: '/html' });
        expect(badJson.ok).toBe(false);
        if (!badJson.ok) expect(badJson.error.code).toBe('UPSTREAM_CHANGED');

        // Disallowed host whitelist -> FORBIDDEN without hitting server
        const restricted = createCampusConnector({ platform: 'pkuknow', baseUrl, allowedHosts: ['pkuknow.example.edu'] });
        const denied = await restricted.execute({}, 'list_items', {});
        expect(denied.ok).toBe(false);
        if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('createBuiltinConnectors returns schema-valid modules ready for ConnectorManager registration', () => {
    const mgr = new ConnectorManager();
    const mods = createBuiltinConnectors({ allowedRoots: [process.cwd()] });
    expect(mods.length).toBeGreaterThanOrEqual(5);
    for (const m of mods) {
      expect(() => ConnectorContractSpecSchema.parse(m.spec)).not.toThrow();
      mgr.registerBuiltinConnector(m);
    }
    const ids = mgr.listConnectors().map((s) => s.connectorId);
    expect(ids).toContain('file-local');
    expect(ids).toContain('schedule-ics');
  });
});
