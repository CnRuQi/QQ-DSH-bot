const fs = require('fs');
const p = process.argv[2];
let s = fs.readFileSync(p, 'utf8');

if (s.includes('POKE_IN_V3_PATCH')) { console.log('already patched'); process.exit(0); }

const noticeAnchor = `    } else if (frame.type === 'notice') {
      state.stats.notices += 1;`;
if (!s.includes(noticeAnchor)) { console.log('notice anchor missing'); process.exit(1); }

const replacement = `    } else if (frame.type === 'notice') {
      state.stats.notices += 1;
      // POKE_IN_PATCH POKE_IN_V2_PATCH POKE_IN_V3_PATCH: 接收戳一戳事件（notify/poke），兼容私聊 sender_id、默认关闭群戳省积分（QQBOT_POKE_GROUP=1 可开启）、60 秒频控与内存上限
      if (frame.notice_type === 'notify' && frame.sub_type === 'poke') {
        const raw = frame.raw && typeof frame.raw === 'object' ? frame.raw : {};
        const selfId = raw.self_id !== undefined && raw.self_id !== null ? String(raw.self_id) : '';
        const targetId = frame.target_id !== undefined && frame.target_id !== null ? String(frame.target_id) : '';
        const peerId = frame.user_id !== undefined && frame.user_id !== null ? String(frame.user_id) : '';
        // NapCat 私聊 poke 事件中 user_id 是好友 QQ，sender_id 才是实际发起戳一戳的人
        const actorId = (raw.sender_id !== undefined && raw.sender_id !== null && String(raw.sender_id) !== '' && String(raw.sender_id) !== '0')
          ? String(raw.sender_id)
          : peerId;
        if (selfId !== '' && targetId === selfId && actorId !== '' && actorId !== selfId) {
          const isGroup = frame.group_id !== undefined && frame.group_id !== null && String(frame.group_id) !== '' && String(frame.group_id) !== '0';
          const policy = isGroup ? CONFIG.group : CONFIG.private;
          const chatId = isGroup ? frame.group_id : actorId;
          // 按次计费节流：群聊默认不因戳一戳触发模型调用，除非显式开启 QQBOT_POKE_GROUP=1
          if (isGroup && process.env.QQBOT_POKE_GROUP !== '1') {
            state.stats.skipped += 1;
          } else if (policy && policy.enabled === true && allowlistOk(policy.allow, chatId)) {
            if (!(state.pokeHistory instanceof Map)) state.pokeHistory = new Map();
            const now = Date.now();
            const windowMs = Number(process.env.QQBOT_POKE_WINDOW_MS ?? '60000');
            const maxPokes = Number(process.env.QQBOT_POKE_MAX_PER_WINDOW ?? '3');
            const win = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 60000;
            const cap = Number.isFinite(maxPokes) && maxPokes > 0 ? maxPokes : 3;
            const prev = (state.pokeHistory.get(actorId) || []).filter((ts) => now - ts < win);
            prev.push(now);
            state.pokeHistory.delete(actorId);
            state.pokeHistory.set(actorId, prev);
            if (state.pokeHistory.size > 200) {
              for (const [k, arr] of state.pokeHistory) {
                if (state.pokeHistory.size <= 200) break;
                if (!Array.isArray(arr) || arr.every((ts) => now - ts >= win)) state.pokeHistory.delete(k);
              }
              while (state.pokeHistory.size > 200) {
                const oldest = state.pokeHistory.keys().next().value;
                if (oldest === undefined) break;
                state.pokeHistory.delete(oldest);
              }
            }
            if (prev.length > cap) {
              state.stats.skipped += 1;
            } else {
              const pokeText = prev.length === 1
                ? '[戳了戳你]'
                : '[又戳了戳你（1分钟内第' + String(prev.length) + '次）]';
              const needMention = isGroup && policy.requireAt === true;
              const numericActor = /^\\d+$/.test(actorId) ? Number(actorId) : actorId;
              void acceptMessage({
                type: 'message',
                message_type: isGroup ? 'group' : 'private',
                sub_type: 'poke',
                message_id: null,
                group_id: isGroup ? frame.group_id : null,
                user_id: numericActor,
                self_id: raw.self_id,
                time: Math.floor(now / 1000),
                text: (needMention ? '@' + selfId + ' ' : '') + pokeText,
                images: 0,
                image_urls: [],
                reply_to: null,
                sender: { user_id: numericActor, nickname: '', card: '' },
                _isPoke: true,
              });
            }
          }
        }
      }`;

s = s.replace(noticeAnchor, replacement);
fs.writeFileSync(p, s);
console.log('poke-in v3 patch applied');
