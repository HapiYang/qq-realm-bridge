/**
 * Realm 成员权限管理（走 Realms 官方 REST，prismarine-realms）
 *
 * QQ 群管理员指令（config.json 里 qq.admins 白名单）：
 *   成员 / 成员列表 / 权限列表               —— 列出 Realm 成员 + 权限 + 在线状态（显示 Gamertag）
 *   设访客 <游戏ID|XUID>   设成员 <…>  设管理员 <…>  取消管理员 <…>
 *   移除 <…> / 踢出 <…>                       —— 移出成员（不再能进服）
 *   封禁 <…>  解封 <…>                        —— 黑名单
 *   默认访客 / 默认成员                        —— Realm 默认进服身份
 *   查 <名字>                                 —— 只查不设
 *
 * 显示名：Realms 成员接口只给 XUID（name 恒为 null）。
 * 名字来源两条：(1) 游戏内 player_list 的 xbox_user_id + username —— 一见到就记进 known-xuid.json
 *              (2) Xbox profile.xboxlive.com 按 XUID 查 Gamertag（prismarine-xbox-services 的
 *                  getProfile 拼的 xuids() 是错的会 404，这里直接走 xbox.request 用 xuid()）
 */
const fs = require('fs');
const path = require('path');
const { Authflow: PrismarineAuth, Titles } = require('prismarine-auth');
const { RealmAPI } = require('prismarine-realms');
const { XboxClient } = require('prismarine-xbox-services');

const CACHE = path.join(__dirname, 'known-xuid.json');
const PERM_LABEL = { VISITOR: '访客', MEMBER: '成员', OPERATOR: '管理员' };

module.exports = function createRealmAdmin({ cfg, log, toQQ, getOnlineNames }) {
  let names = {};
  try { names = JSON.parse(fs.readFileSync(CACHE, 'utf8')) || {}; } catch {}

  function saveCache() { try { fs.writeFileSync(CACHE, JSON.stringify(names, null, 1)); } catch {} }
  function learn(name, xuid) {
    if (!name || !xuid) return;
    const x = String(xuid);
    if (names[name] === x) return;
    names[name] = x;
    saveCache();
  }

  let apiPromise = null;
  let realmId = null;
  let xbox = null;
  async function getApi() {
    if (!apiPromise) {
      apiPromise = (async () => {
        const opts = {
          username: cfg.bot.username,
          profilesFolder: path.resolve(__dirname, cfg.bot.profilesFolder),
          flow: 'live',
          deviceType: 'Nintendo',
          authTitle: Titles.MinecraftNintendoSwitch
        };
        const authflow = new PrismarineAuth(opts.username, opts.profilesFolder, opts, () => {});
        xbox = new XboxClient(authflow);
        const api = RealmAPI.from(authflow, 'bedrock', { minecraftVersion: cfg.bot.version });
        const realms = await api.getRealms();
        const realm = realms.find(r => r.name === cfg.realm.pickRealm) || realms[0];
        if (!realm) throw new Error('找不到 Realm');
        realmId = realm.id;
        return api;
      })().catch(e => { apiPromise = null; throw e; });
    }
    await apiPromise;
    return apiPromise;
  }

  function nameOfXuid(xuid) {
    for (const [n, x] of Object.entries(names)) if (x === xuid) return n;
    return null;
  }

  // XUID -> Gamertag（Xbox profile，带缓存）
  async function gamertagOf(xuid) {
    const hit = nameOfXuid(xuid);
    if (hit) return hit;
    if (!xbox) return null;
    try {
      const r = await xbox.request('GET',
        `https://profile.xboxlive.com/users/xuid(${xuid})/profile/settings?settings=Gamertag`,
        { contractVersion: '2', timeout: 8000 });
      const pu = (r.profileUsers || [])[0] || {};
      const setting = (pu.settings || []).find(s => s.id === 'Gamertag');
      const gt = setting && setting.value;
      if (gt) { learn(gt, xuid); return gt; }
    } catch (e) {
      log('[Realm] 查 Gamertag 失败', xuid, String(e.message).slice(0, 80));
    }
    return null;
  }

  // 名字 / XUID -> XUID；名字未知时按 Gamertag 反查
  async function resolve(arg) {
    const s = String(arg || '').trim();
    if (/^\d{6,}$/.test(s)) return s;
    if (names[s]) return names[s];
    if (xbox) {
      try {
        const r = await xbox.request('GET',
          `https://profile.xboxlive.com/users/gt(${encodeURIComponent(s)})/profile/settings?settings=Gamertag`,
          { contractVersion: '2', timeout: 8000 });
        const pu = (r.profileUsers || [])[0] || {};
        if (pu.id) { learn(s, String(pu.id)); return String(pu.id); }
      } catch (e) {
        log('[Realm] Gamertag 反查失败', s, String(e.message).slice(0, 80));
      }
    }
    return null;
  }

  async function listMembers() {
    const api = await getApi();
    const inv = await api.rest.get(`/invites/${realmId}`);
    const online = new Set((getOnlineNames ? getOnlineNames() : []).map(n => n.toLowerCase()));
    const seen = new Set();
    const rows = [];
    for (const p of (inv.players || [])) {
      if (seen.has(p.uuid)) continue;
      seen.add(p.uuid);
      rows.push(p);
    }
    rows.sort((a, b) => (b.permission === 'OPERATOR') - (a.permission === 'OPERATOR') || (b.permission === 'MEMBER') - (a.permission === 'MEMBER'));
    const labels = await Promise.all(rows.map(async p => (await gamertagOf(p.uuid)) || `未知(${p.uuid})`));
    const lines = rows.map((p, i) => {
      const nm = labels[i];
      const on = online.has(nm.toLowerCase()) ? ' 🟢在线' : '';
      return `${p.role === 'Owner' ? '👑' : '·'} ${nm} — ${PERM_LABEL[p.permission] || p.permission}${on}`;
    });
    return `Realm「${cfg.realm.pickRealm || ''}」成员 ${rows.length} 人：\n${lines.join('\n')}`;
  }

  function explainRealmErr(e, arg) {
    const m = String(e && e.message || e);
    if (m.includes('6026') || m.includes('Operator gameplay permissions')) {
      return `${arg} 是 Realm 的管理员（Admin）角色：平台规定管理员必须保留「操作员」游戏权限，不能直接改成访客/成员。要降级得先让 Realm 主人（LengBaiKai）在游戏 Realm 成员页去掉他的管理员角色。`;
    }
    return `操作失败：${m.slice(0, 120)}`;
  }

  async function setPerm(arg, perm) {
    const xuid = await resolve(arg);
    const label = PERM_LABEL[perm];
    if (!xuid) return `查不到「${arg}」的 XUID（游戏ID 要写对；也可以直接写纯数字 XUID）`;
    const api = await getApi();
    try {
      await api.rest.put(`/worlds/${realmId}/userPermission`, { body: { permission: perm, xuid } });
    } catch (e) {
      log('[Realm] 设置权限失败', arg, perm, String(e && e.message).slice(0, 120));
      return explainRealmErr(e, arg);
    }
    if (perm === 'OPERATOR') {
      try { await api.rest.put(`/invites/${realmId}/invite/update`, { body: { invites: { [xuid]: 'OP' } } }); } catch {}
    } else {
      try { await api.rest.put(`/invites/${realmId}/invite/update`, { body: { invites: { [xuid]: 'DEOP' } } }); } catch {}
    }
    log('[Realm] 设置权限', arg, '->', perm, xuid);
    return `已把 ${arg}（${xuid}）设为${label}`;
  }

  async function kick(arg) {
    const xuid = await resolve(arg);
    if (!xuid) return `查不到「${arg}」的 XUID`;
    const api = await getApi();
    await api.rest.put(`/invites/${realmId}/invite/update`, { body: { invites: { [xuid]: 'REMOVE' } } });
    log('[Realm] 移除成员', arg, xuid);
    return `已把 ${arg}（${xuid}）移出 Realm`;
  }

  async function ban(arg) {
    const xuid = await resolve(arg);
    if (!xuid) return `查不到「${arg}」的 XUID`;
    const api = await getApi();
    await api.rest.post(`/worlds/${realmId}/blocklist/${xuid}`);
    log('[Realm] 封禁', arg, xuid);
    return `已封禁 ${arg}（${xuid}）`;
  }

  async function unban(arg) {
    const xuid = await resolve(arg);
    if (!xuid) return `查不到「${arg}」的 XUID`;
    const api = await getApi();
    await api.rest.delete(`/worlds/${realmId}/blocklist/${xuid}`);
    log('[Realm] 解封', arg, xuid);
    return `已解封 ${arg}（${xuid}）`;
  }

  async function setDefault(perm) {
    const api = await getApi();
    await api.rest.put(`/worlds/${realmId}/defaultPermission`, { body: { permission: perm } });
    log('[Realm] 默认权限 ->', perm);
    return `Realm 默认进服身份已设为${PERM_LABEL[perm]}（${perm}）`;
  }

  async function run(cmd) {
    let m;
    if (/^(成员(列表)?|权限(列表)?|成员权限)$/.test(cmd)) return listMembers();
    if ((m = cmd.match(/^(?:设)?(?:为)?访客\s+(.+)$/))) return setPerm(m[1].trim(), 'VISITOR');
    if ((m = cmd.match(/^(?:设|设为)?成员\s+(.+)$/)) && !/^成员列表/.test(cmd)) return setPerm(m[1].trim(), 'MEMBER');
    if ((m = cmd.match(/^(?:设|设为)?管理员\s+(.+)$/))) return setPerm(m[1].trim(), 'OPERATOR');
    if ((m = cmd.match(/^取消管理员\s+(.+)$/))) return setPerm(m[1].trim(), 'MEMBER');
    if ((m = cmd.match(/^(?:移除|踢出|移出)\s*(?:成员)?\s+(.+)$/))) return kick(m[1].trim());
    if ((m = cmd.match(/^封禁\s+(.+)$/))) return ban(m[1].trim());
    if ((m = cmd.match(/^解封\s+(.+)$/))) return unban(m[1].trim());
    if (/^默认访客$/.test(cmd)) return setDefault('VISITOR');
    if (/^默认成员$/.test(cmd)) return setDefault('MEMBER');
    if ((m = cmd.match(/^查(?:询)?\s+(.+)$/)) || (m = cmd.match(/^权限\s+(.+)$/))) {
      const xuid = await resolve(m[1].trim());
      return xuid ? `${m[1].trim()} 的 XUID = ${xuid}` : `查不到「${m[1].trim()}」的 XUID`;
    }
    return null;
  }

  const MENU = [
    '📖 游戏 / Realm 指令',
    '在线 —— 游戏里谁在线',
    '成员 —— Realm 成员名单（权限+在线，管理员）',
    '设访客 <游戏ID>｜设成员 <游戏ID>｜设管理员 <游戏ID>｜取消管理员 <游戏ID>',
    '移除 <游戏ID>｜封禁 <游戏ID>｜解封 <游戏ID>',
    '默认访客｜默认成员 —— Realm 默认进服身份',
    '查 <游戏ID> —— 查 XUID',
    '（# / ! / ！ 前缀可加可不加；游戏ID 即 Gamertag，也可写纯数字 XUID）'
  ].join('\n');

  const KNOWN = /^(菜单|帮助|指令|help|成员(列表)?|权限(列表)?|成员权限|(?:设|设为)?(?:为)?访客\s+\S+|(?:设|设为)?成员\s+\S+|(?:设|设为)?管理员\s+\S+|取消管理员\s+\S+|(?:移除|踢出|移出)\s*(?:成员)?\s+\S+|封禁\s+\S+|解封\s+\S+|默认访客|默认成员|查(?:询)?\s+\S+|权限\s+\S+)$/i;

  function handleCommand(cmd, evt) {
    // 只认长得像指令的消息，避免群聊误触发
    if (!KNOWN.test(cmd)) return false;
    if (/^(菜单|帮助|指令|help)$/i.test(cmd)) { toQQ(MENU); return true; }
    const admins = (cfg.qq.admins || []).map(String);
    if (!admins.includes(String(evt.user_id))) {
      toQQ('⚠️ Realm 成员管理指令只限管理员 QQ 使用');
      return true;
    }
    run(cmd)
      .then(t => { if (t) toQQ(t); })
      .catch(e => { log('[Realm] 指令失败:', e.message); toQQ(`操作失败：${String(e.message).slice(0, 120)}`); });
    return true;
  }

  return { handleCommand, learn };
};
