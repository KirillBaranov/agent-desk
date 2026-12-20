import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_BACKPRESSURE_BYTES = 512 * 1024;
const MAX_CLIENT_FRAME_BYTES = 2 * 1024 * 1024;

/**
 * Encodes a raw JPEG frame with an 8-byte big-endian header:
 *   [0..1] uint16 width  (CSS viewport width)
 *   [2..3] uint16 height (CSS viewport height)
 *   [4..7] uint32 ts     (low 32 bits of Date.now())
 *   [8..]  JPEG bytes
 */
export function encodeBinaryFrame(
  width: number,
  height: number,
  ts: number,
  jpegBytes: Buffer,
): Buffer {
  const header = Buffer.allocUnsafe(8);
  header.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(width))), 0);
  header.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(height))), 2);
  header.writeUInt32BE(ts >>> 0, 4);
  return Buffer.concat([header, jpegBytes]);
}

function buildServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export interface MiniWebSocketOptions {
  onMessage?: (text: string) => void;
  onClose?: () => void;
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket server wrapper tuned for
 * low-latency binary video frames with automatic drop-on-backpressure.
 */
export class MiniWebSocket {
  private readonly socket: Duplex;
  private readonly onMessage?: (text: string) => void;
  private readonly onClose?: () => void;
  private recvBuffer: Buffer = Buffer.alloc(0);
  private closed = false;
  droppedFrames = 0;

  static upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    options: MiniWebSocketOptions = {},
  ): MiniWebSocket | null {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key.trim()) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return null;
    }
    const accept = createHash('sha1').update(`${key.trim()}${WS_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    if ('setNoDelay' in socket && typeof (socket as { setNoDelay?: (b: boolean) => void }).setNoDelay === 'function') {
      (socket as { setNoDelay: (b: boolean) => void }).setNoDelay(true);
    }
    return new MiniWebSocket(socket, head, options);
  }

  private constructor(socket: Duplex, head: Buffer, options: MiniWebSocketOptions) {
    this.socket = socket;
    this.onMessage = options.onMessage;
    this.onClose = options.onClose;

    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('close', () => this.finalizeClose());
    socket.on('error', () => this.finalizeClose());

    if (head && head.byteLength > 0) {
      this.handleData(head);
    }
  }

  private finalizeClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) return;
    this.recvBuffer =
      this.recvBuffer.byteLength === 0 ? chunk : Buffer.concat([this.recvBuffer, chunk]);

    while (this.recvBuffer.byteLength >= 2) {
      const b0 = this.recvBuffer[0];
      const b1 = this.recvBuffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.recvBuffer.byteLength < 4) return;
        payloadLen = this.recvBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.recvBuffer.byteLength < 10) return;
        const bigLen = this.recvBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_CLIENT_FRAME_BYTES)) {
          this.close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_CLIENT_FRAME_BYTES) {
        this.close(1009);
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const frameEnd = offset + maskBytes + payloadLen;
      if (this.recvBuffer.byteLength < frameEnd) return;

      const payload = Buffer.from(
        this.recvBuffer.subarray(offset + maskBytes, frameEnd),
      );
      if (masked) {
        const mask = this.recvBuffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.byteLength; i += 1) {
          payload[i] ^= mask[i & 3];
        }
      }
      this.recvBuffer = this.recvBuffer.subarray(frameEnd);

      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!this.closed && this.socket.writable) {
          this.socket.write(buildServerFrame(0x0a, payload));
        }
        continue;
      }
      if (opcode === 0x1 && this.onMessage) {
        this.onMessage(payload.toString('utf8'));
      }
    }
  }

  /**
   * Sends a binary frame. Drops cleanly under backpressure so interactive
   * viewers always render the newest frame instead of queuing stale frames.
   */
  sendBinary(payload: Buffer): boolean {
    if (this.closed || !this.socket.writable) return false;
    if (this.socket.writableLength > MAX_BACKPRESSURE_BYTES) {
      this.droppedFrames += 1;
      return false;
    }
    this.socket.write(buildServerFrame(0x02, payload));
    return true;
  }

  sendText(text: string): boolean {
    if (this.closed || !this.socket.writable) return false;
    this.socket.write(buildServerFrame(0x01, Buffer.from(text, 'utf8')));
    return true;
  }

  close(code = 1000): void {
    if (this.closed) return;
    if (this.socket.writable) {
      const payload = Buffer.allocUnsafe(2);
      payload.writeUInt16BE(code, 0);
      this.socket.end(buildServerFrame(0x08, payload));
    } else {
      this.socket.destroy();
    }
    this.finalizeClose();
  }
}
