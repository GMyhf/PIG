import { buildIcsFromRules } from '../lib/ics.mjs';

export async function run(_input = {}, ctx = {}) {
  const routine = ctx.services?.routine;
  if (!routine || (typeof routine.listRules !== 'function' && typeof routine.getRules !== 'function')) {
    const err = new Error('Routine 服务未接入（ctx.services.routine.listRules 不可用），无法导出 ICS');
    err.code = 'PIG_SERVICE_UNAVAILABLE';
    throw err;
  }
  const rules = typeof routine.listRules === 'function'
    ? await routine.listRules()
    : await routine.getRules();
  const list = Array.isArray(rules) ? rules : [];
  const ics = buildIcsFromRules(list);
  return { ok: true, ics, ruleCount: list.length };
}
