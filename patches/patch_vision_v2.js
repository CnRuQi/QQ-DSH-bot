const fs = require('fs');

function patchAdapter(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.includes('VISION2_V2_PATCH')) { console.log('adapter already'); return; }

  // 1) 收集图片 URL（数组消息段，仅保留 http(s)/data URL，跳过纯本地文件名避免 400）
  const reImg = /(\n\s*)case 'image': images \+= 1; text \+= '\[图片\]'; break;/;
  if (!reImg.test(s)) { console.log('adapter: image case regex MISS'); process.exit(1); }
  s = s.replace(reImg, `$1case 'image': {   // VISION2_PATCH VISION2_V2_PATCH
$1  images += 1;
$1  text += '[图片]';
$1  const iu = String(data.url ?? data.file ?? '').trim();
$1  const iuValid = /^(https?:\\/\\/|data:image\\/)/i.test(iu);
$1  if (iuValid && !imageUrls.includes(iu)) imageUrls.push(iu);
$1  break;
$1}`);

  // 2) 声明数组
  if (!s.includes('const imageUrls = [];')) {
    s = s.replace(/(\n\s*)let images = 0;/, `$1let images = 0;$1const imageUrls = [];   // VISION2_PATCH`);
  }

  // 3) CQ 字符串分支提取 url 并反转义 CQ HTML 实体（&amp; 等）
  const strOld = "    images = (message.match(/\\[CQ:image/gi) ?? []).length;";
  if (s.includes(strOld)) {
    const strNew = `    images = (message.match(/\\[CQ:image/gi) ?? []).length;
    for (const m of message.matchAll(/\\[CQ:image[^\\]]*url=([^,\\]]+)/gi)) {
      const cqUrl = String(m[1] || '').replace(/&amp;/gi, '&').replace(/&#44;/g, ',').replace(/&#91;/g, '[').replace(/&#93;/g, ']').trim();
      if (/^(https?:\\/\\/|data:image\\/)/i.test(cqUrl) && !imageUrls.includes(cqUrl)) imageUrls.push(cqUrl);   // VISION2_PATCH
    }`;
    s = s.replace(strOld, strNew);
  }

  // 3b) 顺带修正 CQ 字符串下负 message_id 的引用提取
  s = s.replace('/\\[CQ:reply,[^\\]]*id=(\\d+)/', '/\\[CQ:reply,[^\\]]*id=(-?\\d+)/');

  // 4) 返回值全部带 imageUrls
  s = s.split('return { text, images, replyTo };').join('return { text, images, replyTo, imageUrls };');
  s = s.split('return { text: cqToText(message), images, replyTo };').join('return { text: cqToText(message), images, replyTo, imageUrls };');
  s = s.split("return { text: '', images: 0, replyTo: null };").join("return { text: '', images: 0, replyTo: null, imageUrls: [] };");

  // 5) emit 时透出
  if (s.includes('images: norm.images,')) {
    s = s.replace('images: norm.images,', 'images: norm.images,\n    image_urls: norm.imageUrls ?? [],   // VISION2_PATCH');
  }

  fs.writeFileSync(p, s);
  console.log('adapter patched, marks=' + (s.match(/VISION2_PATCH/g) || []).length);
}

function patchPlugin(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.includes('VISION4_NATIVE_PATCH')) { console.log('plugin already'); return; }
  if (s.includes('VISION3_V3_PATCH')) {
    console.log('plugin has older VISION3_V3_PATCH without VISION4_NATIVE_PATCH; run apply_all.sh --reapply');
    process.exit(1);
  }

  const anchor = '  async function runTurn(entry, frame, text, generation, allowDsh) {';
  if (!s.includes(anchor)) { console.log('plugin: runTurn anchor MISS'); process.exit(1); }

  const helper = `  // VISION2_PATCH VISION3_PATCH VISION3_V2_PATCH VISION3_V3_PATCH VISION4_NATIVE_PATCH: 优先原生 DSH attachment 多模态透传（0次额外视觉调用）+ 自动规范化 WebP/GIF/透明PNG 为 JPEG + 降级 describeImages（可配 max_tokens 默认 2048 及空描述诊断日志）
  function detectImageMime(buf) {
    if (!buf || buf.length < 12) return '';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    return '';
  }

  function logVisionDebug(stage, err) {
    if (process.env.QQBOT_DEBUG !== '1') return;
    const msg = String(err && err.message ? err.message : err || 'unknown').slice(0, 160);
    console.warn('[vision][debug] ' + stage + ': ' + msg);
  }

  let _visionSharpPromise = null;
  async function loadVisionSharp() {
    if (_visionSharpPromise === null) {
      _visionSharpPromise = (async () => {
        try {
          const [{ createRequire }, fsMod] = await Promise.all([import('node:module'), import('node:fs')]);
          const candidates = [];
          const dshBin = String(process.env.DSH_BIN || '').trim();
          if (dshBin) {
            try { candidates.push(fsMod.realpathSync(dshBin)); } catch (err) {
              if (!err || err.code !== 'ENOENT') logVisionDebug('realpath(DSH_BIN)', err);
            }
            candidates.push(dshBin);
          }
          if (process.argv && process.argv[1]) {
            try { candidates.push(fsMod.realpathSync(process.argv[1])); } catch (err) {
              if (!err || err.code !== 'ENOENT') logVisionDebug('realpath(argv1)', err);
            }
            candidates.push(process.argv[1]);
          }
          try { candidates.push(fsMod.realpathSync('/usr/local/bin/dsh')); } catch (err) {
            if (!err || err.code !== 'ENOENT') logVisionDebug('realpath(/usr/local/bin/dsh)', err);
          }
          candidates.push(import.meta.url);
          for (const base of candidates) {
            try {
              const req = createRequire(base);
              const mod = req('sharp');
              if (typeof mod === 'function') return mod;
            } catch (err) {
              if (!err || err.code !== 'MODULE_NOT_FOUND') logVisionDebug('require(sharp)', err);
            }
          }
        } catch (err) {
          console.warn('[vision] 加载可选 sharp 失败，将保留原图格式：' + String(err && err.message ? err.message : err).slice(0, 160));
        }
        return null;
      })();
    }
    return _visionSharpPromise;
  }

  function decodeDataImageUrl(raw) {
    const m = /^data:image\\/[a-z0-9.+-]+;base64,([a-z0-9+/=\\s]+)$/i.exec(raw);
    if (!m) return null;
    try {
      const buf = Buffer.from(m[1].replace(/\\s+/g, ''), 'base64');
      if (buf.length < 64 || buf.length > 4 * 1024 * 1024) return null;
      const mime = detectImageMime(buf);
      if (!mime) return null;
      return { buf, mime };
    } catch {
      return null;
    }
  }

  async function downloadVisionImage(url) {
    const raw = String(url || '').trim();
    if (!raw) return null;
    if (raw.startsWith('data:')) return decodeDataImageUrl(raw);
    if (process.env.QQBOT_VISION_DOWNLOAD === '0' || !/^https?:\\/\\//i.test(raw)) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12000);
    if (timer.unref) timer.unref();
    try {
      const r = await fetch(raw, { signal: ac.signal });
      if (!r.ok) return null;
      const cl = Number(r.headers && r.headers.get ? r.headers.get('content-length') : '');
      if (Number.isFinite(cl) && cl > 4 * 1024 * 1024) return null;
      const ab = await r.arrayBuffer();
      if (ab.byteLength < 64 || ab.byteLength > 4 * 1024 * 1024) return null;
      const buf = Buffer.from(ab);
      const mime = detectImageMime(buf);
      if (!mime) return null;
      return { buf, mime };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function normalizeVisionBuffer(buf, mime, flattenAlphaPng) {
    let outBuf = buf;
    let outMime = mime;
    const sharp = await loadVisionSharp();
    if (sharp) {
      try {
        let needJpeg = outMime === 'image/webp' || (flattenAlphaPng && outMime === 'image/gif');
        if (!needJpeg && flattenAlphaPng && outMime === 'image/png') {
          const meta = await sharp(outBuf, { failOn: 'error', limitInputPixels: 64e6 }).metadata();
          if (meta && (meta.hasAlpha || (meta.pages && meta.pages > 1))) needJpeg = true;
        }
        if (needJpeg) {
          outBuf = await sharp(outBuf, { failOn: 'error', limitInputPixels: 64e6 })
            .rotate()
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .toColourspace('srgb')
            .jpeg({ quality: 85 })
            .toBuffer();
          outMime = 'image/jpeg';
        }
      } catch (e) {
        console.error('[vision] sharp 规范化失败，保留原格式：' + String(e && e.message ? e.message : e));
      }
    }
    return { buf: outBuf, mime: outMime };
  }

  async function toVisionImageUrl(url) {
    const raw = String(url || '').trim();
    if (!raw || raw.startsWith('data:')) return raw;
    const dl = await downloadVisionImage(raw);
    if (!dl) return raw;
    const norm = await normalizeVisionBuffer(dl.buf, dl.mime, false);
    return 'data:' + norm.mime + ';base64,' + norm.buf.toString('base64');
  }

  function resolveVisionService(entry, name) {
    try {
      const actx = entry && entry.agent && entry.agent.ctx;
      if (actx) {
        if (typeof actx.get === 'function') {
          const svc = actx.get(name);
          if (svc) return svc;
        }
        if (actx[name]) return actx[name];
      }
    } catch (err) {
      logVisionDebug('resolveVisionService(agent.ctx:' + name + ')', err);
    }
    try {
      if (typeof ctx !== 'undefined' && ctx) {
        if (typeof ctx.get === 'function') {
          const svc = ctx.get(name);
          if (svc) return svc;
        }
        if (ctx[name]) return ctx[name];
      }
    } catch (err) {
      logVisionDebug('resolveVisionService(ctx:' + name + ')', err);
    }
    return null;
  }

  async function checkVisionModelSupportsImage(entry) {
    try {
      const llm = resolveVisionService(entry, 'llm');
      if (!llm || typeof llm.resolveModelInfo !== 'function') return true;
      let sel = null;
      try {
        if (typeof sessionController !== 'undefined' && sessionController && sessionController.agents
          && typeof sessionController.agents.selectionFor === 'function' && entry && entry.agent) {
          sel = sessionController.agents.selectionFor(entry.agent)?.current || null;
        }
      } catch (err) {
        logVisionDebug('selectionFor', err);
      }
      if (!sel) {
        try {
          const hdr = entry && entry.agent && entry.agent.session && typeof entry.agent.session.requestHeader === 'function'
            ? entry.agent.session.requestHeader()
            : null;
          if (hdr && hdr.config && hdr.config.provider && hdr.config.model) {
            sel = { provider: hdr.config.provider, model: hdr.config.model };
          }
        } catch (err) {
          logVisionDebug('requestHeader', err);
        }
      }
      if (!sel) {
        try {
          const defModel = resolveVisionService(entry, 'agentDefaultModel');
          if (defModel && typeof defModel.currentSelection === 'function') {
            sel = defModel.currentSelection();
          }
        } catch (err) {
          logVisionDebug('agentDefaultModel.currentSelection', err);
        }
      }
      if (!sel || !sel.provider || !sel.model) return true;
      const info = await llm.resolveModelInfo(sel.provider, sel.model);
      if (info && Array.isArray(info.inputModalities) && !info.inputModalities.includes('image')) {
        console.error('[vision] 当前模型 ' + sel.provider + '/' + sel.model + ' 未声明 image 输入能力，降级为 describeImages');
        return false;
      }
      return true;
    } catch (e) {
      console.error('[vision] 检查模型视觉能力异常，降级为 describeImages：' + String(e && e.message ? e.message : e));
      return false;
    }
  }

  async function prepareNativeImageBlocks(entry, validUrls) {
    const nativeFlag = String(process.env.QQBOT_VISION_NATIVE ?? '1').trim().toLowerCase();
    if (nativeFlag === '0' || nativeFlag === 'false' || nativeFlag === 'off') return null;
    const attachments = resolveVisionService(entry, 'attachments');
    if (!attachments || typeof attachments.saveImages !== 'function') return null;
    const modelOk = await checkVisionModelSupportsImage(entry);
    if (!modelOk) return null;

    const t0 = Date.now();
    const batch = validUrls.slice(0, 3);
    const downloaded = await Promise.all(batch.map((u) => downloadVisionImage(u)));
    const okItems = downloaded.filter((x) => x !== null);
    if (okItems.length === 0) {
      console.error('[vision] 原生模式下载图片全部失败（' + batch.length + ' 张），降级为 describeImages');
      return null;
    }
    if (okItems.length < batch.length) {
      console.error('[vision] 原生模式成功下载 ' + okItems.length + '/' + batch.length + ' 张，仅透传已成功下载的图片');
    }
    try {
      const inputs = [];
      for (let i = 0; i < okItems.length; i += 1) {
        const norm = await normalizeVisionBuffer(okItems[i].buf, okItems[i].mime, true);
        const ext = norm.mime === 'image/png' ? 'png' : (norm.mime === 'image/webp' ? 'webp' : (norm.mime === 'image/gif' ? 'gif' : 'jpg'));
        inputs.push({
          data: new Uint8Array(norm.buf),
          mediaType: norm.mime,
          name: 'qq-image-' + String(i + 1) + '.' + ext,
        });
      }
      const refs = await attachments.saveImages(inputs);
      if (!Array.isArray(refs) || refs.length === 0 || refs.some((r) => !r || typeof r.attachmentId !== 'string')) {
        console.error('[vision] attachments.saveImages 返回无效引用，降级为 describeImages');
        return null;
      }
      const blocks = refs.map((ref) => ({ type: 'image', attachment: ref }));
      console.error('[vision] 原生透传 ' + blocks.length + ' 张图片（0次额外视觉调用，' + (Date.now() - t0) + 'ms）');
      return blocks;
    } catch (e) {
      console.error('[vision] 原生附件入库失败，降级为 describeImages：' + String(e && e.message ? e.message : e));
      return null;
    }
  }

  async function describeImages(urls) {
    const key = process.env.QQBOT_VISION_API_KEY || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '';
    if (!key) { console.error('[vision] 缺少视觉 API Key（请配置 QQBOT_VISION_API_KEY 或 LLM_API_KEY）'); return ''; }
    if (!Array.isArray(urls) || urls.length === 0) return '';
    const validUrls = urls.map((u) => String(u || '').trim()).filter((u) => /^(https?:\\/\\/|data:image\\/)/i.test(u));
    if (validUrls.length === 0) return '';
    const rawEndpoint = (process.env.QQBOT_VISION_BASE_URL || process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || '').trim().replace(/\\/+$/, '');
    const endpoint = rawEndpoint
      ? (/\\/chat\\/completions$/i.test(rawEndpoint) ? rawEndpoint : rawEndpoint + '/chat/completions')
      : '';
    if (!endpoint) { console.error('[vision] 缺少视觉 API 地址（请配置 QQBOT_VISION_BASE_URL 或 LLM_BASE_URL）'); return ''; }
    const model = (process.env.QQBOT_VISION_MODEL || process.env.DSH_MODEL || process.env.LLM_MODEL || '').trim();
    if (!model) { console.error('[vision] 缺少视觉模型（请配置 QQBOT_VISION_MODEL 或 DSH_MODEL）'); return ''; }
    const timeoutRaw = Number(process.env.QQBOT_VISION_TIMEOUT_MS || '25000');
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 25000;
    const maxTokRaw = Number(process.env.QQBOT_VISION_MAX_TOKENS || '2048');
    const maxTokens = Number.isFinite(maxTokRaw) && maxTokRaw >= 64 ? Math.floor(maxTokRaw) : 2048;
    const t0 = Date.now();
    const batch = validUrls.slice(0, 3);
    console.error('[vision] 收到 ' + batch.length + ' 张（合并 1 次请求）：' + batch.map((u) => u.slice(0, 100)).join(' | '));
    const prepared = await Promise.all(batch.map((u) => toVisionImageUrl(u)));
    const prompt = prepared.length === 1
      ? '用一两句话描述这张图片里有什么。只描述，不客套，不加"这张图"开头。'
      : '共 ' + prepared.length + ' 张图，按顺序分别用一句话描述每张图里有什么，用" ／ "分隔。只描述，不客套。';
    const content = [{ type: 'text', text: prompt }];
    for (const imgUrl of prepared) {
      content.push({ type: 'image_url', image_url: { url: imgUrl } });
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    if (timer.unref) timer.unref();
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content }],
          max_tokens: maxTokens,
        }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        console.error('[vision] HTTP ' + res.status + ' → ' + JSON.stringify(j).slice(0, 200));
        return '';
      }
      const choice0 = j && j.choices && j.choices[0] ? j.choices[0] : null;
      const d = choice0 && choice0.message && choice0.message.content;
      const clean = d ? String(d).replace(/\\s+/g, ' ').trim() : '';
      if (!clean) {
        const finishReason = choice0 && choice0.finish_reason !== undefined && choice0.finish_reason !== null
          ? String(choice0.finish_reason)
          : 'unknown';
        const usage = j && j.usage ? j.usage : null;
        const details = usage && usage.completion_tokens_details ? usage.completion_tokens_details : null;
        const reasoningTokens = details && details.reasoning_tokens !== undefined
          ? details.reasoning_tokens
          : (usage && usage.reasoning_tokens !== undefined ? usage.reasoning_tokens : null);
        const completionTokens = usage && usage.completion_tokens !== undefined ? usage.completion_tokens : null;
        const reasoningStr = choice0 && choice0.message && (choice0.message.reasoning || choice0.message.reasoning_content)
          ? String(choice0.message.reasoning || choice0.message.reasoning_content)
          : '';
        console.error(
          '[vision] 空描述 (' + (Date.now() - t0) + 'ms, finish_reason=' + finishReason
          + ', reasoning_tokens=' + String(reasoningTokens !== null ? reasoningTokens : 'n/a')
          + (completionTokens !== null ? ', completion_tokens=' + String(completionTokens) : '')
          + (reasoningStr ? ', reasoning_chars=' + String(reasoningStr.length) : '')
          + ', max_tokens=' + String(maxTokens) + ')'
        );
        return '';
      }
      console.error('[vision] 成功 ' + prepared.length + ' 张/1次调用 (' + (Date.now() - t0) + 'ms)');
      return '[看到的图片：' + clean + ']';
    } catch (e) {
      console.error('[vision] 请求失败：' + String(e && e.message ? e.message : e));
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  async function prepareVisionForTurn(entry, urls) {
    if (!Array.isArray(urls) || urls.length === 0) return { imageBlocks: [], note: '' };
    const validUrls = urls.map((u) => String(u || '').trim()).filter((u) => /^(https?:\\/\\/|data:image\\/)/i.test(u));
    if (validUrls.length === 0) return { imageBlocks: [], note: '' };
    const nativeBlocks = await prepareNativeImageBlocks(entry, validUrls);
    if (Array.isArray(nativeBlocks) && nativeBlocks.length > 0) {
      return { imageBlocks: nativeBlocks, note: '' };
    }
    const note = await describeImages(validUrls);
    return { imageBlocks: [], note };
  }

` + anchor;
  s = s.replace(anchor, helper);

  const bodyOld = '    const body = buildPrompt(frame, text, entry);';
  if (!s.includes(bodyOld)) { console.log('plugin: body anchor MISS'); process.exit(1); }
  s = s.replace(bodyOld, `    let body = buildPrompt(frame, text, entry);   // VISION2_PATCH
    const imgUrls = Array.isArray(frame.image_urls) ? frame.image_urls : [];
    let nativeImageBlocks = [];
    if (imgUrls.length > 0) {
      const visionRes = await prepareVisionForTurn(entry, imgUrls);
      if (visionRes && Array.isArray(visionRes.imageBlocks) && visionRes.imageBlocks.length > 0) {
        nativeImageBlocks = visionRes.imageBlocks;
      } else if (visionRes && visionRes.note) {
        body += '\\n' + visionRes.note;
      }
    }`);

  const ackedOld = '    let acked = false;';
  if (!s.includes(ackedOld)) { console.log('plugin: acked anchor MISS'); process.exit(1); }
  s = s.replace(ackedOld, `    if (nativeImageBlocks.length > 0 && message && Array.isArray(message.content)) {   // VISION4_NATIVE_PATCH
      for (const ib of nativeImageBlocks) message.content.push(ib);
    }
    let acked = false;`);

  fs.writeFileSync(p, s);
  console.log('plugin vision v4 native patched');
}

patchAdapter(process.argv[2]);
patchPlugin(process.argv[3]);
