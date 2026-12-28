const net = require('net');
const dns = require('dns').promises;

function encodeVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  while (true) {
    if ((v & ~0x7f) === 0) {
      bytes.push(v);
      return Buffer.from(bytes);
    }
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
}

function decodeVarInt(buffer, offset = 0) {
  let numRead = 0;
  let result = 0;
  while (true) {
    if (offset + numRead >= buffer.length) return null;
    const read = buffer[offset + numRead];
    result |= (read & 0x7f) << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error('VarInt too big');
    if ((read & 0x80) === 0) {
      return { value: result, length: numRead };
    }
  }
}

function encodeString(str) {
  const buf = Buffer.from(str, 'utf8');
  return Buffer.concat([encodeVarInt(buf.length), buf]);
}

function buildPacket(packetId, payload) {
  const idBuf = encodeVarInt(packetId);
  const body = Buffer.concat([idBuf, payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function flattenChatComponent(component) {
  if (!component) return '';
  if (typeof component === 'string') return component;
  let out = typeof component.text === 'string' ? component.text : '';
  if (Array.isArray(component.extra)) {
    for (const child of component.extra) {
      out += flattenChatComponent(child);
    }
  }
  return out;
}

function stripMinecraftFormatting(text) {
  return String(text || '').replace(/\u00a7[0-9a-fk-or]/gi, '').trim();
}

async function resolveSrvIfNeeded(host, port) {
  if (port !== 25565 || net.isIP(host)) {
    return { host, port, srvResolved: false };
  }
  try {
    const records = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    if (records && records.length > 0) {
      records.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
      return {
        host: records[0].name,
        port: records[0].port,
        srvResolved: true,
      };
    }
  } catch (_) {}
  return { host, port, srvResolved: false };
}

async function pingJavaServer(inputHost, inputPort = 25565, timeoutMs = 5000) {
  const cleanHost = String(inputHost || '').trim();
  const parsedPort = Number(inputPort) || 25565;
  if (!cleanHost) {
    throw new Error('Java server host is required');
  }

  const resolved = await resolveSrvIfNeeded(cleanHost, parsedPort);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch (_) {}
      resolve(result);
    };

    const socket = net.createConnection({ host: resolved.host, port: resolved.port });
    socket.setTimeout(timeoutMs);

    let recvBuf = Buffer.alloc(0);
    let stage = 'status';
    let statusData = null;
    let pingSentAt = 0;

    socket.on('timeout', () => {
      finish({
        online: false,
        host: cleanHost,
        port: parsedPort,
        resolvedHost: resolved.host,
        resolvedPort: resolved.port,
        error: `Connection timed out after ${timeoutMs}ms`,
      });
    });

    socket.on('error', (err) => {
      finish({
        online: false,
        host: cleanHost,
        port: parsedPort,
        resolvedHost: resolved.host,
        resolvedPort: resolved.port,
        error: err.code === 'ECONNREFUSED'
          ? `Connection refused on ${resolved.host}:${resolved.port} (Java server not running or wrong port)`
          : err.message,
      });
    });

    socket.on('connect', () => {
      // Handshake packet: protocol 767 (1.21+), server address, unsigned short port, next state 1 (status)
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(resolved.port, 0);
      const handshakePayload = Buffer.concat([
        encodeVarInt(767),
        encodeString(cleanHost),
        portBuf,
        encodeVarInt(1),
      ]);
      const handshakePacket = buildPacket(0x00, handshakePayload);
      const statusRequestPacket = buildPacket(0x00, Buffer.alloc(0));
      socket.write(Buffer.concat([handshakePacket, statusRequestPacket]));
    });

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);

      try {
        while (recvBuf.length > 0) {
          const lenVar = decodeVarInt(recvBuf, 0);
          if (!lenVar) break;
          const totalLen = lenVar.length + lenVar.value;
          if (recvBuf.length < totalLen) break;

          const packetBuf = recvBuf.subarray(lenVar.length, totalLen);
          recvBuf = recvBuf.subarray(totalLen);

          const idVar = decodeVarInt(packetBuf, 0);
          if (!idVar) continue;
          const packetId = idVar.value;

          if (stage === 'status' && packetId === 0x00) {
            const strLenVar = decodeVarInt(packetBuf, idVar.length);
            if (!strLenVar) throw new Error('Malformed status JSON length');
            const jsonStart = idVar.length + strLenVar.length;
            const jsonStr = packetBuf.subarray(jsonStart, jsonStart + strLenVar.value).toString('utf8');
            statusData = JSON.parse(jsonStr);
            stage = 'ping';

            // Send Ping packet (0x01 + 8-byte payload)
            pingSentAt = Date.now();
            const pingPayload = Buffer.alloc(8);
            pingPayload.writeBigInt64BE(BigInt(pingSentAt), 0);
            socket.write(buildPacket(0x01, pingPayload));
          } else if (stage === 'ping' && packetId === 0x01) {
            const latencyMs = Math.max(1, Date.now() - pingSentAt);
            const rawMotd = flattenChatComponent(statusData.description);
            finish({
              online: true,
              host: cleanHost,
              port: parsedPort,
              resolvedHost: resolved.host,
              resolvedPort: resolved.port,
              srvResolved: resolved.srvResolved,
              latencyMs,
              version: statusData.version?.name || 'Unknown',
              protocol: statusData.version?.protocol ?? null,
              players: {
                online: statusData.players?.online ?? 0,
                max: statusData.players?.max ?? 0,
                sample: Array.isArray(statusData.players?.sample)
                  ? statusData.players.sample.map((p) => p.name)
                  : [],
              },
              motd: stripMinecraftFormatting(rawMotd),
              favicon: typeof statusData.favicon === 'string' ? statusData.favicon : null,
            });
            return;
          }
        }
      } catch (err) {
        if (statusData) {
          const rawMotd = flattenChatComponent(statusData.description);
          finish({
            online: true,
            host: cleanHost,
            port: parsedPort,
            resolvedHost: resolved.host,
            resolvedPort: resolved.port,
            srvResolved: resolved.srvResolved,
            latencyMs: Date.now() - startedAt,
            version: statusData.version?.name || 'Unknown',
            protocol: statusData.version?.protocol ?? null,
            players: {
              online: statusData.players?.online ?? 0,
              max: statusData.players?.max ?? 0,
              sample: Array.isArray(statusData.players?.sample)
                ? statusData.players.sample.map((p) => p.name)
                : [],
            },
            motd: stripMinecraftFormatting(rawMotd),
            favicon: typeof statusData.favicon === 'string' ? statusData.favicon : null,
          });
        } else {
          finish({
            online: false,
            host: cleanHost,
            port: parsedPort,
            error: `Protocol error: ${err.message}`,
          });
        }
      }
    });

    socket.on('close', () => {
      if (!settled && statusData) {
        const rawMotd = flattenChatComponent(statusData.description);
        finish({
          online: true,
          host: cleanHost,
          port: parsedPort,
          resolvedHost: resolved.host,
          resolvedPort: resolved.port,
          srvResolved: resolved.srvResolved,
          latencyMs: Date.now() - startedAt,
          version: statusData.version?.name || 'Unknown',
          protocol: statusData.version?.protocol ?? null,
          players: {
            online: statusData.players?.online ?? 0,
            max: statusData.players?.max ?? 0,
            sample: Array.isArray(statusData.players?.sample)
              ? statusData.players.sample.map((p) => p.name)
              : [],
          },
          motd: stripMinecraftFormatting(rawMotd),
          favicon: typeof statusData.favicon === 'string' ? statusData.favicon : null,
        });
      }
    });
  });
}

module.exports = {
  pingJavaServer,
};
