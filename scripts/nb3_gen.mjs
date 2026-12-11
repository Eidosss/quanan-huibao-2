#!/usr/bin/env node
// =====================================================================================================
// nb3_gen.mjs — Zero-Dependency Nano Banana 3 (`gemini-nano-banana-3`) Image Generation Runner
// Supports:
//   1. Google Gemini Official API (`GEMINI_API_KEY`, optional `GEMINI_BASE_URL` for domestic Gemini relays)
//   2. Automatic fallback to Evolink API (`EVOLINK_API_KEY`)
// Reads keys from: process.env -> ./.env -> ~/.config/loong-proposal/.env -> ~/.config/evolink/.env
// NEVER logs or exposes API keys.
//
// Single:
//   node scripts/nb3_gen.mjs --prompt "..." --out assets/refs/sofa.png --size 4:3 --res 2K --think high [--ref base.png]
// Batch:
//   node scripts/nb3_gen.mjs renders_nb3/nb3_day_jobs.json [--force] [--dry-run]
// =====================================================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GOOGLE_API = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const EVOLINK_API = (process.env.EVOLINK_BASE_URL || 'https://api.evolink.ai/v1').replace(/\/+$/, '');

function loadKey(name) {
  if (process.env[name]?.trim()) return process.env[name].trim();
  const files = [
    path.resolve('.env'),
    path.join(os.homedir(), '.config/loong-proposal/.env'),
    path.join(os.homedir(), '.config/evolink/.env'),
  ];
  const re = new RegExp(`^\\s*${name}\\s*=\\s*(.+)\\s*$`, 'm');
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const m = fs.readFileSync(f, 'utf8').match(re);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return '';
}

const GEMINI_KEY = loadKey('GEMINI_API_KEY') || loadKey('NB3_API_KEY');
const EVOLINK_KEY = loadKey('EVOLINK_API_KEY');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const MODELS = {
  nb3: 'gemini-nano-banana-3',
  'nb2.1': 'gemini-nano-banana-2.1',
  nbpro: 'gemini-3-pro-image-preview',
};

function resolveModelId(m) {
  if (!m || m === 'nb3') return MODELS.nb3;
  if (/lite/i.test(m)) throw new Error(`禁止使用 Lite 模型 (${m})，建筑空间透视与材质要求使用 Nano Banana 3 (nb3)。`);
  return MODELS[m] || m;
}

function guessMime(p) {
  const c = p.split('?')[0].toLowerCase();
  if (c.endsWith('.jpg') || c.endsWith('.jpeg')) return 'image/jpeg';
  if (c.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

async function buildGooglePayload(job, loadRefs = true) {
  const parts = [{ text: job.prompt }];
  const refs = [].concat(job.ref || []);
  for (const ref of refs) {
    if (!loadRefs) {
      parts.push({ inlineData: { mimeType: guessMime(ref), data: `<ref:${ref}>` } });
      continue;
    }
    if (/^https?:\/\//i.test(ref)) {
      const r = await fetch(ref);
      if (!r.ok) throw new Error(`下载参考图失败 (${r.status}): ${ref}`);
      const buf = Buffer.from(await r.arrayBuffer());
      parts.push({ inlineData: { mimeType: (r.headers.get('content-type') || guessMime(ref)).split(';')[0], data: buf.toString('base64') } });
    } else {
      const fp = path.resolve(ref);
      if (!fs.existsSync(fp)) throw new Error(`找不到本地参考图: ${fp}`);
      parts.push({ inlineData: { mimeType: guessMime(fp), data: fs.readFileSync(fp).toString('base64') } });
    }
  }
  const imageConfig = {};
  if (job.size && job.size !== 'auto') imageConfig.aspectRatio = job.size;
  imageConfig.imageSize = job.res || '2K';
  if (job.background) imageConfig.background = job.background;

  const generationConfig = { responseModalities: ['TEXT', 'IMAGE'], imageConfig };
  const th = String(job.think || 'high').toUpperCase();
  if (['MINIMAL', 'MEDIUM', 'HIGH'].includes(th)) {
    generationConfig.thinkingConfig = { thinkingLevel: th };
  }
  return { contents: [{ role: 'user', parts }], generationConfig };
}

async function runGoogle(job) {
  if (!GEMINI_KEY) {
    const e = new Error('未配置 GEMINI_API_KEY');
    e.fallback = true;
    throw e;
  }
  const modelId = resolveModelId(job.model);
  const payload = await buildGooglePayload(job, true);
  const res = await fetch(`${GOOGLE_API}/models/${encodeURIComponent(modelId)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': GEMINI_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = data?.error ? JSON.stringify(data.error) : text.slice(0, 500);
    const e = new Error(`Google Gemini API 错误 (${res.status}): ${msg}`);
    e.fallback = res.status === 402 || res.status === 429 || /quota|resource_exhausted|billing|insufficient/i.test(msg);
    throw e;
  }
  for (const cand of data?.candidates || []) {
    for (const part of cand?.content?.parts || []) {
      const inl = part.inlineData || part.inline_data;
      if (inl?.data) return { buffer: Buffer.from(inl.data, 'base64'), provider: 'Google Gemini' };
    }
  }
  throw new Error(`Google Gemini API 未返回图像数据 (finishReason=${data?.candidates?.[0]?.finishReason || 'unknown'})`);
}

async function runEvolink(job) {
  if (!EVOLINK_KEY) throw new Error('未配置 GEMINI_API_KEY 或 EVOLINK_API_KEY，请先按 docs/nano-banana-setup.md 配置或改用手动网页兜底模式。');
  const refs = [].concat(job.ref || []);
  const imageUrls = refs.map(r => {
    if (/^https?:\/\//i.test(r) || /^data:/i.test(r)) return r;
    const fp = path.resolve(r);
    if (!fs.existsSync(fp)) throw new Error(`找不到本地参考图: ${fp}`);
    return `data:${guessMime(fp)};base64,${fs.readFileSync(fp).toString('base64')}`;
  });
  const body = {
    model: resolveModelId(job.model),
    prompt: job.prompt,
    size: job.size || '16:9',
    quality: job.res || '2K',
    model_params: { thinking_level: (job.think || 'high').toLowerCase() },
  };
  if (imageUrls.length) body.image_urls = imageUrls;
  const headers = { Authorization: `Bearer ${EVOLINK_KEY}`, 'Content-Type': 'application/json' };
  const res = await fetch(`${EVOLINK_API}/images/generations`, { method: 'POST', headers, body: JSON.stringify(body) });
  const task = await res.json();
  if (!res.ok) throw new Error(`Evolink 提交失败 (${res.status}): ${JSON.stringify(task.error || task)}`);
  const t0 = Date.now();
  while (Date.now() - t0 < 6 * 60 * 1000) {
    await sleep(4000);
    const r = await fetch(`${EVOLINK_API}/tasks/${task.id}`, { headers });
    const st = await r.json();
    if (st.status === 'completed') {
      const url = st.results?.[0] || st.result_data?.[0]?.url;
      if (!url) throw new Error('Evolink 已完成但未返回图片链接');
      const im = await fetch(url);
      if (!im.ok) throw new Error(`下载 Evolink 结果图失败 (${im.status})`);
      return { buffer: Buffer.from(await im.arrayBuffer()), provider: 'Evolink' };
    }
    if (st.status === 'failed') throw new Error(`Evolink 任务失败: ${JSON.stringify(st.error)}`);
  }
  throw new Error('Evolink 生图超时 (6 分钟)');
}

async function runOne(job, { force = false, dryRun = false } = {}) {
  const outAbs = path.resolve(job.out);
  if (!force && fs.existsSync(outAbs) && fs.statSync(outAbs).size > 1024) {
    console.log(`⏭️ 已存在，跳过: ${job.out}（如需重绘请加 --force）`);
    return;
  }
  if (dryRun) {
    const preview = await buildGooglePayload(job, false);
    console.log(`[DRY-RUN] -> ${job.out} (${job.size || '16:9'}, ${job.res || '2K'}, refs=${(job.ref || []).length})`);
    console.log(JSON.stringify(preview, null, 2).slice(0, 600) + '\n...');
    return;
  }
  console.log(`🎨 正在生成: ${job.out} (${resolveModelId(job.model)} · ${job.size || '16:9'} · ${job.res || '2K'} · refs=${(job.ref || []).length})...`);
  let res;
  try {
    res = await runGoogle(job);
  } catch (err) {
    if (err.fallback && EVOLINK_KEY) {
      console.log(`   ↳ Google 通道不可用或额度受限 (${err.message.slice(0, 90)})，自动切换至 Evolink...`);
      res = await runEvolink(job);
    } else {
      throw err;
    }
  }
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, res.buffer);
  console.log(`✅ 完成 [${res.provider}]: ${job.out} (${(res.buffer.length / 1024).toFixed(0)} KB)`);
}

// CLI Parser
const argv = process.argv.slice(2);
if (!argv.length || argv.includes('--help')) {
  console.log('用法:\n  单张: node scripts/nb3_gen.mjs --prompt "..." --out out.jpg [--size 16:9] [--res 2K] [--think high] [--ref a.png]\n  批量: node scripts/nb3_gen.mjs renders_nb3/nb3_day_jobs.json [--force] [--dry-run]');
  process.exit(0);
}

const force = argv.includes('--force');
const dryRun = argv.includes('--dry-run');
const jsonFile = argv.find(a => !a.startsWith('--') && a.endsWith('.json'));

if (jsonFile) {
  const jobs = JSON.parse(fs.readFileSync(path.resolve(jsonFile), 'utf8'));
  // Run with concurrency = 2 to respect rate limits
  let idx = 0;
  const workers = Array.from({ length: Math.min(2, jobs.length) }, async () => {
    while (idx < jobs.length) {
      const j = jobs[idx++];
      await runOne(j, { force, dryRun });
    }
  });
  await Promise.all(workers);
} else {
  const job = { model: 'nb3', size: '16:9', res: '2K', think: 'high', ref: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--prompt') job.prompt = argv[++i];
    else if (a === '--out') job.out = argv[++i];
    else if (a === '--model') job.model = argv[++i];
    else if (a === '--size') job.size = argv[++i];
    else if (a === '--res') job.res = argv[++i];
    else if (a === '--think') job.think = argv[++i];
    else if (a === '--background') job.background = argv[++i];
    else if (a === '--ref') job.ref.push(argv[++i]);
  }
  if (!job.prompt || !job.out) {
    console.error('❌ 单张模式必须提供 --prompt 和 --out 参数');
    process.exit(2);
  }
  await runOne(job, { force, dryRun });
}
