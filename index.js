'use strict';

/**
 * subdock —— 单容器节点服务
 *
 * 设计原则（按实际需求定稿）：
 *   1. 零环境变量：平台上一个变量都不用配，全部写在下面的 CONFIG 里
 *   2. 数据面直连内核：客户端 → CF 边缘 → cloudflared → sing-box，不经过 Node
 *   3. Node 只管订阅：一个地址，按客户端 UA 自动输出 Clash / V2RayN / sing-box
 *
 * 端口分工：
 *   3000  Node   —— 只出订阅，流量极小
 *   3001  sing-box —— VLESS-WS，真正跑数据
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const VERSION = '3.1.0';

// ==================================================================
//  配置区：直接改这里，不需要在平台上加任何环境变量
// ==================================================================
const CONFIG = {
  // 节点 UUID。自己换一串也行，格式必须是 8-4-4-4-12
  UUID: '9122a0ff-74f4-476c-a3ae-7b8ec77b12a3',

  // Cloudflare 固定隧道。留空 → 自动使用临时隧道（域名每次重启变化）
  // 填了 token 之后，务必在 CF 后台把 Public Hostname 指向 http://127.0.0.1:3001
  ARGO_TOKEN: '',
  ARGO_DOMAIN: '',

  // 订阅路径与令牌。令牌留空 = 谁拿到地址都能订阅；填一串 = 需要带上才给
  SUB_PATH: '/sub',
  SUB_TOKEN: '',

  // 节点名前缀
  NODE_NAME: 'subdock',

  // WebSocket 路径。改完客户端要重新拉订阅
  WS_PATH: '/ws',

  // 客户端连接端口（CF 支持 443 / 2053）
  // 只留 443：2053 实测延迟常超过 1000ms，留着只会让客户端选错。
  // 需要备用端口时改成 '443,2053'
  PUBLIC_PORTS: '443',

  // 优选入口：客户端连这些 CF 前置域名，SNI/Host 仍是自己的隧道域名
  // 格式：域名 / 域名:端口 / 域名:端口#备注，多个用逗号分隔；留空 = 关闭
  // 例：'saas.sin.fan,cf.example.com:2053#移动'
  CF_HOSTS: 'saas.sin.fan',

  // 强制指定节点域名。留空 = 自动用隧道域名（一般不用填）
  PUBLIC_HOST: '',

  // 服务端多路复用。开 = 客户端开 mux 也能正常工作；关 = 只能靠客户端关 mux
  MULTIPLEX: '1',

  // 隧道协议。默认 http2：走内核 TCP 栈，CPU 开销低于用户态 QUIC，
  // 且部分机房对 UDP 长连接限速。实测 QUIC 更快时可改成 'quic'
  TUNNEL_PROTOCOL: 'http2',
  // 边缘 IP 版本：'4' / '6' / 'auto'。容器 IPv6 常常残缺，默认锁 4
  TUNNEL_IP_VERSION: '4',
};

// ==================================================================
//  以下一般不用动
// ==================================================================

// 平台可能注入 PORT（如 Railway/Northflank），必须跟随，否则监听端口与映射端口不一致
const PORT = Number(process.env.PORT || 3000);   // Node 订阅服务
const SINGBOX_PORT = 3001;                        // sing-box 数据面（cloudflared 直接指向这里）
const EARLY_DATA = 2048;
const EARLY_HEADER = 'Sec-WebSocket-Protocol';
// 服务端多路复用：开启后客户端开 mux 也能正常协商；设 0 可关闭
const MULTIPLEX = /^(1|true|yes|on)$/i.test(String(process.env.MULTIPLEX ?? CONFIG.MULTIPLEX ?? '1'));

const SINGBOX_BIN = process.env.SINGBOX_BIN || '/usr/local/bin/sing-box';
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || '/usr/local/bin/cloudflared';
const RUN_DIR = process.env.RUN_DIR || '/tmp';
const DISABLE_SINGBOX = /^(1|true|yes)$/i.test(String(process.env.DISABLE_SINGBOX || ''));
const DISABLE_TUNNEL = /^(1|true|yes)$/i.test(String(process.env.DISABLE_TUNNEL || ''));

/** 环境变量只在调试时覆盖，日常不用设 */
const pick = (key, fallback = '') => {
  const env = process.env[key];
  return env !== undefined && String(env).trim() !== '' ? String(env).trim() : fallback;
};

const UUID = pick('UUID', CONFIG.UUID);
const ARGO_TOKEN = pick('ARGO_TOKEN', CONFIG.ARGO_TOKEN);
const ARGO_DOMAIN = pick('ARGO_DOMAIN', CONFIG.ARGO_DOMAIN)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const SUB_PATH = (pick('SUB_PATH', CONFIG.SUB_PATH).replace(/\/+$/, '') || '/sub').replace(/^(?!\/)/, '/');
const RAW_SUB_TOKEN = pick('SUB_TOKEN', CONFIG.SUB_TOKEN);
const SUB_TOKEN = ['none', 'off', '0', 'false', '-'].includes(RAW_SUB_TOKEN.toLowerCase()) ? '' : RAW_SUB_TOKEN;
const NODE_NAME = pick('NODE_NAME', CONFIG.NODE_NAME);
// WebSocket 路径（需在 pick 定义之后求值）
const WS_PATH = (pick('WS_PATH', CONFIG.WS_PATH).replace(/\/+$/, '') || '/ws').replace(/^(?!\/)/, '/');
const PUBLIC_PORTS = pick('PUBLIC_PORTS', CONFIG.PUBLIC_PORTS)
  .split(',').map((s) => Number(s.trim())).filter((n) => n > 0 && n < 65536);
const PUBLIC_HOST = pick('PUBLIC_HOST', CONFIG.PUBLIC_HOST)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const TUNNEL_PROTOCOL = pick('TUNNEL_PROTOCOL', CONFIG.TUNNEL_PROTOCOL).toLowerCase();
const TUNNEL_IP_VERSION = pick('TUNNEL_IP_VERSION', CONFIG.TUNNEL_IP_VERSION).toLowerCase();

// 优选入口：支持 域名 / 域名:端口 / 域名:端口#备注
const CF_HOSTS = (() => {
  // 预置主节点名，避免自定义 #备注 与主节点撞名
  const names = new Set(PUBLIC_PORTS.map((p) => `${NODE_NAME}-${p}`));
  return pick('CF_HOSTS', CONFIG.CF_HOSTS)
    .split(',').map((s) => s.trim()).filter(Boolean)
    .filter((s) => !['none', 'off', '0', 'false'].includes(s.toLowerCase()))
    .map((raw, i) => {
      let item = raw;
      let label = '';
      const hash = item.indexOf('#');
      if (hash > 0) { label = item.slice(hash + 1).trim(); item = item.slice(0, hash).trim(); }
      let host = item;
      let port = 443;
      // 支持 [IPv6]:端口 与 域名:端口
      const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(item);
      const v4 = /^([^:]+):(\d+)$/.exec(item);
      if (v6) { host = v6[1]; port = Number(v6[2]); }   // 去掉方括号，Clash/sing-box 要裸地址
      else if (v4) { host = v4[1]; port = Number(v4[2]); }
      // 兜底：不带端口的 [2606:4700::1] 或 [2606:4700::1]#备注 也要剥掉方括号，
      // 否则 V2Ray 链接会拼成双层括号，Clash/sing-box 直接解析失败
      if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
      host = host.toLowerCase();
      if (!host || !(port > 0 && port < 65536)) return null;
      // 名称必须全局唯一：Clash 会吞掉重名节点，sing-box 遇到重复 tag 直接拒绝启动
      let name = label || `${NODE_NAME}-cf${i + 1}-${port}`;
      let n = 2;
      while (names.has(name)) { name = `${label || `${NODE_NAME}-cf${i + 1}`}-${port}-${n}`; n += 1; }
      names.add(name);
      return { host, port, name };
    })
    .filter(Boolean);
})();

const nowIso = () => new Date().toISOString();
// 同步写 fd：崩溃时日志不会被缓冲吞掉
const log = (...a) => { try { fs.writeSync(1, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };
const warn = (...a) => { try { fs.writeSync(2, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };

// 临时隧道启动后解析出来的域名
let tunnelDomain = ARGO_DOMAIN;
// cloudflared 日志尾部缓冲，用于跨 chunk 匹配临时隧道域名
let cfBuf = '';

// ==================================================================
//  sing-box
// ==================================================================

function buildSingboxConfig() {
  return {
    log: { level: 'warn', timestamp: true },
    inbounds: [{
      type: 'vless',
      tag: 'vless-ws',
      listen: '127.0.0.1',
      listen_port: SINGBOX_PORT,
      users: [{ uuid: UUID }],
      // 服务端开启多路复用：客户端（Xray/sing-box）开 mux 时才能真正协商成功。
      // 不开的话，客户端发出的 mux 帧会被当成普通数据，表现为速度忽快忽慢。
      // 未开 mux 的客户端不受影响，照常可用。
      multiplex: MULTIPLEX ? { enabled: true, padding: false } : { enabled: false },
      transport: {
        type: 'ws',
        path: WS_PATH,
        max_early_data: EARLY_DATA,
        early_data_header_name: EARLY_HEADER,
      },
    }],
    // 不要加 domain_strategy：1.12 弃用、1.14 已移除，写了会导致 check 失败
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
}

// ==================================================================
//  订阅
// ==================================================================

function stripPort(h) {
  const raw = String(h || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  const i = raw.lastIndexOf(':');
  return i > 0 && raw.indexOf(':') === i ? raw.slice(0, i) : raw;
}

/**
 * 入口域名：必须是隧道域名。
 * 隧道还没就绪时不能退回请求 Host —— 那是平台域名，Node 已不转发 WebSocket，
 * 客户端拿到这种节点只会静默失败，所以宁可直接 503。
 */
function entryHost(reqHost) {
  if (PUBLIC_HOST) return PUBLIC_HOST;
  if (tunnelDomain) return tunnelDomain;
  return DISABLE_TUNNEL ? stripPort(reqHost) : '';
}

function buildNodes(reqHost) {
  const host = entryHost(reqHost);
  if (!host) return [];

  // 优选节点排在前面：国内以它为主，客户端列表里一眼能选到
  const nodes = CF_HOSTS.map((cf) => ({
    name: cf.name,
    server: cf.host,
    port: cf.port,
    sni: host,
    hostHeader: host,
    wsPath: WS_PATH,
    uuid: UUID,
  }));

  // 兜底：直连隧道域名的节点
  for (const port of PUBLIC_PORTS) {
    nodes.push({
      name: `${NODE_NAME}-${port}`,
      server: host,
      port,
      sni: host,
      hostHeader: host,
      wsPath: WS_PATH,
      uuid: UUID,
    });
  }
  return nodes;
}

function prune(v) {
  if (Array.isArray(v)) {
    const a = v.map(prune).filter((x) => x !== undefined);
    return a.length ? a : undefined;
  }
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = prune(x);
      if (c !== undefined) o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  if (v === null || v === undefined || v === '') return undefined;
  return v;
}

// 极简 YAML 输出：Clash 配置结构固定，不需要通用 YAML 库（省掉整个 npm 依赖）
function yamlScalar(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  if (s === '') return '""';
  const needQuote = /[:#[\]{}&*!|>'"%@,`]/.test(s) || /^\s|\s$/.test(s) || /^[-?]/.test(s);
  if (!needQuote) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function toYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === 'object') {
        const inner = toYaml(item, indent + 2).split('\n');
        return `${pad}- ${inner[0].slice(indent + 2)}${inner.length > 1 ? `\n${inner.slice(1).join('\n')}` : ''}`;
      }
      return `${pad}- ${yamlScalar(item)}`;
    }).join('\n');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([k, v]) => {
      const key = yamlScalar(k);
      if (v && typeof v === 'object') {
        if (Array.isArray(v) && v.length === 0) return `${pad}${key}: []`;
        if (!Array.isArray(v) && Object.keys(v).length === 0) return `${pad}${key}: {}`;
        return `${pad}${key}:\n${toYaml(v, indent + 2)}`;
      }
      return `${pad}${key}: ${yamlScalar(v)}`;
    }).join('\n');
  }
  return `${pad}${yamlScalar(value)}`;
}

function buildClash(nodes) {
  const proxies = nodes.map((n) => prune({
    name: n.name,
    type: 'vless',
    server: n.server,
    port: n.port,
    uuid: n.uuid,
    udp: true,
    tls: true,
    network: 'ws',
    servername: n.sni,
    // WS 只能走 HTTP/1.1，显式声明可省一次 ALPN 协商回退
    alpn: ['http/1.1'],
    'skip-cert-verify': false,
    'client-fingerprint': 'chrome',
    'ws-opts': {
      // 早数据由下面两个字段表达，path 保持纯路径即可
      path: n.wsPath,
      headers: { Host: n.hostHeader },
      'max-early-data': EARLY_DATA,
      'early-data-header-name': EARLY_HEADER,
    },
  }));
  const names = proxies.map((p) => p.name);
  return toYaml(prune({
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    ipv6: false,
    'unified-delay': true,
    'tcp-concurrent': true,
    dns: {
      enable: true,
      ipv6: false,
      'default-nameserver': ['223.5.5.5', '1.1.1.1'],
      nameserver: ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query'],
    },
    proxies,
    'proxy-groups': [
      { name: '🚀 节点选择', type: 'select', proxies: ['♻️ 自动选择'].concat(names, ['DIRECT']) },
      { name: '♻️ 自动选择', type: 'url-test', url: 'http://www.gstatic.com/generate_204', interval: 300, tolerance: 50, proxies: names },
    ],
    rules: [
      'DOMAIN-SUFFIX,local,DIRECT',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT',
      'MATCH,🚀 节点选择',
    ],
  }));
}

function buildV2ray(nodes) {
  return nodes.map((n) => {
    const q = new URLSearchParams({
      encryption: 'none',
      security: 'tls',
      sni: n.sni,
      alpn: 'http/1.1',
      fp: 'chrome',
      type: 'ws',
      host: n.hostHeader,
      path: `${n.wsPath}?ed=${EARLY_DATA}`,
    });
    // URI 里的 IPv6 必须带方括号，Clash/sing-box 的 server 字段则要裸地址
    const hostPart = n.server.includes(':') ? `[${n.server}]` : n.server;
    return `vless://${n.uuid}@${hostPart}:${n.port}?${q.toString()}#${encodeURIComponent(n.name)}`;
  }).join('\n') + '\n';
}

function buildSingbox(nodes) {
  const outbounds = nodes.map((n) => ({
    type: 'vless',
    tag: n.name,
    server: n.server,
    server_port: n.port,
    uuid: n.uuid,
    tls: {
      enabled: true,
      server_name: n.sni,
      alpn: ['http/1.1'],
      utls: { enabled: true, fingerprint: 'chrome' },
    },
    transport: {
      type: 'ws',
      path: n.wsPath,
      headers: { Host: n.hostHeader },
      max_early_data: EARLY_DATA,
      early_data_header_name: EARLY_HEADER,
    },
  }));
  const tags = outbounds.map((o) => o.tag);
  outbounds.push({ type: 'selector', tag: 'proxy', outbounds: ['auto'].concat(tags), default: 'auto' });
  outbounds.push({ type: 'urltest', tag: 'auto', outbounds: tags, url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 });
  outbounds.push({ type: 'direct', tag: 'direct' });
  return {
    log: { level: 'info', timestamp: true },
    // sing-box 1.13+ 要求：出站 server 是域名时必须有 default_domain_resolver
    dns: {
      servers: [{ tag: 'dns-local', type: 'local' }],
      final: 'dns-local',
    },
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }],
    outbounds,
    route: {
      rules: [{ action: 'sniff' }],
      final: 'proxy',
      default_domain_resolver: 'dns-local',
      auto_detect_interface: true,
    },
  };
}

function detectTarget(req, url) {
  const forced = String(url.searchParams.get('target') || '').trim().toLowerCase();
  if (['clash', 'mihomo', 'clash-meta'].includes(forced)) return 'clash';
  if (['singbox', 'sing-box', 'sb'].includes(forced)) return 'singbox';
  if (['v2rayn', 'v2ray', 'base64'].includes(forced)) return 'v2rayn';
  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/clash|mihomo|stash|verge/.test(ua)) return 'clash';
  if (/sing-?box|sagernet|sfa|sfi|sfm|sft/.test(ua)) return 'singbox';
  return 'v2rayn';
}

function subscriptionPath() {
  return SUB_TOKEN ? `${SUB_PATH}/${SUB_TOKEN}` : SUB_PATH;
}

// ==================================================================
//  子进程
// ==================================================================

let shuttingDown = false;
let singboxProc = null;
let cloudflaredProc = null;
let singboxTimer = null;
let cloudflaredTimer = null;
let singboxFails = 0;
let cloudflaredFails = 0;

/** 指数退避：3s → 6s → 12s → … 上限 60s，避免崩溃时每 3 秒狂拉起吃满 CPU */
const backoff = (fails) => Math.min(3000 * (2 ** Math.max(0, fails - 1)), 60000);

function startSingbox() {
  if (DISABLE_SINGBOX) {
    log('DISABLE_SINGBOX=1，跳过 sing-box');
    return;
  }
  const cfgPath = path.join(RUN_DIR, 'sing-box.json');
  const cfg = buildSingboxConfig();
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const r = spawnSync(SINGBOX_BIN, ['check', '-c', cfgPath], { encoding: 'utf8', timeout: 15000 });
  if (r.error || r.status !== 0) {
    warn('sing-box 配置校验失败，进程退出');
    if (r.error) warn(`  ${r.error.message}`);
    warn(String((r.stderr || '') + (r.stdout || '')).trim() || '(无输出)');
    warn(`配置：${JSON.stringify(cfg).slice(0, 600)}`);
    process.exit(1);
  }
  log('sing-box 配置校验通过');

  const startedAt = Date.now();
  singboxProc = spawn(SINGBOX_BIN, ['run', '-c', cfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // 256MB 小内存：限制 Go 运行时堆，避免和 Node 抢内存被 OOM Killer 杀掉
    // 上限总和压在 220MiB 以内，容器只有 256MB
    env: { ...process.env, GOMEMLIMIT: '96MiB', GOGC: '50' },
  });
  singboxProc.stdout.on('data', (d) => process.stdout.write(`[sing-box] ${d}`));
  singboxProc.stderr.on('data', (d) => process.stderr.write(`[sing-box] ${d}`));
  singboxProc.on('error', (e) => warn(`无法启动 sing-box：${e.message}`));
  singboxProc.on('exit', (code, signal) => {
    singboxProc = null;
    if (shuttingDown) return;
    // 稳定运行超过 60 秒才算一次正常退出，重新计数
    singboxFails = Date.now() - startedAt > 60000 ? 1 : singboxFails + 1;
    const wait = backoff(singboxFails);
    warn(`sing-box 退出（code=${code} signal=${signal}），${Math.round(wait / 1000)} 秒后重启（连续第 ${singboxFails} 次）`);
    singboxTimer = setTimeout(startSingbox, wait);
  });
  log(`sing-box 已启动：127.0.0.1:${SINGBOX_PORT}${WS_PATH}（数据面，直接对客户端）`);
}

function startCloudflared() {
  if (DISABLE_TUNNEL) {
    log('DISABLE_TUNNEL=1，跳过隧道');
    return;
  }
  // 数据面直连 sing-box：不再经过 Node
  const target = `http://127.0.0.1:${SINGBOX_PORT}`;
  // 容器网络常对 UDP 限速、IPv6 残缺，这两个参数可按需覆盖
  const extra = [];
  if (['auto', 'http2', 'quic'].includes(TUNNEL_PROTOCOL)) extra.push('--protocol', TUNNEL_PROTOCOL);
  if (['4', '6', 'auto'].includes(TUNNEL_IP_VERSION)) extra.push('--edge-ip-version', TUNNEL_IP_VERSION);

  const args = ARGO_TOKEN
    ? ['tunnel', '--no-autoupdate', ...extra, 'run', '--token', ARGO_TOKEN]
    : ['tunnel', '--no-autoupdate', ...extra, '--url', target];

  const startedAt = Date.now();
  cloudflaredProc = spawn(CLOUDFLARED_BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    // cloudflared 空载就占 25-35MB，压到 40MiB 会让它在 0.1 vCPU 上频繁 GC
    env: { ...process.env, GOMEMLIMIT: '64MiB', GOGC: '50' },
  });
  cloudflaredProc.stdout.on('data', (d) => process.stdout.write(`[cloudflared] ${d}`));
  cloudflaredProc.stderr.on('data', (d) => {
    const text = String(d);
    process.stderr.write(`[cloudflared] ${text}`);
    if (!ARGO_TOKEN && !tunnelDomain) {
      // URL 可能被拆到两个 chunk 里，保留尾部再匹配，避免永久匹配不到
      cfBuf = (cfBuf + text).slice(-4096);
      const m = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i.exec(cfBuf);
      if (m) {
        tunnelDomain = m[1];
        log(`临时隧道域名：${tunnelDomain}（重启会变，长期用请配固定隧道）`);
      }
    }
  });
  cloudflaredProc.on('error', (e) => warn(`无法启动 cloudflared：${e.message}`));
  cloudflaredProc.on('exit', (code, signal) => {
    cloudflaredProc = null;
    if (shuttingDown) return;
    cloudflaredFails = Date.now() - startedAt > 60000 ? 1 : cloudflaredFails + 1;
    const wait = backoff(cloudflaredFails);
    warn(`cloudflared 退出（code=${code} signal=${signal}），${Math.round(wait / 1000)} 秒后重启（连续第 ${cloudflaredFails} 次）`);
    // 临时隧道换了进程就会换域名，先清空，避免订阅继续发旧域名
    if (!ARGO_TOKEN) {
      tunnelDomain = '';
      cfBuf = '';
    }
    cloudflaredTimer = setTimeout(startCloudflared, wait);
  });

  if (ARGO_TOKEN) {
    log('cloudflared 已启动（固定隧道）');
    log(`重要：CF 后台的 Public Hostname 必须指向 http://127.0.0.1:${SINGBOX_PORT}`);
  } else {
    log(`cloudflared 已启动（临时隧道）→ 回源 ${target}`);
  }
}

// ==================================================================
//  HTTP（只服务订阅）
// ==================================================================

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, headers));
  res.end(buf);
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(res, 400, 'bad request'); }
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (p === '/healthz') {
    // 公网可访问：只回状态码，不带任何服务特征（内核挂了必须 503，否则平台不会自愈）
    const kernelDown = !DISABLE_SINGBOX && !singboxProc;
    return send(res, kernelDown ? 503 : 200,
      JSON.stringify({ status: kernelDown ? 'error' : 'ok' }),
      { 'Content-Type': 'application/json; charset=utf-8' });
  }

  if (p === '/') {
    // 公网根路径会同时被平台巡检和扫描器访问，这里不放任何服务特征
    return send(res, 200, 'ok\n');
  }

  if (p === subscriptionPath()) {
    const nodes = buildNodes(req.headers.host);
    if (!nodes.length) {
      return send(res, 503, 'service initializing\n');
    }
    const target = detectTarget(req, url);
    if (target === 'clash') {
      return send(res, 200, buildClash(nodes), { 'Content-Type': 'text/yaml; charset=utf-8' });
    }
    if (target === 'singbox') {
      return send(res, 200, JSON.stringify(buildSingbox(nodes), null, 2), { 'Content-Type': 'application/json; charset=utf-8' });
    }
    return send(res, 200, Buffer.from(buildV2ray(nodes), 'utf8').toString('base64'));
  }

  return send(res, 404, 'not found');
});

// 数据面应该直连 3001；若有 WebSocket 打到 3000，多半是 CF 的 hostname 还指着 3000
let upgradeWarned = false;
server.on('upgrade', (req, socket) => {
  try { socket.destroy(); } catch (_) { /* ignore */ }
  if (upgradeWarned) return;
  upgradeWarned = true;
  warn(`收到发往 ${PORT} 的 WebSocket：数据面应直连 ${SINGBOX_PORT}，`
    + `请把 Cloudflare 的 Public Hostname 改成 http://127.0.0.1:${SINGBOX_PORT}`);
});

// ==================================================================
//  启停
// ==================================================================

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭`);
  if (singboxTimer) clearTimeout(singboxTimer);
  if (cloudflaredTimer) clearTimeout(cloudflaredTimer);
  for (const c of [singboxProc, cloudflaredProc]) {
    if (c) { try { c.kill('SIGTERM'); } catch (_) { /* ignore */ } }
  }
  server.close(() => { log('已停止'); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// 订阅服务不该因为单个请求出错就整容器重启（会连带内核一起挂）
process.on('uncaughtException', (e) => { warn('未捕获异常（继续运行）：', e && e.stack ? e.stack : e); });
process.on('unhandledRejection', (e) => { warn('未处理的 Promise 拒绝：', e && e.stack ? e.stack : e); });

function main() {
  if (process.argv.includes('--print-config')) {
    process.stdout.write(JSON.stringify(buildSingboxConfig(), null, 2));
    return;
  }

  log(`参数：uuid=${UUID.slice(0, 8)}… path=${WS_PATH} sub=${subscriptionPath()}`);
  log(`入口：${ARGO_TOKEN ? `固定隧道 ${ARGO_DOMAIN || '(缺 ARGO_DOMAIN)'}` : '临时隧道'}`);
  // 变量没生效时最常见的表现是「配了 token 日志却还写临时隧道」，这里把读取结果打出来
  log(`隧道参数：ARGO_TOKEN=${ARGO_TOKEN ? `${ARGO_TOKEN.slice(0, 6)}…（共 ${ARGO_TOKEN.length} 字符）` : '未读取到'}`
    + ` ARGO_DOMAIN=${ARGO_DOMAIN || '未读取到'}`);
  if (PUBLIC_HOST) log(`节点域名：${PUBLIC_HOST}（PUBLIC_HOST 指定）`);
  if (CF_HOSTS.length) log(`优选入口：${CF_HOSTS.map((c) => `${c.host}:${c.port}`).join(', ')}`);
  else log('优选入口：关闭（CF_HOSTS 为空）');
  if (ARGO_TOKEN && !ARGO_DOMAIN) {
    warn('已填 ARGO_TOKEN 但没填 ARGO_DOMAIN：节点地址无法生成，订阅会返回 503');
  }

  startSingbox();
  startCloudflared();

  server.listen(PORT, '0.0.0.0', () => {
    log(`subdock ${VERSION} 已启动：http://0.0.0.0:${PORT}（仅订阅）`);
  });
}

main();
