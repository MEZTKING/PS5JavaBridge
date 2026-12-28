const dgram = require('dgram');
const dns = require('dns').promises;
const EventEmitter = require('events');
const { RAKNET_MAGIC } = require('./bedrockPinger');

/**
 * Phantom-style PS5 LAN Relay:
 * Listens on local UDP 19132 (so PS5 detects it automatically in Friends -> LAN Games)
 * and transparently proxies RakNet discovery + game traffic to any remote GeyserMC/Bedrock server.
 */
class LanRelay extends EventEmitter {
  constructor() {
    super();
    this.localSocket = null;
    this.running = false;
    this.config = null;
    this.resolvedRemoteIp = null;
    this.sessions = new Map(); // clientKey -> { socket, address, port, lastSeen, packetsIn, packetsOut }
    this.cleanupTimer = null;
    this.stats = {
      startedAt: null,
      lanPingsReceived: 0,
      packetsToRemote: 0,
      packetsToClient: 0,
      bytesRelayed: 0,
      lastPongInfo: null,
    };
  }

  log(level, message) {
    this.emit('log', {
      source: 'lan-relay',
      level,
      timestamp: new Date().toISOString(),
      message,
    });
  }

  rewritePongPacket(msg, localPort, config) {
    if (!Buffer.isBuffer(msg) || msg.length < 35 || msg[0] !== 0x1c) {
      return msg;
    }
    if (!msg.subarray(17, 33).equals(RAKNET_MAGIC)) {
      return msg;
    }
    try {
      const strLen = msg.readUInt16BE(33);
      const rawInfo = msg.subarray(35, 35 + strLen).toString('utf8');
      const parts = rawInfo.split(';');
      if (parts.length < 10) return msg;

      if (config.overrideMotd) {
        if (config.customMotd1) parts[1] = config.customMotd1;
        if (config.customMotd2) parts[7] = config.customMotd2;
      }

      // Ensure advertised IPv4/IPv6 ports point back to our local LAN port so PS5 connects to us
      parts[10] = String(localPort);
      if (parts.length > 11) {
        parts[11] = String(localPort + 1);
      }

      const newInfo = parts.join(';');
      const infoBuf = Buffer.from(newInfo, 'utf8');
      const out = Buffer.alloc(35 + infoBuf.length);
      msg.copy(out, 0, 0, 33);
      out.writeUInt16BE(infoBuf.length, 33);
      infoBuf.copy(out, 35);

      this.stats.lastPongInfo = {
        motd1: (parts[1] || '').replace(/\u00a7[0-9a-fk-or]/gi, ''),
        version: parts[3] || '',
        playersOnline: Number(parts[4]) || 0,
        playersMax: Number(parts[5]) || 0,
        motd2: (parts[7] || '').replace(/\u00a7[0-9a-fk-or]/gi, ''),
      };
      return out;
    } catch (_) {
      return msg;
    }
  }

  getOrCreateSession(clientAddress, clientPort) {
    const key = `${clientAddress}:${clientPort}`;
    let session = this.sessions.get(key);
    if (session) {
      session.lastSeen = Date.now();
      return session;
    }

    const upstream = dgram.createSocket('udp4');
    session = {
      key,
      address: clientAddress,
      port: clientPort,
      socket: upstream,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      packetsIn: 0,
      packetsOut: 0,
    };

    upstream.on('message', (remoteMsg) => {
      if (!this.running || !this.localSocket) return;
      session.lastSeen = Date.now();
      session.packetsIn++;
      this.stats.packetsToClient++;
      this.stats.bytesRelayed += remoteMsg.length;

      const outgoing =
        remoteMsg[0] === 0x1c
          ? this.rewritePongPacket(remoteMsg, this.config.localPort, this.config)
          : remoteMsg;

      this.localSocket.send(outgoing, clientPort, clientAddress, (err) => {
        if (err) {
          this.log('warn', `Failed sending packet back to ${key}: ${err.message}`);
        }
      });
    });

    upstream.on('error', (err) => {
      this.log('warn', `Upstream UDP error for ${key}: ${err.message}`);
    });

    this.sessions.set(key, session);
    this.log('info', `New PS5/LAN Bedrock client session opened from ${key}`);
    this.emit('status', this.getStatus());
    return session;
  }

  async start(options) {
    if (this.running) {
      await this.stop();
    }

    const remoteHost = String(options.remoteHost || '').trim();
    const remotePort = Number(options.remotePort) || 19132;
    const localPort = Number(options.localPort) || 19132;
    if (!remoteHost) {
      throw new Error('Remote Bedrock/Geyser server host is required for LAN Relay.');
    }

    // Resolve remote hostname to IPv4
    const lookup = await dns.lookup(remoteHost, { family: 4 });
    this.resolvedRemoteIp = lookup.address;

    this.config = {
      remoteHost,
      remotePort,
      localPort,
      customMotd1: options.customMotd1 || 'PS5 LAN Relay',
      customMotd2: options.customMotd2 || remoteHost,
      overrideMotd: Boolean(options.overrideMotd),
    };

    this.stats = {
      startedAt: Date.now(),
      lanPingsReceived: 0,
      packetsToRemote: 0,
      packetsToClient: 0,
      bytesRelayed: 0,
      lastPongInfo: null,
    };

    await new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

      const onBindError = (err) => {
        try { sock.close(); } catch (_) {}
        if (err.code === 'EADDRINUSE') {
          reject(
            new Error(
              `UDP port ${localPort} is already in use (stop Local GeyserMC first if both use port ${localPort}).`
            )
          );
        } else {
          reject(err);
        }
      };

      sock.once('error', onBindError);

      sock.on('listening', () => {
        sock.removeListener('error', onBindError);
        try {
          sock.setBroadcast(true);
        } catch (_) {}
        this.localSocket = sock;
        this.running = true;

        sock.on('error', (err) => {
          this.log('error', `LAN Relay socket error: ${err.message}`);
        });

        sock.on('message', (msg, rinfo) => {
          if (!this.running) return;
          if (msg.length > 0 && (msg[0] === 0x01 || msg[0] === 0x02)) {
            this.stats.lanPingsReceived++;
          }
          const session = this.getOrCreateSession(rinfo.address, rinfo.port);
          session.packetsOut++;
          this.stats.packetsToRemote++;
          this.stats.bytesRelayed += msg.length;

          session.socket.send(msg, remotePort, this.resolvedRemoteIp, (err) => {
            if (err) {
              this.log('warn', `Failed forwarding packet to ${this.resolvedRemoteIp}:${remotePort}: ${err.message}`);
            }
          });
        });

        this.cleanupTimer = setInterval(() => {
          const now = Date.now();
          let removed = false;
          for (const [key, session] of this.sessions.entries()) {
            if (now - session.lastSeen > 60000) {
              try { session.socket.close(); } catch (_) {}
              this.sessions.delete(key);
              removed = true;
            }
          }
          if (removed) this.emit('status', this.getStatus());
        }, 15000);

        this.log(
          'info',
          `PS5 LAN Relay started on UDP 0.0.0.0:${localPort} -> ${remoteHost} (${this.resolvedRemoteIp}:${remotePort})`
        );
        this.emit('status', this.getStatus());
        resolve();
      });

      sock.bind(localPort, '0.0.0.0');
    });

    return this.getStatus();
  }

  async stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const session of this.sessions.values()) {
      try { session.socket.close(); } catch (_) {}
    }
    this.sessions.clear();

    if (this.localSocket) {
      const sock = this.localSocket;
      this.localSocket = null;
      await new Promise((resolve) => {
        try {
          sock.close(() => resolve());
        } catch (_) {
          resolve();
        }
      });
    }

    if (this.running) {
      this.running = false;
      this.log('info', 'PS5 LAN Relay stopped.');
      this.emit('status', this.getStatus());
    }
    return this.getStatus();
  }

  getStatus() {
    return {
      running: this.running,
      config: this.config,
      resolvedRemoteIp: this.resolvedRemoteIp,
      activeClients: Array.from(this.sessions.values()).map((s) => ({
        address: s.address,
        port: s.port,
        connectedAt: s.connectedAt,
        lastSeen: s.lastSeen,
        packetsIn: s.packetsIn,
        packetsOut: s.packetsOut,
      })),
      stats: { ...this.stats },
    };
  }
}

module.exports = { LanRelay };
