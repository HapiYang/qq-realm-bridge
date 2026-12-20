/**
 * QQ 群 <-> Minecraft Realm 双向聊天桥
 *
 * Realms 侧没有任何网络出口（@minecraft/server-net 只在 BDS 存在），
 * 所以这里用一个真正的假人客户端连进 Realm，从协议层收发聊天包。
 *
 *   QQ群 <-> NapCat(OneBot v11 WS) <-> 本进程 <-> bedrock-protocol <-> Realm
 */
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { createClient } = require('bedrock-protocol');

const CFG_PATH = path.join(__dirname, 'config.json');
const cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));

const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN'), ...a);

// 判断是不是机器人自己。cfg.bot.username 是"请求用的名字"，
// 但 Realms 里显示的是微软账号的 Xbox 名（bot.gamertag），两个都要认。
function isSelf(name) {
  if (!name) return false;
  return name === cfg.bot.username || (!!cfg.bot.gamertag && name === cfg.bot.gamertag);
}

// —— 回声抑制：自己注入游戏的消息会以 chat 包回来，不能再转给 QQ ——
const injected = [];
function markInjected(text) {
  injected.push({ text, at: Date.now() });
  if (injected.length > 50) injected.shift();
}
function wasInjected(text) {
  const now = Date.now();
  while (injected.length && now - injected[0].at > 8000) injected.shift();
  return injected.some(x => x.text === text);
}

// uid -> 群名片/昵称，用来把 @QQ号 换成 @昵称（游戏里 @数字 没意义，还泄露 QQ 号）
const nickCache = new Map();

function clean(s) {
  // OneBot 配置为 messagePostFormat=array 时，message 是分段数组，
  // 直接 String() 会得到 "[object Object]"，这里按段摊平
  if (Array.isArray(s)) {
    s = s.map(seg => {
      if (typeof seg === 'string') return seg;
      switch (seg && seg.type) {
        case 'text': return seg.data?.text ?? '';
        case 'at': {
          const q = String(seg.data?.qq ?? '');
          if (!q || q === 'all') return '@全体成员 ';
          return `@${nickCache.get(q) || '某人'} `;
        }
        case 'image': return '[图片]';
        case 'face': return '[表情]';
        case 'reply': return '';
        default: return '';
      }
    }).join('');
  }
  return String(s || '')
    .replace(/@\d{5,}/g, '@某人')    // 兜底：残留的 @QQ号 一律不往游戏里送
    .replace(/§./g, '')              // 去 Bedrock 颜色码 §a §r 之类
    .replace(/\[CQ:[^\]]*\]/g, '')   // 去 CQ 码（图片/表情/at）
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* =======================  QQ 侧  ======================= */
let ws = null;
let qqReady = false;
let qqRetry = 5000;
let echoSeq = 0;
const pending = new Map();

// —— 待发队列：QQ 侧断开时不再直接丢掉，重连后补发 ——
const outbox = [];
const OUTBOX_MAX = 50, OUTBOX_TTL = 5 * 60 * 1000;

function connectQQ() {
  const url = cfg.qq.accessToken
    ? `${cfg.qq.ws}?access_token=${encodeURIComponent(cfg.qq.accessToken)}`
    : cfg.qq.ws;
  ws = new WebSocket(url);

  ws.on('open', () => {
    qqReady = true;
    qqRetry = 5000;
    log('[QQ] OneBot 已连接');
    // 补发断线期间攒下的消息（上下线提醒、游戏聊天）
    let sent = 0;
    while (outbox.length) {
      const m = outbox.shift();
      const late = Math.round((Date.now() - m.at) / 1000);
      if (late * 1000 > OUTBOX_TTL) continue;
      sendQQ('send_group_msg', {
        group_id: Number(cfg.qq.group),
        message: late > 30 ? `（${late} 秒前）${m.text}` : m.text
      });
      sent++;
    }
    if (sent) log('[QQ] 补发离线期间消息', sent, '条');
  });

  ws.on('message', raw => {
    let evt;
    try { evt = JSON.parse(raw.toString()); } catch { return; }
    if (evt.echo && pending.has(evt.echo)) { pending.delete(evt.echo); return; }
    onQQEvent(evt);
  });

  ws.on('close', () => {
    qqReady = false;
    log(`[QQ] 断开，${qqRetry / 1000}s 后重连`);
    setTimeout(connectQQ, qqRetry);
    qqRetry = Math.min(qqRetry * 2, 30000);
  });

  ws.on('error', e => log('[QQ] 错误:', e.message));
}

function sendQQ(action, params) {
  if (!qqReady) {
    if (action === 'send_group_msg' && params?.message) {
      outbox.push({ text: params.message, at: Date.now() });
      if (outbox.length > OUTBOX_MAX) outbox.shift();
    }
    return log('[QQ] 未连接，暂存待补发:', action);
  }
  const echo = `e${++echoSeq}`;
  pending.set(echo, Date.now());
  ws.send(JSON.stringify({ action, params, echo }));
}

function toQQ(text) {
  if (!cfg.qq.group) return;
  sendQQ('send_group_msg', { group_id: Number(cfg.qq.group), message: text });
}

// —— Realm 成员权限管理（QQ 管理员指令，走 Realms 官方 REST）——
const realmAdmin = require('./realm-admin')({
  cfg, log, toQQ,
  getOnlineNames: () => (typeof namesOnline === 'function' ? namesOnline() : [])
});

function onQQEvent(evt) {
  if (evt.post_type !== 'message' || evt.message_type !== 'group') return;
  if (String(evt.group_id) !== String(cfg.qq.group)) return;
  if (!cfg.switch.qq_to_mc) return;
  if (cfg.switch.qqSelfId && Number(evt.user_id) === Number(cfg.switch.qqSelfId)) return;

  let text = clean(evt.message ?? evt.raw_message);
  if (!text) return;

  // —— QQ 指令：查看在线玩家（支持 #在线 / !在线 / 在线 / 谁在线 / 人数 等）——
  const prefixed = /^[#!！/]/.test(text);
  const cmd = text.replace(/^[#!！/]/, '').trim();
  if (/^(在线|在线玩家|在线人数|谁在线|人数|玩家列表|list)$/i.test(cmd)) {
    replyOnline();
    return;
  }
  if (realmAdmin.handleCommand(cmd, evt, prefixed)) return;

  if (cfg.filter.blockPrefixes.some(p => text.startsWith(p))) return;
  if (cfg.filter.blockWords.some(w => text.includes(w))) return;

  const who = evt.sender?.card || evt.sender?.nickname || String(evt.user_id);
  if (evt.user_id) nickCache.set(String(evt.user_id), who);   // 供 @ 解析
  let line = `${who}: ${text}`;
  if (line.length > cfg.qq.maxLength) line = line.slice(0, cfg.qq.maxLength) + '…';

  pushToMC(line);
}

/* ============ 坐标信标（Realm 上装的行为包，每 10 秒往机器人发一行） ============
 * 格式：MAPDATA:名字|x|y|z|yaw|维度;名字|...
 * 走 sendMessage 输出通道，不进玩家的聊天栏，也不和 USF 抢 chatSend。
 */
let beaconSeen = false;
function parseMapData(msg) {
  const i = msg.indexOf('MAPDATA:');
  if (i < 0) return;
  let n = 0;
  for (const part of msg.slice(i + 8).split(';')) {
    const f = part.split('|');
    if (f.length < 6) continue;
    const name = clean(f[0]);
    if (!name || isSelf(name)) continue;
    const x = parseFloat(f[1]), y = parseFloat(f[2]), z = parseFloat(f[3]), yaw = parseFloat(f[4]);
    if (!isFinite(x) || !isFinite(z)) continue;
    posmap.set('beacon:' + name, {
      uuid: null, name, x, y, z,
      yaw: isFinite(yaw) ? yaw : 0, dim: f[5] || '', at: Date.now()
    });
    markOnline(name, null, null);   // 信标是全服 10 秒一报：player_list 漏 add 时靠它补上线提醒
    n++;
  }
  if (!n) return;
  if (!beaconSeen) { beaconSeen = true; log('[地图] 坐标信标已连上（本批', n, '人）'); }
  writeMap();
}

/* =======================  Minecraft 侧  ======================= */
const STATE_PATH = (cfg.site && cfg.site.statePath) || null;   // 可选：给网页读在线状态

// 把当前在线名单写给官网（写失败不影响桥接）
function writeState() {
  if (!STATE_PATH) return;
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify({
      online: mcReady,
      count: namesOnline().length,
      players: namesOnline(),
      botName: cfg.bot.gamertag || cfg.bot.username,
      joinedAt: mcReady ? joinedAt : null,
      updatedAt: Date.now()
    }));
  } catch (e) {}
}

let mc = null;
setInterval(writeState, 30000);
setInterval(() => { if (mcReady) writeMap(); }, 2000);   // 地图坐标每 2 秒落盘   // 心跳：让官网知道桥接还活着（90s 没更新才算掉线）
let mcReady = false;
let mcRetry = 3000;
let joinedAt = Date.now();   // 本连接进入世界的时刻，用于判断被踢时在线多久

// —— 在线玩家名单 ——
// 两条来源：(a) player_list 包 —— 精确，但 Realm 实测会漏 add（人在线、能聊天，名单里却没有）
//          (b) 坐标信标 MAPDATA —— 行为包每 10 秒全服上报，不受视野限制
// 只用 player_list 的后果：漏一次 add 之后，remove 也会因为 online 里查不到而被吞掉，
// 于是这个人的上下线从此永远静默。所以两条来源取并集，notice 保证一人只报一次进出。
const online = new Map();   // uuid 或 'beacon:<名字>' -> { name, xuid }
let listInited = false;     // 首次同步不刷上线提醒，否则会一次性刷一屏
let selfUuid = null;        // 机器人自己的 uuid，不列入名单
const notice = new Set();   // 已经发过「上线」的名字

function namesOnline() {
  return [...new Set([...online.values()].map(v => v.name))];
}

function markOnline(name, uuid, xuid) {
  if (!name || isSelf(name)) return;
  if (xuid) realmAdmin.learn(name, xuid);      // 记名字↔XUID，供成员权限指令用
  let key = null;
  for (const [k, v] of online) if (v.name === name) { key = k; break; }
  if (key === null) {
    online.set(uuid || ('beacon:' + name), { name, xuid: xuid || '' });
  } else if (uuid && key !== uuid) {
    const old = online.get(key);            // 信标占位被真 uuid 顶掉
    online.delete(key);
    online.set(uuid, { name, xuid: xuid || old?.xuid || '' });
  } else if (xuid) {
    online.get(key).xuid = xuid;
  }
  if (!listInited || notice.has(name)) return;
  notice.add(name);
  toQQ(`[${cfg.realm.serverLabel}] 🟢 ${name} 上线了（在线 ${namesOnline().length} 人）`);
  log('[MC] 上线:', name);
}

function markOffline(name) {
  if (!name) return;
  for (const [k, v] of online) if (v.name === name) online.delete(k);
  for (const [k, v] of posmap) if (v.name === name) posmap.delete(k);
  if (!notice.has(name)) return;
  notice.delete(name);
  toQQ(`[${cfg.realm.serverLabel}] 🔴 ${name} 下线了（在线 ${namesOnline().length} 人）`);
  log('[MC] 下线:', name);
}

// 首次名单同步：把当时在线的人都记成「已知」，不刷一屏上线提醒
function initList() {
  if (listInited) return;
  listInited = true;
  for (const v of online.values()) notice.add(v.name);
  log('[MC] 在线名单已同步:', namesOnline().length, '人');
}

// —— 网页地图：玩家实时坐标（给 /map.html 用）——
// add_player 带 uuid+坐标，move_player 只带 runtime_id+坐标，所以用 runtime_id 做键。
const MAP_PATH = (cfg.site && cfg.site.mapPath) || null;
const posmap = new Map();   // runtime_id -> { uuid, name, x, y, z, yaw, at }
const eidmap = new Map();   // entity_unique_id -> { uuid, name }（player_list 里带，用来认 move_player）
const KEEP_MS = 30 * 60 * 1000;   // 忘了多久算「很久没露面」
let botPos = null;                // 机器人自己的坐标 = 地图的«视野中心»

function writeMap() {
  if (!MAP_PATH) return;
  try {
    const now = Date.now();
    const best = new Map();                      // name -> 最新一条（实体包 / 信标包都往这汇）
    for (const [rid, p] of posmap) {
      if (now - p.at > KEEP_MS) { posmap.delete(rid); continue; }
      const cur = best.get(p.name);
      if (!cur || p.at > cur.at) best.set(p.name, p);
    }
    const players = [];
    for (const p of best.values()) {
      players.push({
        name: p.name,
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10,
        z: Math.round(p.z * 10) / 10,
        yaw: Math.round(p.yaw || 0),
        seen: Math.round((now - p.at) / 1000)          // 多少秒前的位置
      });
    }
    players.sort((a, b) => a.name.localeCompare(b.name));
    fs.writeFileSync(MAP_PATH, JSON.stringify({
      online: mcReady,
      count: players.length,
      players,
      bot: botPos,
      updatedAt: now
    }));
  } catch (e) {}
}

function replyOnline() {
  const names = namesOnline();
  const list = names.length ? names.join('、') : '（没有人）';
  toQQ(`[${cfg.realm.serverLabel}] 在线 ${names.length} 人: ${list}`);
  log('[QQ] 回复在线名单，共', names.length, '人');
}

function connectMC() {
  log('[MC] 正在连接 Realm…');
  online.clear();
  notice.clear();
  listInited = false;
  selfUuid = null;
  posmap.clear();
  eidmap.clear();
  const opts = {
    // Realms 分支：realms 里给 realmInvite / realmId / pickRealm 任一即可
    realms: cfg.realm.invite
      ? { realmInvite: cfg.realm.invite, pickRealm: realms => realms[0] }
      : { pickRealm: realms => realms.find(r => r.name === cfg.realm.pickRealm) || realms[0] },
    username: cfg.bot.username,
    profilesFolder: cfg.bot.profilesFolder,
    // raknet-native 需要 C++ 编译环境；这里用纯 JS 实现，聊天机器人足够
    raknetBackend: 'jsp-raknet',
    // 视野半径（区块）：网页地图只能看到客户端视野内的玩家，10 太窄，抬到 16
    viewDistance: 16,
    conLog: null,
    onMsaCode: data => {
      log('================ 需要登录微软账号 ================');
      log(` 打开 ${data.verification_uri}  输入代码: ${data.user_code}`);
      log(' 登录一次后 token 会缓存到 auth/ 目录，以后自动复用');
      log('=================================================');
    }
  };

  if (cfg.bot.version) opts.version = cfg.bot.version;   // 26.60 打完补丁后走这里
  if (cfg.bot.authTitle) opts.authTitle = cfg.bot.authTitle;  // 留空则用库默认通道

  try {
    mc = createClient(opts);
  } catch (e) {
    log('[MC] 建连失败:', e.message);
    return setTimeout(connectMC, mcRetry);
  }

  mc.on('spawn', () => {
    mcReady = true;
    joinedAt = Date.now();
    writeState();
    mcRetry = 3000;
    log('[MC] 已进入 Realm');
    // 探针已停用：26.60 下 command_request 会让 Realm 直接断连（见 ENABLE_TP_SCAN 注释）
    // setTimeout(() => sendCmd('/time query gametime'), 8000);
    // 名单包通常在 spawn 前就发完了，这里延时锁定，之后的变化才算上下线
    setTimeout(initList, 6000);
  });

  mc.on('text', packet => {
    if (typeof packet.message === 'string' && packet.message.includes('MAPDATA:')) {
      parseMapData(packet.message);              // 坐标信标（发给机器人的私有消息）
      return;
    }
    if (packet.type !== 'chat') return;          // 只转发玩家聊天，忽略 tip/system/popup
    if (!cfg.switch.mc_to_qq) return;
    const name = clean(packet.source_name);
    const msg = clean(packet.message);
    if (!msg) return;
    if (isSelf(name)) {
      // 过滤探针：服务器广播回来的内容若被改写（####），在这里能直接看到
      if (lastSent && msg.replace(/\s/g, '') !== lastSent.replace(/\s/g, '')) {
        log('[过滤探针] 发出:', lastSent.slice(0, 60), '| 服务器回显:', msg.slice(0, 60));
      }
      return;                                     // 自己说的不往回转
    }
    if (wasInjected(msg)) return;                // 自己刚灌进去的，不回声
    toQQ(`[${cfg.realm.serverLabel}] <${name}> ${msg}`);
    log('[MC->QQ]', name, ':', msg);
  });

  // —— 玩家上下线：player_list 的 add/remove 就是进出服信号 ——
  mc.on('player_list', p => {
    const recs = Array.isArray(p.records) ? p.records
      : Array.isArray(p.records?.records) ? p.records.records
        : [];

    for (const r of recs) {
      const name = clean(r.username);        // remove 记录通常不带名字，会是空串
      if (r.type === 'add') {
        if (isSelf(name)) { selfUuid = r.uuid; continue; }   // 自己不列入在线名单
        if (name && r.entity_unique_id !== undefined) eidmap.set(String(r.entity_unique_id), { uuid: r.uuid, name });
        markOnline(name, r.uuid, clean(r.xbox_user_id));
      } else if (r.type === 'remove') {
        let info = online.get(r.uuid);
        if (!info && name) info = { name };             // uuid 对不上时按名字兜底
        if (!info) { if (r.uuid === selfUuid) selfUuid = null; continue; }
        for (const [rid, v] of posmap) if (v.uuid === r.uuid) posmap.delete(rid);
        for (const [eid, v] of eidmap) if (v.uuid === r.uuid) eidmap.delete(eid);
        markOffline(info.name);
      }
    }

    if (mcReady) initList();
    writeState();
  });

  // —— 地图坐标：add_player 给 uuid+名字+初始坐标，move_player 持续更新 ——
  mc.on('add_player', p => {
    const name = clean(p.username);
    if (!name || isSelf(name)) return;
    eidmap.set(String(p.runtime_id), { uuid: p.uuid, name });
    posmap.set(String(p.runtime_id), {
      uuid: p.uuid, name,
      x: p.position?.x ?? 0, y: p.position?.y ?? 0, z: p.position?.z ?? 0,
      yaw: p.yaw ?? 0, at: Date.now()
    });
    writeMap();
  });

  mc.on('move_player', p => {
    if (!p.position) return;
    let rec = posmap.get(String(p.runtime_id));
    if (!rec) {
      const who = eidmap.get(String(p.runtime_id));
      if (!who) return;                                  // 还没对上名字，等下一包
      rec = { uuid: who.uuid, name: who.name, x: p.position.x, y: p.position.y, z: p.position.z, yaw: p.yaw || 0, at: Date.now() };
      posmap.set(String(p.runtime_id), rec);
      log('[地图] 首次定位:', who.name);
      return writeMap();
    }
    rec.x = p.position.x; rec.y = p.position.y; rec.z = p.position.z;
    if (typeof p.yaw === 'number') rec.yaw = p.yaw;
    rec.at = Date.now();
  });

  // —— 地图坐标（1.26 实测走这两条，没有 add_player / move_player）——
  // add_entity.unique_id == player_list.entity_unique_id，用它对出玩家名字；
  // move_entity_delta 的 x/y/z 是绝对坐标（float），rot_y 是 u8 角度（*360/256）。
  mc.on('start_game', p => {
    if (p.player_position) botPos = { x: p.player_position.x, y: p.player_position.y, z: p.player_position.z };
    log('[地图] 机器人坐标', botPos ? `${Math.round(botPos.x)}, ${Math.round(botPos.z)}` : '未知',
        '| 世界出生点', p.spawn_position ? `${Math.round(p.spawn_position.x)}, ${Math.round(p.spawn_position.z)}` : '未知');
    writeMap();
  });
  mc.on('chunk_radius_update', p => log('[地图] 服务端授予可视半径', p.chunk_radius, '区块'));

  let missLogged = 0;
  mc.on('add_entity', p => {
    const rid = String(p.runtime_id);
    const who = eidmap.get(rid) || eidmap.get(String(p.unique_id));
    if (!who) { missLogged++; return; }   // 绝大多数是生物，不是玩家
    eidmap.set(rid, who);
    if (!p.position) return;
    posmap.set(rid, {
      uuid: who.uuid, name: who.name,
      x: p.position.x, y: p.position.y, z: p.position.z,
      yaw: p.yaw ?? 0, at: Date.now()
    });
    writeMap();
  });

  mc.on('move_entity_delta', p => {
    const rid = String(p.runtime_entity_id);
    let rec = posmap.get(rid);
    if (!rec) {
      const who = eidmap.get(rid);
      if (!who || typeof p.x !== 'number') return;
      rec = { uuid: who.uuid, name: who.name, x: p.x, y: p.y ?? 0, z: p.z ?? 0, yaw: 0, at: Date.now() };
      posmap.set(rid, rec);
      log('[地图] 首次定位:', who.name);
      return writeMap();
    }
    if (typeof p.x === 'number') rec.x = p.x;
    if (typeof p.y === 'number') rec.y = p.y;
    if (typeof p.z === 'number') rec.z = p.z;
    if (typeof p.rot_y === 'number') rec.yaw = Math.round(p.rot_y * 360 / 256);
    rec.at = Date.now();
  });

  mc.on('command_output', p => {
    const txt = (p.output || []).map(o => [o.message_id, ...(o.parameters || [])].join(' ')).join(' | ');
    log('[扫描] 命令回执:', p.success_count, txt.slice(0, 200));
  });

  mc.on('kick', p => log('[MC] 被踢:', JSON.stringify(p), '| 本次在线', Math.round((Date.now() - joinedAt) / 1000), '秒'));
  mc.on('error', e => log('[MC] 错误:', e.message));
  mc.on('close', () => {
    // 以前这里 if(!mcReady) return，导致"没进服就断开"（登录失败、503、被封）
    // 之后永远不再重试，桥接就静默卡死了。进没进过服都要重连。
    log(mcReady ? '[MC] 连接断开，重新连' : '[MC] 未进服就断开，重新连');
    mcReady = false;
    writeState();
    setTimeout(connectMC, mcRetry);
    mcRetry = Math.min(mcRetry * 2, 60000);
  });
}

/* ============ 坐标扫描（C 方案·免传世界版） ============
 * 假人是普通客户端，只看得到视野内的实体。解法：让假人「轮流传送」到每个在线玩家身
 * 边（需要 Realm 里把 Chronos8986 设成操作员），它一落地，那人就进入视野，
 * move_entity_delta / add_entity 自然把坐标送上来。干净、不用重传世界。
 */
let scanTarget = null;
// 26.60 起 command_request 会直接把连接打断，且坐标信标包已能满足全图定位，
// 传送巡逻这条路正式停用。需要时可临时改回 true。
const ENABLE_TP_SCAN = false;
let scanAt = 0;
const scanTries = new Map();   // name -> { n, at }

function sendCmd(cmd) {
  if (!mcReady || !mc) return;
  try {
    mc.queue('command_request', {
      command: cmd,
      origin: {
        type: 'player',
        uuid: selfUuid || '00000000-0000-0000-0000-000000000000',
        request_id: 'mapscan',
        player_entity_id: 0
      },
      internal: false,
      version: '52'
    });
    log('[扫描] $', cmd);
  } catch (e) { log('[扫描] 命令发送失败:', e.message); }
}

setInterval(() => {
  if (!ENABLE_TP_SCAN) return;
  if (!mcReady) return;
  const now = Date.now();
  if (now - scanAt < 8000) return;          // 至少隔 8 秒，别刷屏
  const stale = [...online.values()].map(v => v.name).filter(n => {
    const rec = [...posmap.values()].find(p => p.name === n);
    if (rec && now - rec.at < 60000) return false;      // 1 分钟内更新过，够了
    const t = scanTries.get(n);
    if (t && t.n >= 3 && now - t.at < 600000) return false;   // 连挂 3 次，歇 10 分钟
    return true;
  });
  if (!stale.length) return;
  scanTarget = stale[0];
  scanAt = now;
  const t = scanTries.get(scanTarget) || { n: 0, at: 0 };
  scanTries.set(scanTarget, { n: t.n + 1, at: now });
  sendCmd(`/tp @s "${scanTarget}"`);
}, 3000);

let lastPush = 0;
let lastSent = '';   // 最近一次注入游戏的内容，用于比对服务器回显
function pushToMC(line) {
  if (!mcReady || !mc) return log('[MC] 未在游戏内，丢弃:', line);
  // QQ 群闲聊节奏比游戏快得多，不限流会把游戏内聊天刷爆
  if (Date.now() - lastPush < 1500) return log('[MC] 限流丢弃:', line);
  lastPush = Date.now();
  markInjected(line);
  try {
    // 1.26 协议新增 category 与 has_filtered_message，少一个服务器会踢。
    // has_filtered_message 必须 false + filtered_message 空串：
    // 实测设 true 会被服务端判定非法包直接踢（且踢人提示为空）。
    // 中文被客户端打成 #### 是 Realm 的文本过滤导致的，见下面说明。
    mc.queue('text', {
      needs_translation: false,
      category: 'authored',
      type: 'chat',
      source_name: cfg.bot.username,
      message: line,
      parameters: [],
      xuid: '',
      platform_chat_id: '',
      has_filtered_message: false,
      filtered_message: ''
    });
    lastSent = line;
    log('[MC<-QQ]', line);
  } catch (e) {
    log('[MC] 发送失败:', e.message);
  }
}

/* =======================  启动  ======================= */
if (!cfg.qq.group) log('⚠️  config.json 里 qq.group 还是 0，QQ 消息不会转发');
if (!/^https:\/\/realms\.gg\//.test(cfg.realm.invite || '') && !cfg.realm.pickRealm)
  log('⚠️  config.json 里 realm.invite 没填，将按 pickRealm 匹配');

connectQQ();
connectMC();

process.on('SIGINT', () => { log('退出'); process.exit(0); });
