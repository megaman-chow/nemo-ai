// nemo-bot.js
require('dotenv').config();

const TelegramBot = require('node-telegram-bot-api');
const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
const sharp = require('sharp');
const { createWorker } = require('tesseract.js');
const Bottleneck = require('bottleneck');

// ---- Config ----
const TOKEN = process.env.NEMO_TOKEN;
if (!TOKEN) {
  console.error('Missing NEMO_TOKEN in .env');
  process.exit(1);
}
const MAX_FILE_BYTES = 18 * 1024 * 1024; // keep under Telegram getFile practical limits
const DEFAULT_LANG = 'eng';               // e.g. 'eng', 'eng+de', 'eng+ita'
const CONCURRENCY = 1;                    // one OCR at a time per process
const RATE_PER_MINUTE = 30;               // basic flood protection

// ---- Bot & OCR worker ----
const bot = new TelegramBot(TOKEN, { polling: true });
const userLang = new Map(); // chatId -> "eng" or "eng+de" etc.

const limiter = new Bottleneck({
  maxConcurrent: CONCURRENCY,
  reservoir: RATE_PER_MINUTE,            // initial tokens
  reservoirRefreshAmount: RATE_PER_MINUTE,
  reservoirRefreshInterval: 60_000,      // every minute
});

const worker = createWorker({
  logger: () => {}, // set to console.log for debugging OCR
});

// Load base worker once
(async () => {
  await worker.load();
  // We initialize on-demand per language inside ocr() to support multiple langs.
  console.log('Tesseract worker loaded.');
})().catch(err => {
  console.error('Failed to load Tesseract worker:', err);
  process.exit(1);
});

// ---- Helpers ----
function isPrivate(msg) {
  return msg.chat && msg.chat.type === 'private';
}

function getUsername(msg) {
  return msg.from?.username || msg.from?.first_name || 'there';
}

// Build downloadable URL from file_id
async function getFileUrl(fileId) {
  // node-telegram-bot-api has getFileLink; fall back to getFile if needed.
  if (typeof bot.getFileLink === 'function') {
    return bot.getFileLink(fileId);
  }
  const file = await bot.getFile(fileId);
  return `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`;
}

function isImageDocument(doc) {
  const ok = ['image/jpeg', 'image/png', 'image/webp'];
  return ok.includes(doc?.mime_type || '');
}

async function fetchAsBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching file`);
  const size = Number(res.headers.get('content-length') || '0');
  if (size && size > MAX_FILE_BYTES) {
    throw new Error(`File too large: ${size} bytes`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function preprocess(buf) {
  // Improve OCR: grayscale, normalize, upscale small images
  const img = sharp(buf).grayscale().normalise();
  const meta = await img.metadata();
  const targetWidth = meta.width && meta.width < 1200 ? 1200 : meta.width;
  const pipeline = targetWidth ? img.resize({ width: targetWidth }) : img;
  return pipeline.png().toBuffer();
}

async function ocr(imageBuffer, lang) {
  // Initialize per-language (cached internally by tesseract worker).
  await worker.loadLanguage(lang);
  await worker.initialize(lang);
  await worker.setParameters({
    tessedit_pageseg_mode: '3', // Auto
    preserve_interword_spaces: '1',
  });

  const { data: { text } } = await worker.recognize(imageBuffer);
  return text;
}

// ---- Commands ----
bot.onText(/^\/start$/, async (msg) => {
  if (!isPrivate(msg)) return;
  const chatId = msg.chat.id;
  const name = getUsername(msg);
  await bot.sendMessage(
    chatId,
    `Welcome ${name}! 👋\nSend me an image and I’ll extract the text.\n\nCommands:\n/lang <code> — set OCR language (e.g. /lang eng, /lang eng+de)\n/help — usage tips`
  );
});

bot.onText(/^\/help$/, async (msg) => {
  if (!isPrivate(msg)) return;
  const chatId = msg.chat.id;
  await bot.sendMessage(
    chatId,
    `Help 📚\n• Just send a photo or an image document (PNG/JPG/WEBP).\n• Set language with /lang <code> (default: eng). Examples: "eng", "eng+de", "eng+ita".\n• PDFs are not supported in this bot.\n\nTip: well-lit, high-contrast images work best.`
  );
});

bot.onText(/^\/lang\s+(.+)$/i, async (msg, match) => {
  if (!isPrivate(msg)) return;
  const chatId = msg.chat.id;
  const lang = match[1].trim();
  if (!/^[a-z+]+$/i.test(lang)) {
    return bot.sendMessage(chatId, 'Invalid language code. Example: /lang eng or /lang eng+de');
  }
  userLang.set(chatId, lang);
  await bot.sendMessage(chatId, `Language set to \`${lang}\` ✅`, { parse_mode: 'Markdown' });
});

// ---- Main message handler ----
bot.on('message', async (msg) => {
  try {
    if (!isPrivate(msg)) return; // ignore groups
    const chatId = msg.chat.id;

    if (msg.photo) {
      // Highest-resolution photo is last
      const sizes = msg.photo;
      const fileId = sizes[sizes.length - 1].file_id;
      await handleFile(chatId, fileId);
    } else if (msg.document) {
      if (!isImageDocument(msg.document)) {
        return bot.sendMessage(chatId, '❌ Unsupported document type. Please send PNG/JPG/WEBP (no PDFs).');
      }
      await handleFile(chatId, msg.document.file_id);
    }
  } catch (err) {
    console.error('Handler error:', err);
  }
});

async function handleFile(chatId, fileId) {
  const lang = userLang.get(chatId) || DEFAULT_LANG;
  const notice = await bot.sendMessage(chatId, `🔄 Processing your image with \`${lang}\`…`, { parse_mode: 'Markdown' });
  const { message_id } = notice;

  try {
    await bot.sendChatAction(chatId, 'typing');
    const url = await getFileUrl(fileId);

    const buf = await fetchAsBuffer(url);
    const prepped = await preprocess(buf);

    const resultText = await limiter.schedule(() => ocr(prepped, lang));
    const clean = (resultText || '').trim();

    if (clean.length === 0) {
      await bot.editMessageText('⚠️ No text could be extracted from this image.', {
        chat_id: chatId,
        message_id,
      });
    } else {
      // Edit the original “processing…” message to keep the chat tidy
      const preview = clean.length > 4000 ? clean.slice(0, 3990) + '…' : clean;
      await bot.editMessageText(`📝 Extracted text:\n\n${preview}`, {
        chat_id: chatId,
        message_id,
      });
    }
  } catch (err) {
    console.error('Error processing image:', err);
    await bot.editMessageText('❌ An error occurred while processing the image. Please try again.', {
      chat_id: chatId,
      message_id,
    });
  }
}

// ---- Shutdown & error handling ----
async function gracefulShutdown() {
  try {
    console.log('Shutting down gracefully…');
    await bot.stopPolling();
    await worker.terminate();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  gracefulShutdown();
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
  gracefulShutdown();
});

console.log('Nemo bot is running...');
