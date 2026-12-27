import http from 'node:http';
import crypto from 'node:crypto';
import type { Socket } from 'node:net';
import { PigException } from '@pig/contract';

export interface MiniWsHandlers {
  onMessage: (text: string) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class MiniWsClient {
  private buf: Buffer = Buffer.alloc(0);
  private fragOpcode = 0;
  private frags: Buffer[] = [];
  private closed = false;
  private handlers: MiniWsHandlers = { onMessage: () => {} };

  private constructor(private readonly socket: Socket) {
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err) => {
      this.handlers.onError?.(err);
      this.handleClose(1006, err.message);
    });
    socket.on('close', () => this.handleClose(1006, 'socket closed'));
  }

  static connect(rawUrl: string, headers: Record<string, string> = {}, timeoutMs = 10_000): Promise<MiniWsClient> {
    return new Promise((resolve, reject) => {
      const u = new URL(rawUrl);
      if (u.protocol !== 'ws:') {
        reject(new PigException('PIG_INVALID_ARGUMENT', `Only ws: URLs are supported, got ${u.protocol}`));
        return;
      }
      const key = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      const req = http.request({
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 80,
        path: (u.pathname || '/') + u.search,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
          ...headers,
        },
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(new PigException('PIG_TIMEOUT', `WebSocket handshake timed out: ${u.hostname}:${u.port}`));
      }, timeoutMs);
      req.on('upgrade', (res, socket) => {
        if (settled) return;
        const accept = String(res.headers['sec-websocket-accept'] || '');
        if (accept !== expectedAccept) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(new PigException('PIG_UPSTREAM_ERROR', 'WebSocket handshake accept mismatch'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        const client = new MiniWsClient(socket);
        resolve(client);
      });
      req.on('response', (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new PigException('PIG_UNAUTHENTICATED', `WebSocket upgrade rejected with HTTP ${res.statusCode}`));
      });
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    });
  }

  setHandlers(h: MiniWsHandlers): void {
    this.handlers = h;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private handleClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.onClose?.(code, reason);
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.closed || this.socket.destroyed) return;
    const mask = crypto.randomBytes(4);
    let header: Buffer;
    const len = payload.length;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(text: string): void {
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close(): void {
    if (this.closed) return;
    try {
      this.sendFrame(0x8, Buffer.alloc(0));
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.closed = true;
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (this.buf[1] & 0x80) !== 0;
      let len = this.buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > 64n * 1024n * 1024n) {
          this.close();
          throw new PigException('PIG_TOO_LARGE', 'WebSocket frame exceeds 64MB limit');
        }
        len = Number(big);
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      const payload = Buffer.alloc(len);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        for (let i = 0; i < len; i++) payload[i] = this.buf[off + maskLen + i] ^ mask[i % 4];
      } else {
        this.buf.copy(payload, 0, off, off + len);
      }
      this.buf = this.buf.subarray(off + maskLen + len);

      if (opcode === 0x8) {
        try { this.sendFrame(0x8, payload.subarray(0, 2)); } catch { /* ignore */ }
        this.socket.end();
        this.handleClose(payload.length >= 2 ? payload.readUInt16BE(0) : 1000, payload.subarray(2).toString('utf8'));
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode !== 0x0) {
        this.fragOpcode = opcode;
        this.frags = [payload];
      } else {
        this.frags.push(payload);
      }
      if (fin) {
        const full = Buffer.concat(this.frags).toString('utf8');
        const op = this.fragOpcode;
        this.frags = [];
        if (op === 0x1) {
          try { this.handlers.onMessage(full); } catch (e) { this.handlers.onError?.(e as Error); }
        }
      }
    }
  }
}
