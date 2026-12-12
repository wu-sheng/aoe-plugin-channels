// A minimal RFC 6455 WebSocket server for tests, built on node:http and
// node:crypto so the Socket Mode client can be exercised against a real socket
// with no third-party dependencies. Handles small text frames, ping and close
// only — enough for Slack-shaped JSON envelopes.

import { createServer } from "node:http";
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeText(str) {
  const payload = Buffer.from(str, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    let mask;
    if (masked) {
      if (pos + 4 > buf.length) break;
      mask = buf.subarray(pos, pos + 4);
      pos += 4;
    }
    if (pos + len > buf.length) break;
    const payload = buf.subarray(pos, pos + len);
    const data = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) data[i] = masked ? payload[i] ^ mask[i % 4] : payload[i];
    frames.push({ opcode, data });
    offset = pos + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

export function startWsServer(onConnection) {
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(key + GUID)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const handlers = { message: [], close: [] };
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { frames, rest } = decodeFrames(buffer);
      buffer = rest;
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end();
          for (const cb of handlers.close) cb();
        } else if (f.opcode === 0x1) {
          const text = f.data.toString("utf8");
          for (const cb of handlers.message) cb(text);
        }
        // ping/pong ignored.
      }
    });
    socket.on("close", () => {
      for (const cb of handlers.close) cb();
    });
    socket.on("error", () => {});

    const conn = {
      send(obj) {
        const str = typeof obj === "string" ? obj : JSON.stringify(obj);
        socket.write(encodeText(str));
      },
      onMessage(cb) {
        handlers.message.push(cb);
      },
      onClose(cb) {
        handlers.close.push(cb);
      },
      close() {
        socket.end();
      },
    };
    onConnection(conn);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `ws://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}
