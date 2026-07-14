const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js')
const qrcode = require('qrcode-terminal')
const QRCode = require('qrcode')
const cron = require('node-cron')
const dayjs = require('dayjs')
const fs = require('fs')
const path = require('path')
const express = require('express')
const basicAuth = require('express-basic-auth')
const { createCanvas, registerFont } = require('canvas')
const { GoogleGenerativeAI } = require('@google/generative-ai')
require('dotenv').config()

// ============== AI (Gemini) ==============
const genAI = process.env.GEMINI_API_KEY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null
const aiMemory = new Map() // chatId -> [{role, parts:[{text}]}]
const AI_MAX_TURNS = 10
const AI_SYSTEM = `Kamu adalah asisten AI di dalam BOT Gungde, bot WhatsApp pribadi milik Gungde.
Jawab dalam Bahasa Indonesia santai (kecuali user minta bahasa lain).
Bersifat ringkas dan langsung — ini chat WA, bukan esai panjang. Maksimal beberapa paragraf pendek.
Pakai emoji secukupnya kalau pas. Format markdown WhatsApp: *bold*, _italic_, \`monospace\`, \`\`\`code block\`\`\`.
Gungde adalah developer (web/mobile), kuliah, suka belajar hal teknis. Adjust jawaban sesuai konteks tersebut kalau relevan.`

function formatAiError(e) {
  const msg = e?.message || String(e)
  // Quota / rate limit
  if (msg.includes('429') || /quota/i.test(msg)) {
    const retry = msg.match(/retry in ([\d.]+)s/i) || msg.match(/"retryDelay":"(\d+)s"/i)
    let when = 'Coba lagi sebentar.'
    if (retry) {
      const sec = Math.ceil(parseFloat(retry[1]))
      if (sec < 90) when = `Coba lagi dalam ~*${sec} detik*.`
      else if (sec < 3600) when = `Coba lagi dalam ~*${Math.ceil(sec/60)} menit*.`
      else when = `Coba lagi dalam ~*${Math.ceil(sec/3600)} jam*.`
    }
    const daily = /PerDay|per day/i.test(msg)
    const limitType = daily ? '_harian_' : '_per-menit_'
    return `⏳ *Limit AI ${limitType} habis*\n\n${when}\n\n_Free tier Gemini Flash: ~15 req/menit, ~1.500 req/hari. Reset otomatis (harian reset sekitar jam 14-16 WIB)._`
  }
  // Auth / API key
  if (/401|API key|invalid/i.test(msg) && /key/i.test(msg)) {
    return `🔑 *AI gak terhubung*\nAPI key bermasalah. Cek konfigurasi.`
  }
  // Network
  if (/ENOTFOUND|ECONNREFUSED|fetch failed/i.test(msg)) {
    return `🌐 *AI gak bisa dihubungi*\nKoneksi ke Google bermasalah. Coba lagi nanti.`
  }
  // Default
  return `❌ Error AI: ${msg.split('\n')[0].slice(0, 200)}`
}

const AI_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT',        threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH',       threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
]

async function askGemini(chatId, prompt) {
  if (!genAI) throw new Error('GEMINI_API_KEY belum diset di .env')
  const history = aiMemory.get(chatId) || []
  const model = genAI.getGenerativeModel({
    model: 'gemini-flash-latest',
    systemInstruction: AI_SYSTEM,
    safetySettings: AI_SAFETY_SETTINGS,
    generationConfig: { maxOutputTokens: 800, temperature: 0.7 }
  })
  const chatSession = model.startChat({ history, safetySettings: AI_SAFETY_SETTINGS })
  const result = await chatSession.sendMessage(prompt)
  const answer = result.response.text()
  history.push({ role: 'user', parts: [{ text: prompt }] })
  history.push({ role: 'model', parts: [{ text: answer }] })
  while (history.length > AI_MAX_TURNS * 2) history.shift()
  aiMemory.set(chatId, history)
  return answer
}

// ============== TUGAS+ AI PARSER ==============
const TUGAS_PENDING = new Map() // chatId -> { state, conversation, task, chatIds, expiresAt }
const TUGAS_PENDING_TTL = 5 * 60 * 1000
const botMode = new Set() // chatId yang sedang dalam mode percakapan AI

function fuzzyFindChats(targetNames, chats, currentChatId) {
  if (!targetNames || targetNames.length === 0) {
    return { ok: true, chatIds: [currentChatId] }
  }
  if (targetNames.some(n => n === '__all__' || /\bsemua\b|\bbroadcast\b/i.test(n))) {
    const ids = chats.map(c => c.id)
    return { ok: true, chatIds: ids.length ? ids : [currentChatId] }
  }
  const matched = []
  const unmatched = []
  for (const raw of targetNames) {
    const norm = String(raw).toLowerCase().replace(/\b(grup|group|chat|ke|to)\b/gi, '').trim()
    if (!norm) continue
    const found = chats.find(c => c.name && c.name.toLowerCase().includes(norm))
    if (found) matched.push(found.id)
    else unmatched.push(raw)
  }
  if (unmatched.length) {
    return { ok: false, unmatched, available: chats.map(c => c.name).filter(Boolean) }
  }
  return { ok: true, chatIds: matched.length ? matched : [currentChatId] }
}

async function parseTugasInput(conversation) {
  if (!genAI) throw new Error('GEMINI_API_KEY belum diset di .env')
  const today = dayjs().format('YYYY-MM-DD')
  const now = dayjs().format('HH:mm')
  const dayName = dayjs().format('dddd')
  const year = dayjs().year()
  const chats = loadChats()
  const chatList = chats.length
    ? chats.map(c => `- "${c.name}"${c.isGroup ? ' (grup)' : ''}`).join('\n')
    : '(belum ada)'

  const sys = `Kamu adalah parser tugas untuk WhatsApp bot pribadi. Output HANYA JSON valid, tanpa markdown fence, tanpa komentar.

Hari ini: ${dayName}, ${today} ${now} (Asia/Jakarta), tahun ${year}.

Daftar chat yang dikenal:
${chatList}

Schema output:

Kalau judul DAN deadline (tanggal+jam) bisa diisi dari input user:
{
  "status": "ok",
  "task": {
    "title": "string (kapital sesuai)",
    "description": "string (opsional, default '')",
    "mode": "offline" | "online" | "vclass",
    "deadline_date": "YYYY-MM-DD",
    "deadline_time": "HH:mm",
    "remind_time": "HH:mm",
    "repeat": "once" | "daily"
  },
  "target_names": ["nama chat seperti yang user sebut"]
}

Kalau judul atau deadline GAK JELAS / GAK ADA, balikan klarifikasi:
{
  "status": "ask",
  "question": "Pertanyaan singkat ke user (Bahasa Indonesia santai, max 1 kalimat)"
}

Aturan parsing tanggal:
- "besok" = hari ini + 1 hari
- "lusa" = hari ini + 2 hari
- "minggu depan" = hari ini + 7 hari
- "senin/selasa/.../minggu depan" = hari itu di minggu berikutnya
- "20 mei" / "tanggal 20 mei" → ${year}-05-20 (kalau bulan udah lewat tahun ini, pakai ${year + 1})
- Format "DD/MM/YYYY", "DD-MM-YYYY", "YYYY-MM-DD" → langsung pakai

Aturan parsing jam:
- "jam 11 malam" = 23:00, "jam 8 pagi" = 08:00, "jam 2 siang" = 14:00, "jam 5 sore" = 17:00, "jam 9 malam" = 21:00
- "jam 23:59" / "23.59" → langsung pakai
- "jam 11" tanpa konteks pagi/malam → status "ask" tanya ulang
- Kalau jam ga disebut sama sekali → default "23:59"

Default kalau ga disebut user (JANGAN tanya, langsung pakai default):
- mode = "offline" (kecuali user sebut "online" / "vclass" / "daring")
- remind_time = 2 jam sebelum deadline_time (di hari yang sama). Kalau hasilnya jadi negatif/aneh, pakai "07:00".
- repeat = "once" (kecuali user sebut "daily" / "tiap hari" / "harian" / "setiap hari")

Aturan target_names:
- Array berisi nama chat persis seperti yang user sebut. Contoh: user bilang "kirim ke grup gek" → ["grup gek"]
- Kosong [] = chat sekarang (default kalau user ga nyebut tujuan)
- "ke semua" / "broadcast" → ["__all__"]

PENTING:
- Output WAJIB JSON murni tanpa wrapper \`\`\`json.
- Judul dikapitalisasi proper, mis. "tugas jaringan" → "Tugas Jaringan".
- Hanya nanya kalau judul atau deadline (tanggal/jam) bener-bener ambigu. Field opsional: pakai default, JANGAN nanya.
- Kalau user balas "batal" → tetep balikan status "ask" dgn question "Mau dibatalin?" — handler luar yang kelola pembatalan.`

  const model = genAI.getGenerativeModel({
    model: 'gemini-flash-latest',
    systemInstruction: sys,
    safetySettings: AI_SAFETY_SETTINGS,
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 1500,
      responseMimeType: 'application/json'
    }
  })

  const history = conversation.slice(0, -1).map(m => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.text }]
  }))
  const lastUser = conversation[conversation.length - 1].text
  const chatSession = model.startChat({ history, safetySettings: AI_SAFETY_SETTINGS })
  const result = await chatSession.sendMessage(lastUser)
  const raw = (result.response.text() || '').trim()
  console.log('[tugas+] raw AI output:', JSON.stringify(raw).slice(0, 500))

  // Strategy 1: parse as-is
  // Strategy 2: strip markdown fences
  // Strategy 3: extract first {...} block via brace matching
  const tryParse = (s) => { try { return JSON.parse(s) } catch { return null } }

  let parsed = tryParse(raw)
  if (!parsed) {
    const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    parsed = tryParse(stripped)
  }
  if (!parsed) {
    const start = raw.indexOf('{')
    if (start >= 0) {
      let depth = 0, end = -1, inStr = false, esc = false
      for (let i = start; i < raw.length; i++) {
        const ch = raw[i]
        if (esc) { esc = false; continue }
        if (ch === '\\') { esc = true; continue }
        if (ch === '"') { inStr = !inStr; continue }
        if (inStr) continue
        if (ch === '{') depth++
        else if (ch === '}') { depth--; if (depth === 0) { end = i; break } }
      }
      if (end > start) parsed = tryParse(raw.slice(start, end + 1))
    }
  }
  if (parsed) return parsed

  console.log('[tugas+] JSON parse failed, raw was:', raw)
  return {
    status: 'error',
    message: 'AI gak balikin JSON valid. Coba ulangi dengan kalimat lebih lengkap, atau pakai .tugas / .add.'
  }
}

async function handleParsedTugas(msg, conversation, parsed) {
  if (!parsed || parsed.status === 'error') {
    TUGAS_PENDING.delete(msg.from)
    return msg.reply('❌ ' + (parsed?.message || 'AI gagal parse, coba ulangi dengan kalimat lain'))
  }

  if (parsed.status === 'ask') {
    const fullConv = [...conversation, { role: 'model', text: JSON.stringify(parsed) }]
    TUGAS_PENDING.set(msg.from, {
      state: 'asking',
      conversation: fullConv,
      expiresAt: Date.now() + TUGAS_PENDING_TTL
    })
    return msg.reply(`🤖 ${parsed.question}\n\n_Balas *batal* untuk batalkan._`)
  }

  if (parsed.status === 'ok' && parsed.task) {
    const chats = loadChats()
    const result = fuzzyFindChats(parsed.target_names || [], chats, msg.from)
    if (!result.ok) {
      TUGAS_PENDING.delete(msg.from)
      const list = result.available.length
        ? result.available.slice(0, 20).map(n => `- ${n}`).join('\n')
        : '(belum ada chat tercatat)'
      return msg.reply(`❌ Chat *${result.unmatched.join(', ')}* gak ketemu.\n\n*Chat yang tersedia:*\n${list}\n\n_Coba sebut nama yang lebih mirip, atau ulangi tanpa target (default ke chat ini)._`)
    }

    const targetNames = result.chatIds.map(id => {
      const c = chats.find(x => x.id === id)
      return c?.name || id
    })

    const t = parsed.task
    TUGAS_PENDING.set(msg.from, {
      state: 'confirming',
      task: {
        title: t.title,
        description: t.description || '',
        mode: t.mode || 'offline',
        deadline_date: t.deadline_date,
        deadline_time: t.deadline_time || '23:59',
        remind_time: t.remind_time,
        repeat: t.repeat || 'once'
      },
      chatIds: result.chatIds,
      expiresAt: Date.now() + TUGAS_PENDING_TTL
    })

    return msg.reply(
`📋 *Mau simpan tugas ini?*

• Judul: ${t.title}
• Deskripsi: ${t.description || '-'}
• Mode: ${t.mode || 'offline'}
• Deadline: ${t.deadline_date} ${t.deadline_time || '23:59'}
• Remind: ${t.remind_time}
• Ulangi: ${t.repeat || 'once'}
• Kirim ke: ${targetNames.join(', ')}

Balas *ya* untuk simpan, *batal* untuk batal.`
    )
  }

  TUGAS_PENDING.delete(msg.from)
  return msg.reply('❌ Output AI tidak dikenali, coba ulangi')
}

// Register emoji font (untuk .crt stiker)
try {
  registerFont('/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf', { family: 'NotoEmoji' })
} catch (e) { console.log('⚠️ Emoji font register failed:', e.message) }

const TASK_FILE = './tasks.json'
const CHAT_FILE = './chats.json'
const NOTE_FILE = './notes.json'
const NEWS_FILE = './news_schedules.json'
const UPLOAD_DIR = './uploads'
if (!fs.existsSync(TASK_FILE)) fs.writeFileSync(TASK_FILE, '[]')
if (!fs.existsSync(CHAT_FILE)) fs.writeFileSync(CHAT_FILE, '[]')
if (!fs.existsSync(NOTE_FILE)) fs.writeFileSync(NOTE_FILE, '[]')
if (!fs.existsSync(NEWS_FILE)) fs.writeFileSync(NEWS_FILE, '[]')
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true })

const client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-setuid-sandbox',
      '--disable-accelerated-2d-canvas',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-site-isolation-trials'
    ],
    protocolTimeout: 300000
  }
})

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8)

// ============== STORAGE HELPERS ==============
const loadTasks = () => {
  const raw = JSON.parse(fs.readFileSync(TASK_FILE))
  let mutated = false
  for (const t of raw) {
    if (!t.id) { t.id = genId(); mutated = true }
    // migrate single chatId -> chatIds array
    if (!t.chatIds) {
      t.chatIds = t.chatId ? [t.chatId] : []
      delete t.chatId
      mutated = true
    }
  }
  if (mutated) fs.writeFileSync(TASK_FILE, JSON.stringify(raw, null, 2))
  return raw
}
const saveTasks = (t) => fs.writeFileSync(TASK_FILE, JSON.stringify(t, null, 2))

const loadChats = () => JSON.parse(fs.readFileSync(CHAT_FILE))
const saveChats = (c) => fs.writeFileSync(CHAT_FILE, JSON.stringify(c, null, 2))
const upsertChat = (entry) => {
  const list = loadChats()
  const idx = list.findIndex(x => x.id === entry.id)
  if (idx === -1) list.push(entry)
  else list[idx] = { ...list[idx], ...entry }
  saveChats(list)
}

const loadNotes = () => {
  const raw = JSON.parse(fs.readFileSync(NOTE_FILE))
  let mutated = false
  for (const n of raw) {
    if (!n.id) { n.id = genId(); mutated = true }
    if (!n.chatIds) {
      n.chatIds = n.chatId ? [n.chatId] : []
      delete n.chatId
      mutated = true
    }
  }
  if (mutated) fs.writeFileSync(NOTE_FILE, JSON.stringify(raw, null, 2))
  return raw
}
const saveNotes = (n) => fs.writeFileSync(NOTE_FILE, JSON.stringify(n, null, 2))

const loadSchedules = () => JSON.parse(fs.readFileSync(NEWS_FILE))
const saveSchedules = (s) => fs.writeFileSync(NEWS_FILE, JSON.stringify(s, null, 2))

// ============== STATUS ==============
const botStatus = { online: false, qr: null, lastReady: null }
client.on('qr', qr => {
  botStatus.qr = qr
  qrcode.generate(qr, { small: true })
})
client.on('ready', () => {
  botStatus.online = true
  botStatus.qr = null
  botStatus.lastReady = new Date().toISOString()
  console.log('✅ Bot Gungde online')
})
client.on('disconnected', (reason) => {
  botStatus.online = false
  console.log('⚠️ Bot disconnected:', reason)
})

// ============== STICKER RENDERER (via Chromium bot — emoji native) ==============
async function renderStickerPNG(text) {
  const browser = client.pupBrowser
  if (!browser) throw new Error('Bot belum siap, tunggu sampai online lalu coba lagi')
  const page = await browser.newPage()
  try {
    await page.setViewport({ width: 512, height: 512, deviceScaleFactor: 1 })
    const safe = String(text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>')
    await page.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:512px;height:512px;background:#fff;overflow:hidden;font-family:'Noto Color Emoji','Apple Color Emoji','Segoe UI Emoji','DejaVu Sans',sans-serif}
  #wrap{
    width:512px;height:512px;padding:28px;
    display:flex;align-items:center;justify-content:center;
  }
  #t{
    width:100%;
    text-align:center !important;
    text-align-last:center !important;
    text-justify:none !important;
    font-weight:800;color:#000;
    line-height:1.15;
    overflow-wrap:normal;word-break:normal;
    white-space:normal;
  }
</style></head><body>
<div id="wrap"><div id="t">${safe}</div></div>
<script>
  const t = document.getElementById('t');
  const maxH = 456, maxW = 456;
  let size = 240;
  t.style.fontSize = size + 'px';
  // Phase 1: shrink sampai semua kata muat horizontal & total muat vertikal
  while (size > 18 && (t.offsetHeight > maxH || t.scrollWidth > maxW)) {
    size -= 4;
    t.style.fontSize = size + 'px';
  }
  // Phase 2 (safety): kalau masih ada kata super-panjang yg gak muat, izinkan break
  if (t.scrollWidth > maxW || t.offsetHeight > maxH) {
    t.style.overflowWrap = 'anywhere';
    t.style.wordBreak = 'break-word';
    while (size > 18 && t.offsetHeight > maxH) {
      size -= 4;
      t.style.fontSize = size + 'px';
    }
  }
</script>
</body></html>`)
    await new Promise(r => setTimeout(r, 80)) // tunggu render emoji selesai
    const buf = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 512, height: 512 } })
    return buf
  } finally {
    await page.close().catch(() => {})
  }
}

// ============== WEATHER HELPERS ==============
async function geocode(query) {
  const key = process.env.OPENWEATHER_API_KEY
  if (!key) throw new Error('OPENWEATHER_API_KEY belum diset')
  const url = `https://api.openweathermap.org/geo/1.0/direct?q=${encodeURIComponent(query)}&limit=1&appid=${key}`
  const res = await fetch(url).then(r => r.json())
  if (!Array.isArray(res) || res.length === 0) throw new Error('Lokasi tidak ditemukan')
  const { lat, lon, name, local_names } = res[0]
  return { lat, lon, displayName: (local_names && local_names.id) || name }
}

async function fetchWeather(query, day = 'today') {
  const key = process.env.OPENWEATHER_API_KEY
  if (!key) throw new Error('OPENWEATHER_API_KEY belum diset')
  const { lat, lon, displayName } = await geocode(query)

  if (day === 'tomorrow') {
    const url = `https://api.openweathermap.org/data/2.5/forecast?lat=${lat}&lon=${lon}&units=metric&lang=id&appid=${key}`
    const data = await fetch(url).then(r => r.json())
    if (data.cod !== '200') throw new Error('Data cuaca tidak tersedia')
    const tom = data.list.find(i => i.dt_txt.includes('12:00:00'))
    if (!tom) throw new Error('Data cuaca besok tidak tersedia')
    return {
      day: 'tomorrow',
      city: displayName,
      temp: Math.round(tom.main.temp),
      desc: tom.weather[0].description,
      main: tom.weather[0].main.toLowerCase()
    }
  }
  const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&units=metric&lang=id&appid=${key}`
  const r = await fetch(url).then(res => res.json())
  if (r.cod !== 200) throw new Error('Data cuaca tidak tersedia')
  return {
    day: 'today',
    city: displayName,
    temp: Math.round(r.main.temp),
    feels: Math.round(r.main.feels_like),
    humidity: r.main.humidity,
    wind: Math.round(r.wind.speed * 3.6),
    clouds: r.clouds.all,
    desc: r.weather[0].description,
    sunrise: new Date(r.sys.sunrise * 1000).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }),
    sunset: new Date(r.sys.sunset * 1000).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
  }
}

function formatWeatherMsg(w) {
  if (w.day === 'tomorrow') {
    let advice = `• Cocok untuk aktivitas luar\n• Tetap semangat 💪`
    if (w.main.includes('rain') || w.main.includes('thunder')) {
      advice = `• 🏍️ Bawa jas hujan & kurangi kecepatan\n• 🚗 Hati-hati jalan licin\n• ⏰ Berangkat lebih awal`
    }
    return `☀️ Prediksi Cuaca Besok — ${w.city}\n🌡️ ${w.temp}°C\n☁️ ${w.desc}\n\n✅ Saran:\n${advice}`
  }
  return `🌦️ ${w.city}\n🌡️ ${w.temp}°C (terasa ${w.feels}°C)\n💧 Kelembapan: ${w.humidity}%\n🌬️ Angin: ${w.wind} km/jam\n☁️ Awan: ${w.clouds}%\n🌅 Sunrise: ${w.sunrise}\n🌇 Sunset: ${w.sunset}`
}

// ============== BERITA (Google News RSS) ==============
const NEWS_TOPICS = {
  umum: null,
  teknologi: 'TECHNOLOGY',
  olahraga: 'SPORTS',
  bisnis: 'BUSINESS',
  hiburan: 'ENTERTAINMENT',
  sains: 'SCIENCE',
  kesehatan: 'HEALTH',
  nasional: 'NATION',
  dunia: 'WORLD'
}

function newsUrl(category) {
  const cat = (category || 'umum').toLowerCase().trim()
  if (!cat || cat === 'umum') {
    return 'https://news.google.com/rss?hl=id&gl=ID&ceid=ID:id'
  }
  if (NEWS_TOPICS[cat]) {
    return `https://news.google.com/rss/headlines/section/topic/${NEWS_TOPICS[cat]}?hl=id&gl=ID&ceid=ID:id`
  }
  return `https://news.google.com/rss/search?q=${encodeURIComponent(cat)}&hl=id&gl=ID&ceid=ID:id`
}

function unCdata(s) {
  return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim()
}

async function fetchNews(category, limit = 5) {
  const res = await fetch(newsUrl(category), {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BOT-Gungde/1.0)' }
  })
  if (!res.ok) throw new Error(`Gagal fetch berita (HTTP ${res.status})`)
  const xml = await res.text()
  const items = []
  const re = /<item>([\s\S]*?)<\/item>/g
  let m
  while ((m = re.exec(xml)) && items.length < limit) {
    const block = m[1]
    const title = unCdata((block.match(/<title>([\s\S]*?)<\/title>/) || [, ''])[1])
    const link = unCdata((block.match(/<link>([\s\S]*?)<\/link>/) || [, ''])[1])
    const pubDate = unCdata((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [, ''])[1])
    const source = unCdata((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [, ''])[1])
    if (title && link) items.push({ title, link, pubDate, source })
  }
  return items
}

// URL shortener via TinyURL — gratis, no auth. Cache hasil per URL.
const shortUrlCache = new Map()
async function shortenUrl(url, timeout = 4000) {
  if (!url || typeof url !== 'string') return url
  if (shortUrlCache.has(url)) return shortUrlCache.get(url)
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeout)
    const r = await fetch('https://tinyurl.com/api-create.php?url=' + encodeURIComponent(url), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BOT-Gungde/1.0)' },
      signal: ctrl.signal
    })
    clearTimeout(t)
    if (!r.ok) return url
    const short = (await r.text()).trim()
    if (!short.startsWith('http')) return url
    shortUrlCache.set(url, short)
    if (shortUrlCache.size > 300) {
      const oldest = shortUrlCache.keys().next().value
      shortUrlCache.delete(oldest)
    }
    return short
  } catch {
    return url
  }
}

async function withShortLinks(items) {
  return Promise.all(items.map(async it => ({
    ...it,
    link: await shortenUrl(it.link)
  })))
}

function relativeTime(dateStr) {
  if (!dateStr) return ''
  const d = dayjs(dateStr)
  if (!d.isValid()) return ''
  const min = dayjs().diff(d, 'minute')
  if (min < 1) return 'baru saja'
  if (min < 60) return `${min} menit lalu`
  const hr = dayjs().diff(d, 'hour')
  if (hr < 24) return `${hr} jam lalu`
  const day = dayjs().diff(d, 'day')
  return `${day} hari lalu`
}

function formatNewsMsg(items, category) {
  const cat = (category || 'umum').toLowerCase()
  const label = cat === 'umum' ? 'Berita Terkini' : `Berita: ${category}`
  const date = dayjs().format('DD MMM YYYY HH:mm')
  if (!items.length) return `📰 *${label}*\n\n_Belum ada berita yang ditemukan._`
  const body = items.map((it, i) => {
    let title = it.title
    if (it.source && title.endsWith(` - ${it.source}`)) {
      title = title.slice(0, -(it.source.length + 3))
    }
    const time = relativeTime(it.pubDate)
    const meta = [it.source, time].filter(Boolean).join(' · ')
    return `*${i + 1}.* ${title}${meta ? `\n_${meta}_` : ''}\n${it.link}`
  }).join('\n\n')
  return `📰 *${label}* — _${date}_\n\n${body}`
}

// Parse "<category> [ke <chats>]" or "ke <chats>" or "<category>" or ""
function parseBeritaArgs(args) {
  const trimmed = (args || '').trim()
  if (!trimmed) return { category: 'umum', chatPart: '' }
  if (/^ke\s+/i.test(trimmed)) {
    return { category: 'umum', chatPart: trimmed.replace(/^ke\s+/i, '').trim() }
  }
  const m = trimmed.match(/^(.+?)\s+ke\s+(.+)$/i)
  if (m) return { category: m[1].trim().toLowerCase(), chatPart: m[2].trim() }
  return { category: trimmed.toLowerCase(), chatPart: '' }
}

function resolveTargetChats(chatPart, currentChatId) {
  if (!chatPart) return { ok: true, chatIds: [currentChatId] }
  const names = chatPart.split(/\s+dan\s+|,/i).map(s => s.trim()).filter(Boolean)
  return fuzzyFindChats(names, loadChats(), currentChatId)
}

// ================= MESSAGE HANDLER =================
client.on('message', async (msg) => {
  const text = msg.body.trim()

  // auto-collect chat
  try {
    const chat = await msg.getChat()
    upsertChat({ id: msg.from, name: chat.name || msg.from, isGroup: !!chat.isGroup })
  } catch (e) { /* ignore */ }

  // ===== TUGAS+ PENDING CONTINUATION =====
  // Handle multi-turn conversation for .tugas+ (nanya balik / konfirmasi)
  if (TUGAS_PENDING.has(msg.from) && !text.startsWith('.tugas+')) {
    const pending = TUGAS_PENDING.get(msg.from)
    if (Date.now() > pending.expiresAt) {
      TUGAS_PENDING.delete(msg.from)
    } else {
      const lower = text.toLowerCase().trim()
      const isCancel = ['batal', 'cancel', 'gak', 'ga', 'no', 'tidak', 'nope'].includes(lower)
      if (isCancel) {
        TUGAS_PENDING.delete(msg.from)
        return msg.reply('❌ Dibatalkan')
      }
      if (pending.state === 'confirming') {
        if (['ya', 'iya', 'oke', 'ok', 'okay', 'gas', 'simpan', 'y'].includes(lower)) {
          const tasks = loadTasks()
          tasks.push({
            id: genId(),
            ...pending.task,
            chatIds: pending.chatIds,
            done: false
          })
          saveTasks(tasks)
          TUGAS_PENDING.delete(msg.from)
          return msg.reply(`✅ Tugas ditambahkan:\n${pending.task.title}`)
        }
        return msg.reply('Balas *ya* untuk simpan atau *batal* untuk batal')
      }
      if (pending.state === 'asking') {
        msg.react('🤖').catch(() => {})
        pending.conversation.push({ role: 'user', text })
        try {
          const parsed = await parseTugasInput(pending.conversation)
          return handleParsedTugas(msg, pending.conversation, parsed)
        } catch (e) {
          TUGAS_PENDING.delete(msg.from)
          return msg.reply(formatAiError(e))
        }
      }
    }
  }

  // ===== BOT MODE =====
  if (text === '/bot') {
    botMode.add(msg.from)
    return msg.reply('🤖 *Mode bot aktif*\n\nSekarang semua pesanmu akan dijawab oleh AI.\nKetik */stop*, */exit*, atau */keluar* untuk keluar mode bot.')
  }
  if (['/stop', '/exit', '/keluar'].includes(text.toLowerCase())) {
    if (botMode.has(msg.from)) {
      botMode.delete(msg.from)
      return msg.reply('👋 *Mode bot dimatikan*\n\nKembali ke mode normal.')
    }
    return msg.reply('❌ Kamu sedang tidak dalam mode bot.')
  }

  // ===== BOT MODE: AUTO AI =====
  if (botMode.has(msg.from) && !text.startsWith('.') && !text.startsWith('/')) {
    try {
      msg.react('🤔').catch(() => {})
      const answer = await askGemini(msg.from, text)
      return msg.reply(answer)
    } catch (e) {
      return msg.reply(formatAiError(e))
    }
  }

  // ===== INTRO =====
  if (text === '.intro') {
    return msg.reply(
`👋 *BOT Gungde* 🤖

📋 *Tugas & Reminder*
.tugas — template tambah tugas
.tugas+ <kalimat> — tambah pakai bahasa natural
.add Judul, YYYY-MM-DD, HH:mm, once|daily
.list — lihat tugas  |  .del <n> — hapus

📝 *Catatan*
.note <isi> — simpan  |  .notes — lihat  |  .delnote <n>

🤖 *AI Tanya Jawab*
.bot <pertanyaan> — tanya AI sekali
/bot — mode bot otomatis  |  /stop — keluar
.clr — clear memori AI

🎨 *Stiker* — .crt <teks/emoji>
🌦️ *Cuaca* — .cuaca <kota> / .cuaca besok <kota>
📰 *Berita* — .berita [kategori] / .beritaset HH:mm

✨ Dashboard: agungbot.marserver.my.id`
    )
  }

  // ===== AI BOT =====
  if (text === '.clr' || text === '.botreset') {
    aiMemory.delete(msg.from)
    botMode.delete(msg.from)
    return msg.reply('🧹 Memori percakapan AI dibersihkan. Mode bot juga dimatikan.')
  }
  if (text.startsWith('.bot ') || text === '.bot') {
    const q = text.slice(4).trim()
    if (!q) return msg.reply('❌ Contoh: .bot jelasin singkat soal hooks di react')
    try {
      msg.react('🤔').catch(() => {})
      const answer = await askGemini(msg.from, q)
      return msg.reply(answer)
    } catch (e) {
      return msg.reply(formatAiError(e))
    }
  }

  // ===== TUGAS+ (AI parser) =====
  if (text.startsWith('.tugas+')) {
    const input = text.slice('.tugas+'.length).trim()
    if (!input) {
      return msg.reply(
`🤖 *.tugas+* — tambah tugas pakai bahasa natural.

Contoh:
• .tugas+ tambahin tugas jaringan deadline besok jam 23:59
• .tugas+ catat tugas kalkulus tanggal 20/05/2026 jam 9 malam, remind jam 7 pagi, daily, ke grup gek
• .tugas+ tugas presentasi lusa jam 14:00 mode online, kirim ke kuliah`
      )
    }
    TUGAS_PENDING.delete(msg.from)
    msg.react('🤖').catch(() => {})
    try {
      const conversation = [{ role: 'user', text: input }]
      const parsed = await parseTugasInput(conversation)
      return handleParsedTugas(msg, conversation, parsed)
    } catch (e) {
      return msg.reply(formatAiError(e))
    }
  }

  // ===== TEMPLATE TUGAS =====
  if (text === '.tugas') {
    return msg.reply(
`📝 TAMBAH TUGAS

Judul:
Deskripsi:
Mode (offline/online/vclass):
Deadline (YYYY-MM-DD hh:mm):
Jam Reminder (hh:mm):
Ulangi (once/daily):`
    )
  }

  // ===== PARSE TEMPLATE =====
  if (text.startsWith('Judul:')) {
    const data = {}
    text.split('\n').forEach(l => {
      const [k, ...v] = l.split(':')
      if (k && v.length) data[k.trim().toLowerCase()] = v.join(':').trim()
    })
    if (!data.judul || !data.deadline || !data['jam reminder']) {
      return msg.reply('❌ Format belum lengkap')
    }
    const [dd, dt] = data.deadline.split(' ')
    const tasks = loadTasks()
    tasks.push({
      id: genId(),
      title: data.judul,
      description: data.deskripsi || '',
      mode: data.mode || 'offline',
      deadline_date: dd,
      deadline_time: dt || '23:59',
      remind_time: data['jam reminder'],
      repeat: data.ulangi || 'once',
      chatIds: [msg.from],
      done: false
    })
    saveTasks(tasks)
    return msg.reply(`✅ Tugas ditambahkan:\n${data.judul}`)
  }

  // ===== ADD CEPAT =====
  if (text.startsWith('.add')) {
    const p = text.replace('.add', '').split(',').map(x => x.trim())
    if (p.length < 4) return msg.reply('❌ Format salah')
    const [title, deadlineFull, remind, repeat] = p
    const [dd, dt] = deadlineFull.split(' ')
    const tasks = loadTasks()
    tasks.push({
      id: genId(),
      title,
      description: '',
      mode: 'offline',
      deadline_date: dd,
      deadline_time: dt || '23:59',
      remind_time: remind,
      repeat: repeat || 'once',
      chatIds: [msg.from],
      done: false
    })
    saveTasks(tasks)
    return msg.reply(`✅ Tugas ditambahkan:\n${title}`)
  }

  // ===== LIST TASKS =====
  if (text === '.list') {
    const t = loadTasks().filter(x => !x.done && (x.chatIds || []).includes(msg.from))
    if (!t.length) return msg.reply('📭 Tidak ada tugas')
    return msg.reply(
      t.map((x, i) => `${i + 1}. --- ${x.title} ---\n📝 ${x.description || '-'}\n📍 ${x.mode}\n🗓️ Tengat tanggal: ${x.deadline_date}\n⏱️ Tengat waktu: ${x.deadline_time}`).join('\n\n')
    )
  }

  // ===== DELETE TASK =====
  if (text.startsWith('.del ') || text === '.del') {
    const i = parseInt(text.split(' ')[1]) - 1
    const all = loadTasks()
    const visible = all.filter(x => !x.done && (x.chatIds || []).includes(msg.from))
    if (!visible[i]) return msg.reply('❌ Nomor tidak valid')
    const target = visible[i]
    const idx = all.findIndex(x => x.id === target.id)
    if (idx >= 0) {
      target.chatIds = (target.chatIds || []).filter(c => c !== msg.from)
      if (target.chatIds.length === 0) all.splice(idx, 1)
      saveTasks(all)
    }
    return msg.reply(`🗑️ Dihapus: ${target.title}`)
  }

  // ===== NOTES =====
  if (text === '.notes') {
    const list = loadNotes().filter(n => (n.chatIds || []).includes(msg.from))
    if (!list.length) return msg.reply('📭 Belum ada catatan.\nKetik *.note <isi>* untuk membuat catatan.')
    return msg.reply(
      '📝 Catatan kamu:\n\n' +
      list.slice(-15).map((n, i) =>
        `${i + 1}. ${n.content}\n_📅 ${dayjs(n.createdAt).format('DD MMM YYYY HH:mm')}_`
      ).join('\n\n')
    )
  }

  if (text.startsWith('.delnote')) {
    const i = parseInt(text.split(' ')[1]) - 1
    const all = loadNotes()
    const visible = all.filter(n => (n.chatIds || []).includes(msg.from)).slice(-15)
    if (!visible[i]) return msg.reply('❌ Nomor tidak valid')
    const target = visible[i]
    const idx = all.findIndex(n => n.id === target.id)
    if (idx >= 0) {
      target.chatIds = (target.chatIds || []).filter(c => c !== msg.from)
      if (target.chatIds.length === 0) all.splice(idx, 1)
      saveNotes(all)
    }
    return msg.reply(`🗑️ Catatan dihapus`)
  }

  if (text.startsWith('.note ') || text === '.note') {
    const content = text.slice(5).trim()
    if (!content) return msg.reply('❌ Contoh: .note Beli susu besok pagi')
    const notes = loadNotes()
    notes.push({
      id: genId(),
      content,
      chatIds: [msg.from],
      createdAt: new Date().toISOString()
    })
    saveNotes(notes)
    return msg.reply(`📝 Catatan disimpan ✅`)
  }

  // ===== STIKER =====
  if (text.startsWith('.crt')) {
    const c = text.replace('.crt', '').trim()
    if (!c) return msg.reply('❌ Teks kosong\nContoh: .crt Halo dunia 🌍')
    try {
      const buf = await renderStickerPNG(c)
      const media = new MessageMedia('image/png', buf.toString('base64'))
      return msg.reply(media, undefined, { sendMediaAsSticker: true })
    } catch (e) {
      return msg.reply('❌ Gagal bikin stiker: ' + e.message)
    }
  }

  // ===== BERITA SCHEDULE: LIST =====
  if (text === '.beritalist') {
    const all = loadSchedules()
    const mine = all.filter(s => s.createdBy === msg.from || (s.chatIds || []).includes(msg.from))
    if (!mine.length) return msg.reply('📭 Belum ada jadwal berita.\nPasang dengan:\n.beritaset HH:mm <kategori> [ke <chat>]')
    const chats = loadChats()
    return msg.reply('📅 *Jadwal Berita:*\n\n' + mine.map((s, i) => {
      const names = (s.chatIds || []).map(id => chats.find(c => c.id === id)?.name || id).join(', ')
      return `${i + 1}. *${s.time}* — ${s.category}\n   → ${names}`
    }).join('\n\n'))
  }

  // ===== BERITA SCHEDULE: DELETE =====
  if (text.startsWith('.beritadel')) {
    const i = parseInt(text.split(/\s+/)[1]) - 1
    const all = loadSchedules()
    const mine = all.filter(s => s.createdBy === msg.from || (s.chatIds || []).includes(msg.from))
    if (isNaN(i) || !mine[i]) return msg.reply('❌ Nomor tidak valid. Cek `.beritalist`')
    const target = mine[i]
    const idx = all.findIndex(s => s.id === target.id)
    if (idx >= 0) {
      all.splice(idx, 1)
      saveSchedules(all)
    }
    return msg.reply(`🗑️ Jadwal *${target.time} — ${target.category}* dihapus`)
  }

  // ===== BERITA SCHEDULE: SET =====
  if (text.startsWith('.beritaset')) {
    const args = text.slice('.beritaset'.length).trim()
    if (!args) {
      return msg.reply(
`📰 *.beritaset* — pasang jadwal berita otomatis.

Format: .beritaset HH:mm <kategori> [ke <chat>]

Contoh:
• .beritaset 07:00 umum
• .beritaset 18:00 teknologi ke gek group
• .beritaset 09:00 olahraga ke testing dan gek group
• .beritaset 06:30 luar angkasa

Kategori preset: umum, teknologi, olahraga, bisnis, hiburan, sains, kesehatan, nasional, dunia.
Atau pakai keyword bebas (mis. "neurosains", "gempa", dll).`
      )
    }
    const tm = args.match(/^(\d{1,2}):(\d{2})\s*(.*)$/)
    if (!tm) return msg.reply('❌ Jam tidak valid. Format: HH:mm — contoh 07:00')
    const hh = tm[1].padStart(2, '0')
    const mm = tm[2]
    if (parseInt(hh) > 23 || parseInt(mm) > 59) return msg.reply('❌ Jam tidak valid')
    const time = `${hh}:${mm}`
    const { category, chatPart } = parseBeritaArgs(tm[3])
    const result = resolveTargetChats(chatPart, msg.from)
    if (!result.ok) {
      const list = result.available.slice(0, 20).map(n => `- ${n}`).join('\n')
      return msg.reply(`❌ Chat *${result.unmatched.join(', ')}* gak ketemu.\n\n*Chat yang tersedia:*\n${list}`)
    }
    const all = loadSchedules()
    all.push({
      id: genId(),
      time,
      category,
      chatIds: result.chatIds,
      createdBy: msg.from,
      createdAt: new Date().toISOString()
    })
    saveSchedules(all)
    const chats = loadChats()
    const names = result.chatIds.map(id => chats.find(c => c.id === id)?.name || id).join(', ')
    return msg.reply(`✅ Jadwal berita dipasang:\n• Jam: ${time}\n• Kategori: ${category}\n• Kirim ke: ${names}`)
  }

  // ===== BERITA: ON-DEMAND =====
  if (text === '.berita' || text.startsWith('.berita ')) {
    const args = text === '.berita' ? '' : text.slice('.berita '.length).trim()
    const { category, chatPart } = parseBeritaArgs(args)
    const result = resolveTargetChats(chatPart, msg.from)
    if (!result.ok) {
      const list = result.available.slice(0, 20).map(n => `- ${n}`).join('\n')
      return msg.reply(`❌ Chat *${result.unmatched.join(', ')}* gak ketemu.\n\n*Chat yang tersedia:*\n${list}`)
    }
    msg.react('📰').catch(() => {})
    try {
      const items = await fetchNews(category)
      const shortItems = await withShortLinks(items)
      const body = formatNewsMsg(shortItems, category)
      for (const cid of result.chatIds) {
        await client.sendMessage(cid, body).catch(() => {})
      }
      if (!result.chatIds.includes(msg.from)) {
        return msg.reply(`✅ Berita dikirim ke ${result.chatIds.length} chat`)
      }
      return
    } catch (e) {
      return msg.reply('❌ Gagal ambil berita: ' + e.message)
    }
  }

  // ===== CUACA =====
  if (text.startsWith('.cuaca')) {
    const args = text.replace('.cuaca', '').trim()
    try {
      if (args.startsWith('besok')) {
        const loc = args.replace('besok', '').trim()
        if (!loc) return msg.reply('❌ Contoh: .cuaca besok Denpasar')
        const w = await fetchWeather(loc, 'tomorrow')
        return msg.reply(formatWeatherMsg(w))
      }
      if (!args) return msg.reply('❌ Contoh: .cuaca Denpasar')
      const w = await fetchWeather(args, 'today')
      return msg.reply(formatWeatherMsg(w))
    } catch (e) {
      return msg.reply('❌ ' + e.message)
    }
  }
})

// ================= CRON =================
const newsFireGuard = new Set() // prevent double-fire if cron tick runs >1x per minute

cron.schedule('* * * * *', async () => {
  const now = dayjs()
  const hhmm = now.format('HH:mm')
  const guardKey = now.format('YYYY-MM-DD HH:mm')

  // ----- News schedules -----
  if (!newsFireGuard.has(guardKey)) {
    newsFireGuard.add(guardKey)
    if (newsFireGuard.size > 10) {
      const oldest = [...newsFireGuard].slice(0, newsFireGuard.size - 10)
      oldest.forEach(k => newsFireGuard.delete(k))
    }
    const schedules = loadSchedules()
    const dueList = schedules.filter(s => s.time === hhmm)
    for (const s of dueList) {
      try {
        const items = await fetchNews(s.category)
        const shortItems = await withShortLinks(items)
        const body = formatNewsMsg(shortItems, s.category)
        for (const cid of (s.chatIds || [])) {
          await client.sendMessage(cid, body).catch(e => console.log('[news] send err:', e.message))
        }
      } catch (e) {
        console.log('[news] fetch err:', e.message)
      }
    }
  }

  const tasks = loadTasks()

  tasks.forEach(t => {
    if (t.done) return
    const d = dayjs(`${t.deadline_date} ${t.deadline_time}`)
    const r = dayjs(`${now.format('YYYY-MM-DD')} ${t.remind_time}`)

    if (now.isSame(d, 'minute')) {
      const body =
`⏰ DEADLINE TIBA

📌 Judul: ${t.title}
🗓️ Tengat tanggal: ${t.deadline_date}
⏱️ Tengat waktu: ${t.deadline_time}

⚠️ Waktu sudah habis!`
      for (const cid of (t.chatIds || [])) client.sendMessage(cid, body).catch(() => {})
      t.done = true
      return
    }
    if (now.isAfter(d)) { t.done = true; return }
    if (now.isSame(r, 'minute')) {
      const body =
`⏰ REMINDER TUGAS

📌 Judul: ${t.title}
📝 Deskripsi: ${t.description || '-'}
🏫 Mode: ${t.mode}
🗓️ Tengat tanggal: ${t.deadline_date}
⏱️ Tengat waktu: ${t.deadline_time}`
      for (const cid of (t.chatIds || [])) client.sendMessage(cid, body).catch(() => {})
      if (t.repeat === 'once') t.done = true
    }
  })
  saveTasks(tasks)
})

// ================= DASHBOARD =================
const app = express()
app.use(express.json({ limit: '2mb' }))

const DASH_USER = process.env.DASHBOARD_USER || 'admin'
const DASH_PASS = process.env.DASHBOARD_PASS || 'changeme'
app.use(basicAuth({
  users: { [DASH_USER]: DASH_PASS },
  challenge: true,
  realm: 'wa-home-bot'
}))

// Force fresh HTML on every load (mobile Safari ngecache parah)
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    res.set('Pragma', 'no-cache')
    res.set('Expires', '0')
  }
  next()
})
app.use(express.static(path.join(__dirname, 'public')))

// --- TASKS ---
app.get('/api/tasks', (req, res) => res.json(loadTasks()))
app.post('/api/tasks', (req, res) => {
  const b = req.body || {}
  const chatIds = Array.isArray(b.chatIds) ? b.chatIds : (b.chatId ? [b.chatId] : [])
  if (!b.title || !b.deadline_date || !b.remind_time || !chatIds.length) {
    return res.status(400).json({ error: 'title, deadline_date, remind_time, chatIds required' })
  }
  const tasks = loadTasks()
  const task = {
    id: genId(),
    title: b.title,
    description: b.description || '',
    mode: b.mode || 'offline',
    deadline_date: b.deadline_date,
    deadline_time: b.deadline_time || '23:59',
    remind_time: b.remind_time,
    repeat: b.repeat || 'once',
    chatIds,
    done: !!b.done
  }
  tasks.push(task)
  saveTasks(tasks)
  res.json(task)
})
app.put('/api/tasks/:id', (req, res) => {
  const tasks = loadTasks()
  const i = tasks.findIndex(t => t.id === req.params.id)
  if (i === -1) return res.status(404).json({ error: 'not found' })
  const allowed = ['title', 'description', 'mode', 'deadline_date', 'deadline_time', 'remind_time', 'repeat', 'chatIds', 'done']
  for (const k of allowed) if (k in req.body) tasks[i][k] = req.body[k]
  if ('chatId' in req.body && !('chatIds' in req.body)) {
    tasks[i].chatIds = req.body.chatId ? [req.body.chatId] : []
  }
  saveTasks(tasks)
  res.json(tasks[i])
})
app.delete('/api/tasks/:id', (req, res) => {
  const tasks = loadTasks()
  const i = tasks.findIndex(t => t.id === req.params.id)
  if (i === -1) return res.status(404).json({ error: 'not found' })
  const removed = tasks.splice(i, 1)[0]
  saveTasks(tasks)
  res.json(removed)
})

// --- NOTES ---
app.get('/api/notes', (req, res) => res.json(loadNotes()))
app.post('/api/notes', (req, res) => {
  const b = req.body || {}
  if (!b.content) return res.status(400).json({ error: 'content required' })
  const chatIds = Array.isArray(b.chatIds) ? b.chatIds : (b.chatId ? [b.chatId] : [])
  const notes = loadNotes()
  const note = {
    id: genId(),
    content: b.content,
    chatIds,
    createdAt: new Date().toISOString()
  }
  notes.push(note)
  saveNotes(notes)
  res.json(note)
})
app.put('/api/notes/:id', (req, res) => {
  const notes = loadNotes()
  const i = notes.findIndex(n => n.id === req.params.id)
  if (i === -1) return res.status(404).json({ error: 'not found' })
  if ('content' in req.body) notes[i].content = req.body.content
  if ('chatIds' in req.body) notes[i].chatIds = req.body.chatIds
  else if ('chatId' in req.body) notes[i].chatIds = req.body.chatId ? [req.body.chatId] : []
  notes[i].updatedAt = new Date().toISOString()
  saveNotes(notes)
  res.json(notes[i])
})
app.delete('/api/notes/:id', (req, res) => {
  const notes = loadNotes()
  const i = notes.findIndex(n => n.id === req.params.id)
  if (i === -1) return res.status(404).json({ error: 'not found' })
  const removed = notes.splice(i, 1)[0]
  saveNotes(notes)
  res.json(removed)
})

// --- STICKER ---
app.post('/api/sticker/preview', async (req, res) => {
  const { text } = req.body || {}
  if (!text) return res.status(400).json({ error: 'text required' })
  try {
    const buf = await renderStickerPNG(text)
    res.json({ dataUrl: 'data:image/png;base64,' + buf.toString('base64') })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/api/sticker/send', async (req, res) => {
  const { text, chatId } = req.body || {}
  if (!text || !chatId) return res.status(400).json({ error: 'text and chatId required' })
  if (!botStatus.online) return res.status(503).json({ error: 'bot offline' })
  try {
    const buf = await renderStickerPNG(text)
    const media = new MessageMedia('image/png', buf.toString('base64'))
    await client.sendMessage(chatId, media, { sendMediaAsSticker: true })
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// --- WEATHER ---
app.get('/api/weather', async (req, res) => {
  try {
    const { city, day = 'today' } = req.query
    if (!city) return res.status(400).json({ error: 'city required' })
    const data = await fetchWeather(city, day)
    res.json({ ...data, message: formatWeatherMsg(data) })
  } catch (e) { res.status(400).json({ error: e.message }) }
})
app.post('/api/weather/send', async (req, res) => {
  try {
    const { city, day = 'today', chatId } = req.body || {}
    if (!city || !chatId) return res.status(400).json({ error: 'city and chatId required' })
    if (!botStatus.online) return res.status(503).json({ error: 'bot offline' })
    const data = await fetchWeather(city, day)
    await client.sendMessage(chatId, formatWeatherMsg(data))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// --- BERITA ---
app.get('/api/news/preview', async (req, res) => {
  try {
    const items = await fetchNews(req.query.category || 'umum')
    res.json({
      items,
      formatted: formatNewsMsg(items, req.query.category || 'umum')
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/news/send', async (req, res) => {
  try {
    const { category = 'umum', chatIds } = req.body || {}
    if (!Array.isArray(chatIds) || !chatIds.length) return res.status(400).json({ error: 'chatIds required' })
    if (!botStatus.online) return res.status(503).json({ error: 'bot offline' })
    const items = await fetchNews(category)
    const shortItems = await withShortLinks(items)
    const body = formatNewsMsg(shortItems, category)
    for (const cid of chatIds) {
      await client.sendMessage(cid, body).catch(() => {})
    }
    res.json({ ok: true, count: chatIds.length })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/api/news/schedules', (req, res) => res.json(loadSchedules()))

app.post('/api/news/schedules', (req, res) => {
  const b = req.body || {}
  if (!b.time || !/^\d{1,2}:\d{2}$/.test(b.time)) return res.status(400).json({ error: 'time required HH:mm' })
  if (!Array.isArray(b.chatIds) || !b.chatIds.length) return res.status(400).json({ error: 'chatIds required' })
  const [hh, mm] = b.time.split(':')
  if (parseInt(hh) > 23 || parseInt(mm) > 59) return res.status(400).json({ error: 'invalid time' })
  const all = loadSchedules()
  all.push({
    id: genId(),
    time: hh.padStart(2,'0') + ':' + mm,
    category: (b.category || 'umum').toLowerCase().trim(),
    chatIds: b.chatIds,
    createdBy: 'dashboard',
    createdAt: new Date().toISOString()
  })
  saveSchedules(all)
  res.json({ ok: true })
})

app.delete('/api/news/schedules/:id', (req, res) => {
  const before = loadSchedules()
  const after = before.filter(s => s.id !== req.params.id)
  if (after.length === before.length) return res.status(404).json({ error: 'not found' })
  saveSchedules(after)
  res.json({ ok: true })
})

// --- MESSAGE (kirim teks generic ke chat) ---
app.post('/api/message/send', async (req, res) => {
  const { chatId, text } = req.body || {}
  if (!chatId || !text) return res.status(400).json({ error: 'chatId and text required' })
  if (!botStatus.online) return res.status(503).json({ error: 'bot offline' })
  try {
    await client.sendMessage(chatId, text)
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// --- CHATS ---
app.get('/api/chats', (req, res) => res.json(loadChats()))
app.delete('/api/chats', (req, res) => {
  saveChats([])
  res.json({ ok: true })
})
app.post('/api/chats/scan', async (req, res) => {
  if (!botStatus.online) return res.status(503).json({ error: 'bot offline' })
  try {
    const chats = await client.getChats()
    const list = chats.map(c => ({
      id: c.id._serialized,
      name: c.name || c.id.user || c.id._serialized,
      isGroup: !!c.isGroup
    }))
    saveChats(list)
    res.json({ count: list.length, chats: list })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// --- UPLOAD (share screenshot ke Claude) ---
app.post('/api/upload', (req, res) => {
  const { filename, dataUrl } = req.body || {}
  if (!dataUrl) return res.status(400).json({ error: 'dataUrl required' })
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (!m) return res.status(400).json({ error: 'invalid dataUrl' })
  const ext = (m[1].split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '')
  const buf = Buffer.from(m[2], 'base64')
  const safe = (filename || 'ss').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40)
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const name = `${ts}_${safe}.${ext}`
  const fullPath = path.join(__dirname, UPLOAD_DIR, name)
  fs.writeFileSync(fullPath, buf)
  res.json({ name, path: fullPath, size: buf.length })
})

// --- AI ---
app.post('/api/ai/ask', async (req, res) => {
  const { prompt, sessionId = 'dashboard' } = req.body || {}
  if (!prompt) return res.status(400).json({ error: 'prompt required' })
  try {
    const answer = await askGemini('dashboard:' + sessionId, prompt)
    res.json({ answer })
  } catch (e) { res.status(500).json({ error: formatAiError(e) }) }
})
app.post('/api/ai/reset', (req, res) => {
  const { sessionId = 'dashboard' } = req.body || {}
  aiMemory.delete('dashboard:' + sessionId)
  res.json({ ok: true })
})

// --- STORAGE (raw data viewer & backup) ---
app.get('/api/storage/info', (req, res) => {
  const files = [
    { key: 'tasks', file: TASK_FILE, label: 'Tugas' },
    { key: 'notes', file: NOTE_FILE, label: 'Catatan' },
    { key: 'chats', file: CHAT_FILE, label: 'Daftar chat' }
  ]
  const info = {}
  for (const f of files) {
    try {
      const full = path.join(__dirname, f.file)
      const st = fs.statSync(full)
      const data = JSON.parse(fs.readFileSync(full))
      info[f.key] = {
        label: f.label,
        path: full,
        size: st.size,
        mtime: st.mtime,
        count: Array.isArray(data) ? data.length : Object.keys(data).length
      }
    } catch (e) { info[f.key] = { error: e.message } }
  }
  // uploads dir summary
  try {
    const uploadDir = path.join(__dirname, UPLOAD_DIR)
    const list = fs.readdirSync(uploadDir)
    let total = 0
    for (const f of list) total += fs.statSync(path.join(uploadDir, f)).size
    info.uploads = { label: 'Upload', path: uploadDir, count: list.length, size: total }
  } catch (e) { info.uploads = { error: e.message } }
  res.json(info)
})

app.get('/api/storage/raw/:type', (req, res) => {
  const allowed = { tasks: TASK_FILE, notes: NOTE_FILE, chats: CHAT_FILE }
  const file = allowed[req.params.type]
  if (!file) return res.status(404).json({ error: 'unknown type' })
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, file)))
    res.json(data)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/api/storage/download/:type', (req, res) => {
  const allowed = { tasks: TASK_FILE, notes: NOTE_FILE, chats: CHAT_FILE }
  const file = allowed[req.params.type]
  if (!file) return res.status(404).json({ error: 'unknown type' })
  res.download(path.join(__dirname, file))
})

app.get('/api/storage/backup-all', (req, res) => {
  const all = {
    exportedAt: new Date().toISOString(),
    tasks: loadTasks(),
    notes: loadNotes(),
    chats: loadChats()
  }
  res.set('Content-Disposition', `attachment; filename="wa-bot-backup-${new Date().toISOString().slice(0,10)}.json"`)
  res.set('Content-Type', 'application/json')
  res.send(JSON.stringify(all, null, 2))
})

// --- STATUS ---
app.get('/api/status', (req, res) => {
  res.json({
    online: botStatus.online,
    qr: botStatus.qr,
    lastReady: botStatus.lastReady
  })
})

// --- QR IMAGE (live, always fresh) ---
app.get('/qr.png', async (req, res) => {
  if (!botStatus.qr) return res.status(404).send('QR not ready')
  try {
    const png = await QRCode.toBuffer(botStatus.qr, {
      width: 512,
      margin: 4,
      errorCorrectionLevel: 'M',
      color: { dark: '#000', light: '#fff' }
    })
    res.set('Content-Type', 'image/png')
    res.send(png)
  } catch (e) {
    res.status(500).send('Failed to generate QR')
  }
})

const PORT = process.env.PORT || 3000
app.listen(PORT, '127.0.0.1', () => console.log(`📊 Dashboard: http://127.0.0.1:${PORT}`))

client.initialize()
