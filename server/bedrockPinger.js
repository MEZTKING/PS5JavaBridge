const dgram = require('dgram');
const crypto = require('crypto');

// Standard 16-byte RakNet offline magic sequence
const RAKNET_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');

function buildUnconnectedPingPacket() {
  const buf = Buffer.alloc(33);
  buf[0] = 0x01; // ID_UNCONNECTED_PING
  buf.writeBigUInt64BE(BigInt(Date.now()), 1);
  RAKNET_MAGIC.copy(buf, 9);
  crypto.randomBytes(8).copy(buf, 25);
  return buf;
}

function parseUnconnectedPongPacket(msg) {
  if (!Buffer.isBuffer(msg) || msg.length < 35) return null;
  if (msg[0] !== 0x1c) return null; // ID_UNCONNECTED_PONG

  const magicSlice = msg.subarray(17, 33);
  if (!magicSlice.equals(RAKNET_MAGIC)) return null;

  const strLen = msg.readUInt16BE(33);
  const rawInfo = msg.subarray(35, 35 + strLen).toString('utf8');
  const parts = rawInfo.split(';');

  return {
    rawInfo,
    edition: parts[0] || 'MCPE',
    motd1: (parts[1] || '').replace(/\u00a7[0-9a-fk-or]/gi, ''),
    protocol: Number(parts[2]) || null,
    version: parts[3] || 'Unknown',
    playersOnline: Number(parts[4]) || 0,
    playersMax: Number(parts[5]) || 0,
    serverGuid: parts[6] || '',
    motd2: (parts[7] || '').replace(/\u00a7[0-9a-fk-or]/gi, ''),
    gameMode: parts[8] || 'Survival',
    gameModeNumeric: Number(parts[9]) || 1,
    portV4: Number(parts[10]) || null,
    portV6: Number(parts[11]) || null,
  };
}

function pingBedrockServer(host = '127.0.0.1', port = 19132, timeoutMs = 3500) {
  const cleanHost = String(host || '127.0.0.1').trim();
  const targetPort = Number(port) || 19132;

  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const sentAt = Date.now();

    const timer = setTimeout(() => {
      finish({
        online: false,
        host: cleanHost,
        port: targetPort,
        error: `No RakNet Pong received from ${cleanHost}:${targetPort} within ${timeoutMs}ms`,
      });
    }, timeoutMs);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch (_) {}
      resolve(result);
    };

    socket.on('error', (err) => {
      finish({
        online: false,
        host: cleanHost,
        port: targetPort,
        error: err.message,
      });
    });

    socket.on('message', (msg, rinfo) => {
      const parsed = parseUnconnectedPongPacket(msg);
      if (!parsed) return;
      finish({
        online: true,
        host: cleanHost,
        port: targetPort,
        responderIp: rinfo.address,
        responderPort: rinfo.port,
        latencyMs: Math.max(1, Date.now() - sentAt),
        ...parsed,
      });
    });

    const packet = buildUnconnectedPingPacket();
    socket.send(packet, targetPort, cleanHost, (err) => {
      if (err) {
        finish({
          online: false,
          host: cleanHost,
          port: targetPort,
          error: err.message,
        });
      }
    });
  });
}

module.exports = {
  RAKNET_MAGIC,
  buildUnconnectedPingPacket,
  parseUnconnectedPongPacket,
  pingBedrockServer,
};
