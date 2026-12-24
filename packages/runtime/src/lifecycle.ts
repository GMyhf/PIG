/**
 * LifecycleManager — Runtime 服务模块生命周期与拓扑编排。
 */
import { PigException } from '@pig/contract';

export interface ModuleContext {
  config?: any;
  logger?: any;
  services?: Map<string, any>;
}

export interface ServiceModule {
  id: string;
  dependsOn: readonly string[];
  init?(ctx: ModuleContext): Promise<void> | void;
  start?(): Promise<void> | void;
  stop?(timeoutMs?: number): Promise<void> | void;
}

export class LifecycleManager {
  private modules = new Map<string, ServiceModule>();
  private orderedIds: string[] = [];
  private ctx: ModuleContext = {};

  register(mod: ServiceModule): void {
    if (!mod || typeof mod.id !== 'string' || !mod.id) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'ServiceModule requires non-empty id');
    }
    this.modules.set(mod.id, { ...mod, dependsOn: Array.isArray(mod.dependsOn) ? mod.dependsOn : [] });
  }

  topoOrder(): string[] {
    const state = new Map<string, number>(); // 0 unvisited, 1 visiting, 2 done
    const out: string[] = [];
    const visit = (id: string, stack: string[]): void => {
      const st = state.get(id) ?? 0;
      if (st === 2) return;
      if (st === 1) {
        throw new PigException(
          'PIG_PRECONDITION_FAILED',
          `circular module dependency detected: ${[...stack, id].join(' -> ')}`,
        );
      }
      const mod = this.modules.get(id);
      if (!mod) {
        throw new PigException('PIG_PRECONDITION_FAILED', `unknown module dependency: ${id} (from ${stack[stack.length - 1] ?? 'root'})`);
      }
      state.set(id, 1);
      for (const dep of mod.dependsOn) visit(dep, [...stack, id]);
      state.set(id, 2);
      out.push(id);
    };
    for (const id of this.modules.keys()) visit(id, []);
    this.orderedIds = out;
    return [...out];
  }

  async init(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx ?? {};
    const order = this.topoOrder();
    for (const id of order) {
      const mod = this.modules.get(id)!;
      if (mod.init) await mod.init(this.ctx);
    }
  }

  async start(): Promise<void> {
    const order = this.orderedIds.length ? this.orderedIds : this.topoOrder();
    for (const id of order) {
      const mod = this.modules.get(id)!;
      if (mod.start) await mod.start();
    }
  }

  async stop(timeoutMs = 5000): Promise<void> {
    const order = (this.orderedIds.length ? this.orderedIds : this.topoOrder()).slice().reverse();
    for (const id of order) {
      const mod = this.modules.get(id)!;
      if (!mod.stop) continue;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.resolve(mod.stop(timeoutMs)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, timeoutMs));
            timer.unref?.();
          }),
        ]);
      } catch (err) {
        this.ctx.logger?.warn?.({ moduleId: id, err }, 'module stop failed, continuing shutdown');
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
}
