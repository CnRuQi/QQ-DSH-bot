const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('REACT_V2_PATCH')) {
  console.log('already patched');
  process.exit(0);
}

// 1) Inject emoji-like table + side-effect extractor ({react:...} & {poke}) before sendReply
const sendAnchor = '  function sendReply(frame, text) {';
if (!s.includes(sendAnchor)) {
  console.log('sendReply anchor missing');
  process.exit(1);
}

const helpers = `  // REACT_PATCH REACT_V2_PATCH: {react:表情} 贴小黄脸表态 (set_msg_emoji_like) + {poke} 戳回去 (send_poke)
  const EMOJI_LIKE_TABLE = {
    '惊讶': '0', '撇嘴': '1', '发呆': '3', '得意': '4', '流泪': '5', '害羞': '6', '闭嘴': '7', '睡': '8',
    '大哭': '9', '尴尬': '10', '发怒': '11', '生气': '11', '调皮': '12', '呲牙': '13', '微笑': '14', '难过': '15',
    '酷': '16', '抓狂': '18', '吐': '19', '偷笑': '20', '可爱': '21', '白眼': '22', '傲慢': '23', '饥饿': '24',
    '困': '25', '惊恐': '26', '流汗': '27', '憨笑': '28', '悠闲': '29', '奋斗': '30', '疑问': '32', '嘘': '33',
    '晕': '34', '衰': '36', '敲打': '38', '再见': '39', '发抖': '41', '拥抱': '49', '抱抱': '49', '蛋糕': '53',
    '咖啡': '60', '玫瑰': '63', '爱心': '66', '心碎': '67', '太阳': '74', '月亮': '75', '赞': '76', '踩': '77',
    '握手': '78', '胜利': '79', '飞吻': '85', '西瓜': '89', '冷汗': '96', '擦汗': '97', '抠鼻': '98', '鼓掌': '99',
    '坏笑': '101', '哈欠': '104', '鄙视': '105', '委屈': '106', '快哭了': '107', '阴险': '108', '亲亲': '109',
    '可怜': '111', '拳头': '120', '差劲': '121', 'NO': '123', 'OK': '124', 'ok': '124', '挥手': '129', '喝彩': '144',
    '棒棒糖': '147', '茶': '171', '眨眼': '172', '泪奔': '173', '无奈': '174', '卖萌': '175', '小纠结': '176',
    '斜眼笑': '178', 'doge': '179', '狗头': '179', '戳一戳': '181', '笑哭': '182', '点赞': '201', '托腮': '212',
    '脑阔疼': '262', '捂脸': '264', '辣眼睛': '265', '哦哟': '266', '头秃': '267', '问号脸': '268', '暗中观察': '269',
    'emm': '270', '吃瓜': '271', '呵呵哒': '272', '我酸了': '273', '汪汪': '277', '无眼笑': '281', '敬礼': '282',
    '狂笑': '283', '面无表情': '284', '摸鱼': '285', '魔鬼笑': '286', '期待': '294', '拜谢': '297', '牛啊': '299',
    '666': '299', '胖三斤': '300', '喵喵': '307', '打call': '311', '崇拜': '318', '比心': '319', '庆祝': '320',
    '嫌弃': '323', '吃糖': '324', '惊吓': '325', '酸Q': '342', '我方了': '343', '大怨种': '344', '你真棒棒': '346',
    '坚强': '349', '贴贴': '350', '敲敲': '351',
  };

  function resolveEmojiLikeId(raw) {
    const key = String(raw || '').trim();
    if (!key) return '';
    if (/^\\d+$/.test(key)) return key;
    if (Object.prototype.hasOwnProperty.call(EMOJI_LIKE_TABLE, key)) return EMOJI_LIKE_TABLE[key];
    const lower = key.toLowerCase();
    for (const k of Object.keys(EMOJI_LIKE_TABLE)) {
      if (k.toLowerCase() === lower) return EMOJI_LIKE_TABLE[k];
    }
    return '';
  }

  const pokeOutCooldown = new Map();
  function canSendPoke(uid) {
    const cd = Number(process.env.QQBOT_POKE_COOLDOWN_MS ?? '30000');
    const ms = Number.isFinite(cd) && cd >= 0 ? cd : 30000;
    if (ms === 0) return true;
    const now = Date.now();
    const prev = pokeOutCooldown.get(String(uid)) || 0;
    if (now - prev < ms) return false;
    pokeOutCooldown.set(String(uid), now);
    if (pokeOutCooldown.size > 200) {
      const oldest = pokeOutCooldown.keys().next().value;
      if (oldest !== undefined) pokeOutCooldown.delete(oldest);
    }
    return true;
  }

  function extractSideEffects(frame, text) {
    let out = String(text ?? '');
    const reacts = [];
    out = out.replace(/\\{react[:：]\\s*([^}]+)\\}/gi, (_m, raw) => {
      if (reacts.length < 2) {
        const eid = resolveEmojiLikeId(raw);
        if (eid && !reacts.includes(eid)) reacts.push(eid);
      }
      return '';
    });
    let wantPoke = false;
    out = out.replace(/\\{poke(?:[:：]\\s*[^}]*)?\\}/gi, () => {
      wantPoke = true;
      return '';
    });

    if (reacts.length > 0 && frame && frame.message_id !== null && frame.message_id !== undefined && frame.message_id !== '') {
      const mid = Number(frame.message_id);
      if (Number.isFinite(mid)) {
        for (const eid of reacts) {
          void callAdapterAction('set_msg_emoji_like', { message_id: mid, emoji_id: String(eid), set: true }, 8000)
            .catch(() => {});
        }
      }
    }
    if (wantPoke && frame && frame.user_id !== null && frame.user_id !== undefined && canSendPoke(frame.user_id)) {
      // NapCat send_poke schema 要求 user_id / group_id 为 String
      const params = frame.message_type === 'group' && frame.group_id !== null && frame.group_id !== undefined
        ? { group_id: String(frame.group_id), user_id: String(frame.user_id) }
        : { user_id: String(frame.user_id) };
      void callAdapterAction('send_poke', params, 8000).catch(() => {});
    }
    return out.trim();
  }

`;

s = s.replace(sendAnchor, helpers + sendAnchor);

// 2) Wire extractSideEffects into sendReply right after SILENT check
const silentLine = '    if (!text || isSilentReply(text)) return;';
if (!s.includes(silentLine)) {
  console.log('sendReply silent line missing');
  process.exit(1);
}
s = s.replace(
  silentLine,
  silentLine + '\n    text = extractSideEffects(frame, text);   // REACT_PATCH\n    if (!text || isSilentReply(text)) return;'
);

// 3) Track entry.lastMessageId & entry.lastUserId in runTurn
const turnsAnchor = '    entry.turns += 1;';
if (!s.includes(turnsAnchor)) {
  console.log('entry.turns anchor missing');
  process.exit(1);
}
s = s.replace(
  turnsAnchor,
  turnsAnchor + '\n    if (frame && frame.message_id !== null && frame.message_id !== undefined) entry.lastMessageId = frame.message_id;   // REACT_PATCH\n    if (frame && frame.user_id !== null && frame.user_id !== undefined) entry.lastUserId = String(frame.user_id);'
);

// 4) Update qqbot description & parameters + enforce guest isolation inside qqbot.execute
const toolDescAnchor = "+ 'action=\"interrupt\" 中断某个（或全部）会话正在跑的回合。',";
if (s.includes(toolDescAnchor)) {
  s = s.replace(
    toolDescAnchor,
    "+ 'action=\"interrupt\" 中断某个（或全部）会话正在跑的回合；action=\"react\" 给消息贴表情；action=\"poke\" 戳一戳。',"
  );
}

const toolActionRe = /([ \t]*)action: \{ type: 'string', description: 'status \| send \| interrupt' \},/;
if (!toolActionRe.test(s)) {
  console.log('qqbot tool action parameter anchor missing');
  process.exit(1);
}
s = s.replace(
  toolActionRe,
  `$1action: { type: 'string', description: 'status | send | interrupt | react | poke' },   // REACT_PATCH
$1emoji_id: { type: 'string', description: 'react 用：QQ 表情名（如 赞/笑哭/doge/爱心）或数字 id' },
$1message_id: { type: 'number', description: 'react 用：消息 id（留空则默认当前消息）' },
$1group_id: { type: 'string', description: 'poke 用：群号（私聊可留空）' },
$1user_id: { type: 'string', description: 'poke 用：目标 QQ 号（留空则默认当前说话人）' },`
);

const toolExecRe = /([ \t]*)async execute\(args\) \{/;
if (!toolExecRe.test(s)) {
  console.log('qqbot tool execute anchor missing');
  process.exit(1);
}
s = s.replace(
  toolExecRe,
  `$1async execute(args, exec) {   // REACT_PATCH REACT_V2_PATCH
$1  const callerEntry = exec && exec.agent ? entryForAgent(exec.agent) : null;
$1  const isGuestTurn = callerEntry !== null && callerEntry.dshAllowed !== true;`
);

// Guard send & interrupt against guest prompt injection when guestToolAllow includes qqbot
const sendActionRe = /([ \t]*)if \(action === 'send'\) \{/;
if (sendActionRe.test(s)) {
  s = s.replace(
    sendActionRe,
    `$1if (action === 'send') {
$1  if (isGuestTurn) return { ok: false, error: '访客模式：不允许跨会话主动发送消息' };`
  );
}
const interruptActionRe = /([ \t]*)if \(action === 'interrupt'\) \{/;
if (interruptActionRe.test(s)) {
  s = s.replace(
    interruptActionRe,
    `$1if (action === 'interrupt') {
$1  if (isGuestTurn) return { ok: false, error: '访客模式：不允许中断会话' };`
  );
}

const toolUnknownRe = /([ \t]*)return \{ ok: false, error: '未知 action ' \+ JSON\.stringify\(action\) \};/;
if (!toolUnknownRe.test(s)) {
  console.log('qqbot tool unknown-action anchor missing');
  process.exit(1);
}
s = s.replace(
  toolUnknownRe,
  `$1if (action === 'react') {   // REACT_PATCH
$1  const midRaw = isGuestTurn
$1    ? (callerEntry && callerEntry.lastMessageId !== undefined ? callerEntry.lastMessageId : null)
$1    : ((args.message_id !== undefined && args.message_id !== null)
$1      ? args.message_id
$1      : (callerEntry && callerEntry.lastMessageId !== undefined ? callerEntry.lastMessageId : null));
$1  const mid = Number(midRaw);
$1  const eid = resolveEmojiLikeId(args.emoji_id ?? args.text);
$1  if (!Number.isFinite(mid) || !eid) {
$1    return { ok: false, error: 'react 需要有效的 message_id 和 emoji_id（支持表情名如 赞/笑哭/doge 或数字 id）' };
$1  }
$1  const res = await callAdapterAction('set_msg_emoji_like', { message_id: mid, emoji_id: String(eid), set: true }, 8000);
$1  return { ok: res.ok === true, message_id: mid, emoji_id: String(eid), error: res.ok === true ? null : (res.error ?? '贴表情失败') };
$1}

$1if (action === 'poke') {   // REACT_PATCH
$1  const uid = isGuestTurn
$1    ? (callerEntry && callerEntry.lastUserId ? callerEntry.lastUserId : '')
$1    : ((args.user_id !== undefined && args.user_id !== null && String(args.user_id) !== '')
$1      ? String(args.user_id)
$1      : (callerEntry && callerEntry.lastUserId ? callerEntry.lastUserId : ''));
$1  const gid = isGuestTurn
$1    ? (callerEntry && callerEntry.groupId ? callerEntry.groupId : '')
$1    : ((args.group_id !== undefined && args.group_id !== null && String(args.group_id) !== '')
$1      ? String(args.group_id)
$1      : (callerEntry && callerEntry.groupId ? callerEntry.groupId : ''));
$1  if (!uid) return { ok: false, error: 'poke 需要 user_id' };
$1  if (!canSendPoke(uid)) return { ok: false, error: '戳太频繁了，稍后再戳' };
$1  const params = gid ? { group_id: String(gid), user_id: String(uid) } : { user_id: String(uid) };
$1  const res = await callAdapterAction('send_poke', params, 8000);
$1  return { ok: res.ok === true, user_id: uid, group_id: gid || null, error: res.ok === true ? null : (res.error ?? '戳一戳失败') };
$1}

$1return { ok: false, error: '未知 action ' + JSON.stringify(action) };`
);

// 5) Fix upstream qqgroup poke action: NapCat does not expose send_group_poke; it exposes send_poke with String ids
const oldGroupPoke = "poke: () => ((groupId === null || uid === null) ? null : { action: 'send_group_poke', params: { group_id: toId(groupId), user_id: toId(uid) } }),";
if (s.includes(oldGroupPoke)) {
  s = s.replace(
    oldGroupPoke,
    "poke: () => ((groupId === null || uid === null) ? null : { action: 'send_poke', params: { group_id: String(groupId), user_id: String(uid) } }),   // REACT_V2_PATCH"
  );
}

fs.writeFileSync(p, s);
console.log('react & poke-out v2 patch applied');
