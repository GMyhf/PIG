/**
 * Minimal real WebAssembly sandbox using built-in WebAssembly.Module/Instance (no node:vm).
 * Only explicitly whitelisted imports (e.g. host_log) are injected; WASI/filesystem/socket
 * capabilities are never provided by default.
 */
// WebAssembly global accessed via globalThis because tsconfig lib only includes ES2023 (no DOM lib).
const Wasm = (globalThis as any).WebAssembly as {
  Module: any;
  Instance: any;
  Memory: any;
};

type WasmModuleLike = InstanceType<any>;

export const DEFAULT_ADD_WASM_BYTES = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

export interface WasmSandboxOptions {
  wasmBytes?: Uint8Array;
  imports?: Record<string, Record<string, unknown>>;
  maxMemoryPages?: number;
  hostLog?: (...args: unknown[]) => void;
}

export class WasmSandbox {
  static readonly defaultWasmBytes = DEFAULT_ADD_WASM_BYTES;

  readonly module: any;
  readonly instance: any;
  readonly maxMemoryPages: number;

  constructor(opts: WasmSandboxOptions = {}) {
    this.maxMemoryPages = opts.maxMemoryPages ?? 64; // default cap 64 * 64KiB = 4 MiB
    const bytes = opts.wasmBytes ?? DEFAULT_ADD_WASM_BYTES;
    this.module = new Wasm.Module(bytes);

    const hostLog = opts.hostLog ?? (() => {});
    const importObject: Record<string, Record<string, unknown>> = {};

    for (const imp of Wasm.Module.imports(this.module) as Array<{ module: string; name: string; kind: string }>) {
      if (imp.module === 'wasi_snapshot_preview1' || imp.module === 'wasi_unstable') {
        throw new Error(`WASM WASI import is forbidden in WasmSandbox: ${imp.module}.${imp.name}`);
      }
      const provided =
        opts.imports?.[imp.module]?.[imp.name] ??
        ((imp.module === 'host' || imp.module === 'env') && imp.name === 'host_log' ? hostLog : undefined);
      if (provided === undefined) {
        throw new Error(`WASM import not in whitelist: ${imp.module}.${imp.name}`);
      }
      if (imp.kind === 'memory') {
        const mem = provided as { type?: () => { maximum?: number }; buffer: { byteLength: number } };
        const max = mem.type?.().maximum;
        if (max !== undefined && max > this.maxMemoryPages) {
          throw new Error(`WASM memory maximum ${max} exceeds allowed pages ${this.maxMemoryPages}`);
        }
      }
      importObject[imp.module] ??= {};
      importObject[imp.module][imp.name] = provided;
    }

    this.instance = new Wasm.Instance(this.module, importObject);

    for (const exp of Wasm.Module.exports(this.module) as Array<{ name: string; kind: string }>) {
      if (exp.kind === 'memory') {
        const mem = (this.instance.exports as Record<string, any>)[exp.name];
        if (mem && mem.buffer.byteLength > this.maxMemoryPages * 65_536) {
          throw new Error('WASM initial memory exceeds sandbox memory cap');
        }
      }
    }
  }

  static instantiate(wasmBytes: Uint8Array, imports?: Record<string, Record<string, unknown>>): any {
    const mod = new Wasm.Module(wasmBytes);
    return new Wasm.Instance(mod, imports ?? {});
  }

  exports(): Record<string, unknown> {
    return this.instance.exports as Record<string, unknown>;
  }

  callExport(name: string, args: unknown[] = []): unknown {
    const fn = (this.instance.exports as Record<string, unknown>)[name];
    if (typeof fn !== 'function') {
      throw new Error(`WASM export '${name}' is not an exported function`);
    }
    return (fn as (...a: unknown[]) => unknown)(...args);
  }
}
