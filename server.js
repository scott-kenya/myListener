import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import { usePostgresAuthState, acquirePostgresWhatsAppSessionLock } from './src/utils/postgresAuthState.js';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { checkMessageForKeywords } from './src/utils/inquiryClassifier.js';

const app = express();
app.use(cors());
app.use(express.json());

// Serve static frontend files from 'dist' if present
const distPath = path.join(process.cwd(), 'dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
}

const PORT = process.env.PORT || 3001;

// WhatsApp credentials must live on Render's persistent disk, not the deploy's
// temporary filesystem. Set RENDER_DISK_PATH=/var/data in Render, or provide
// BAILEYS_AUTH_DIR as the full directory path.
const AUTH_FOLDER = process.env.BAILEYS_AUTH_DIR
  ? path.resolve(process.env.BAILEYS_AUTH_DIR)
  : path.join(process.env.RENDER_DISK_PATH || process.cwd(), 'baileys_auth');

if (!process.env.BAILEYS_AUTH_DIR && !process.env.RENDER_DISK_PATH) {
  console.warn('[WhatsApp auth] No persistent-disk path configured. On Render, set RENDER_DISK_PATH=/var/data and attach a disk mounted at /var/data to keep the WhatsApp session across restarts.');
} else {
  console.log(`[WhatsApp auth] Persistent session directory: ${AUTH_FOLDER}`);
}

const server = http.createServer(app);

// Attach WebSocket server directly to the same HTTP server
const wss = new WebSocketServer({ server });

// Area patterns covering Nyali, Westlands, Kileleshwa, their estates, beaches, landmarks, and roads
const AREA_PATTERNS = [
  {
    name: 'Nyali',
    // Matches nyali, old nyali, new nyali, links road, greenwood, nyali cinemax, cinemax, city mall, beach road, premier hospital, mkomani, etc.
    pattern: /\b(?:nyali|nyalli|nyli|old[\s_-]?nyali|new[\s_-]?nyali|links[\s_-]?(?:r(?:oa)?d)?|greenwood|nyali[\s_-]?cinemax|cinemax|city[\s_-]?mall|nyali[\s_-]?cent(?:re|er)|beach[\s_-]?(?:r(?:oa)?d)?|premier[\s_-]?hospital|mkomani)\b/i
  },
  {
    name: 'Westlands',
    // Matches westlands, west land, westlands road, etc.
    pattern: /\b(?:westlands?|west[\s_-]?lands?|west[\s_-]?land)\b/i
  },
  {
    name: 'Kileleshwa',
    // Matches kileleshwa, kilelesh, etc.
    pattern: /\b(?:kileleshwa|kilelesh|kileles?h?wa)\b/i
  }
];

// Accommodation & Property types (short-stay, holiday, Airbnb, BnB, furnished, sizes, rooms, houses, apartments)
const ACCOMMODATION_PATTERNS = [
  // Airbnb / BnB variations
  /\b(?:air[\s-]?bnb|a\s?b\s?b|bnb|b&b|b\s?n\s?b)\b/i,
  // Short stay / holiday / vacation
  /\b(?:short[\s-]?stay|holiday (?:home|rental|apartment|stay)|vacation (?:rental|home|stay)|staycation|getaway)\b/i,
  // Furnished & serviced units
  /\b(?:(?:fully[\s-]?)?furnished (?:apartment|house|unit|studio|home|flat|place)?|serviced (?:apartment|unit))\b/i,
  // Units / sizes / bedrooms
  /\b(?:studio(?: apartment)?|bed[\s-]?sitter|single room|chumba)\b/i,
  /\b(?:\d+|one|two|three|four)[\s-]*(?:bed(?:room)?s?|bdrms?|bdrs?|brs?|bhk)\b/i,
  // General houses / apartments / places
  /\b(?:apartments?|apts?|flats?|units?|houses?|villas?|cottages?|homes?|residences?|nyumba)\b/i,
  // Places to stay / lodging
  /\b(?:place to stay|somewhere to stay|a place|accommodation|accomodation|guest[\s-]?house|guest[\s-]?wing|hotel(?: room)?|lodging)\b/i
];

// Inquiry intent patterns in English and Swahili/Sheng (covering all natural phrasing humans use)
const INQUIRY_INTENT_PATTERNS = [
  // English search/need/want/booking
  /\b(?:(?:i(?:'m| am)?\s+)?(?:looking for|searching for|in search of|seeking|trying to find|in need of))\b/i,
  /\b(?:(?:i\s+)?(?:need|needs|want|wants|require|requires))\b/i,
  /\b(?:urgently (?:looking for|searching for|need|in need of|seeking)|urgent (?:need|request|search))\b/i,
  /\b(?:(?:looking|planning|want|wanting)\s+to\s+(?:book|rent|stay|get|find|lease))\b/i,
  /\b(?:anyone (?:with|has|knows|can recommend|hosting)|who (?:has|is hosting|can host|knows)|does anyone have)\b/i,
  /\b(?:is there (?:an?|any)|are there (?:any)?|any available)\b/i,
  /\b(?:can (?:anyone|someone|you) recommend|please recommend|kindly recommend|recommend (?:an? |a )?)\b/i,
  /\b(?:any leads?|any link|any recommendations?|any suggestions?)\b/i,
  /\b(?:(?:hosts?|owner)\s+(?:in|for|around)\s+(?:nyali|westlands?|kileleshwa))\b/i,
  /\b(?:(?:inbox|dm|text|reach out to)\s+me\s+(?:if you have|with details|with options|with availability))\b/i,
  /\b(?:check(?:ing)?[\s-]?in\s+(?:today|tonight|tomorrow|now|\d+[\w\s]+))\b/i,
  /\b(?:for\s+\d+\s*(?:nights?|days?)|per night|nightly|weekend stay)\b/i,
  /\b(?:budget(?:\s*is)?\s*(?:around|of|is)?\s*(?:ksh|kes)?\s*\d+k?)\b/i,
  /\b(?:wanted\s*[:\s]|needed\s*[:\s]|urgently wanted)\b/i,

  // Swahili & Sheng cues (essential for natural Kenyan WhatsApp communications)
  /\b(?:(?:ni|tu)?natafuta|tafuta)\b/i,                                  // looking for
  /\b(?:(?:ni|tu)?nahitaji|hitaji)\b/i,                                   // need
  /\b(?:kuna (?:yeyote|mwenye|mtu|yule)|kuna)\b/i,                       // is there / is there anyone
  /\b(?:nani (?:ako na|ana|anayejua)|mwenye (?:ako na|ana))\b/i,          // who has / who knows
  /\b(?:yeyote (?:ako na|mwenye)|mko na|uko na)\b/i,                     // anyone with / do you have
  /\b(?:kama (?:kuna|uko na)|iko available|iko wazi)\b/i,                // if there is / is it available
  /\b(?:naomba (?:kupata|msaada)|nisaidie (?:kupata|kutafuta))\b/i,       // requesting / help me find
  /\b(?:nicheki|nitext|nidm|nipigie)\b/i,                                // reach out to me / check me
  /\b(?:kulala|kupanga|kushinda|kukaa)\b/i                               // sleep / rent / stay
];

// Seller advertisement markers to avoid alerting on host promotions or agent adverts
const SELLER_ADVERT_PATTERNS = [
  /\b(?:we (?:offer|have (?:available|units?|apartments?|vacant)|manage))\b/i,
  /\b(?:our (?:apartments?|units?|rates?|prices?|properties|villas?))\b/i,
  /\b(?:welcome to (?:our|the)?\s*[\w\s]+(?:apartments?|residence|court|suites?|villas?))\b/i,
  /\b(?:book your stay with us|enjoy your stay with us|experience luxury at)\b/i,
  /\b(?:daily rate\s*[:=-]|rates?\s*[:=-]\s*(?:ksh|kes)?\s*\d+|price\s*[:=-]\s*(?:ksh|kes)?\s*\d+|rent\s*[:=-]\s*(?:ksh|kes)?\s*\d+)/i,
  /\b(?:paybill|till\s*(?:no|number)?|lipa na mpesa)\b/i,
  /\b(?:now (?:letting|renting|selling)|ready for occupation|units? ready|vacant units?)\b/i,
  /\b(?:plot[s]? for sale|land for sale|house[s]? for sale|property for sale|title deed ready)\b/i,
  /\b(?:amenities\s*[:=-]|features\s*[:=-]|features include\s*[:=-]|free high[\s-]speed wi[\s-]?fi|swimming pool[\s,]+free wifi)/i
];

// Cross-Group Lead Deduplicator: guarantees ONLY ONE PROMPT is delivered per unique inquiry,
// regardless of how many groups the message is posted to.
class LeadDeduplicator {
  constructor(ttlMs = 6 * 60 * 60 * 1000) { // 6 hours deduplication window
    this.ttlMs = ttlMs;
    this.recentLeads = new Map();
    this.maxEntries = 10000;
  }

  cleanup() {
    const now = Date.now();
    for (const [key, entry] of this.recentLeads.entries()) {
      if (now - entry.timestamp > this.ttlMs) {
        this.recentLeads.delete(key);
      }
    }
    if (this.recentLeads.size > this.maxEntries) {
      const excess = this.recentLeads.size - this.maxEntries;
      const keys = Array.from(this.recentLeads.keys()).slice(0, excess);
      for (const k of keys) this.recentLeads.delete(k);
    }
  }

  normalizeForDedupe(text) {
    return (text || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[’‘`´"']/g, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  forget(senderPhone, rawText) {
    const normalized = this.normalizeForDedupe(rawText);
    const hasValidPhone = senderPhone && senderPhone !== 'Unknown' && senderPhone.length >= 7;
    const senderKey = hasValidPhone ? `sender:${senderPhone}:${normalized.slice(0, 80)}` : null;
    const contentKey = normalized.length >= 15 ? `content:${normalized.slice(0, 100)}` : null;
    if (senderKey) this.recentLeads.delete(senderKey);
    if (contentKey) this.recentLeads.delete(contentKey);
  }

  checkAndRecord(senderPhone, rawText, groupName) {
    this.cleanup();
    const now = Date.now();
    const normalized = this.normalizeForDedupe(rawText);

    // Vector 1: Same sender phone + normalized message snippet (catches same person posting in 5-20 groups)
    const hasValidPhone = senderPhone && senderPhone !== 'Unknown' && senderPhone.length >= 7;
    const senderKey = hasValidPhone ? `sender:${senderPhone}:${normalized.slice(0, 80)}` : null;

    // Vector 2: Exact/near-exact inquiry content across groups (catches forwarded broadcasts)
    const contentKey = normalized.length >= 15 ? `content:${normalized.slice(0, 100)}` : null;

    let existing = null;
    let matchType = null;

    if (senderKey && this.recentLeads.has(senderKey)) {
      existing = this.recentLeads.get(senderKey);
      matchType = 'sender_cross_post';
    } else if (contentKey && this.recentLeads.has(contentKey)) {
      existing = this.recentLeads.get(contentKey);
      matchType = 'broadcast_cross_post';
    }

    if (existing) {
      existing.groups.add(groupName);
      existing.duplicateCount = (existing.duplicateCount || 1) + 1;
      return {
        isDuplicate: true,
        firstGroupName: existing.firstGroupName,
        firstSeenAt: existing.timestamp,
        duplicateCount: existing.duplicateCount,
        allGroups: Array.from(existing.groups),
        matchType
      };
    }

    // New unique inquiry
    const entry = {
      timestamp: now,
      firstGroupName: groupName,
      groups: new Set([groupName]),
      senderPhone,
      duplicateCount: 1
    };

    if (senderKey) this.recentLeads.set(senderKey, entry);
    if (contentKey) this.recentLeads.set(contentKey, entry);

    return {
      isDuplicate: false,
      firstGroupName: groupName,
      allGroups: [groupName],
      duplicateCount: 1
    };
  }
}

const leadDeduplicator = new LeadDeduplicator();

// WhatsApp destination for property-lead notifications.
// Kenya local format 0112415949 is normalized to 254112415949@s.whatsapp.net.
const LEADS_WHATSAPP_NUMBER = process.env.LEADS_WHATSAPP_NUMBER || '0112415949';

function getLeadsWhatsAppJid() {
  let digits = String(LEADS_WHATSAPP_NUMBER).replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `254${digits.slice(1)}`;
  return `${digits}@s.whatsapp.net`;
}

// State
let status = 'INITIALIZING'; // INITIALIZING, QR_READY, CONNECTED, DISCONNECTED
let qrDataUrl = null;
let rawQrString = null;
let connectedUser = null;
let groupsList = [];
let sock = null;
let sessionInitInProgress = false;
let postgresWhatsAppSessionLock = null;

// WhatsApp connection and message-event diagnostics. These are process-local
// counters; they never contain message bodies, QR codes, or authentication data.
let lastConnectionUpdateAt = null;
let lastConnectedAt = null;
let lastDisconnectedAt = null;
let lastDisconnectReason = null;
let lastDisconnectStatusCode = null;
let lastDisconnectErrorName = null;
let lastDisconnectErrorMessage = null;
let lastDisconnectCategory = null;
let lastMessageUpsertAt = null;
let lastMessageUpsertType = null;
let messageUpsertTotal = 0;
const messageUpsertCounts = { notify: 0, append: 0, other: 0 };
// Metadata-only counters for adjacent Baileys events. No message text or identifiers are stored.
const baileysEventCounts = {
  'chats.upsert': 0,
  'chats.update': 0,
  'messages.update': 0,
  'messaging-history.set': 0,
  'presence.update': 0
};
let lastBaileysEventAt = null;
let lastBaileysEventName = null;
let heartbeatTimer = null;
let groupRefreshTimer = null;
let groupRefreshInProgress = false;
const processedMessageIds = new Set();
const MAX_PROCESSED_MESSAGE_IDS = 10000;

// Extract only safe, useful disconnect metadata. Do not serialize the full error,
// which may contain protocol payloads or other sensitive connection details.
function getDisconnectDiagnostics(lastDisconnect) {
  const error = lastDisconnect?.error;
  const errorMessage = typeof error?.message === 'string' ? error.message : '';
  const errorName = typeof error?.name === 'string' ? error.name : '';
  const statusCode = error?.output?.statusCode ?? error?.statusCode ?? null;
  const combined = `${errorName} ${errorMessage}`.toLowerCase();

  let category = 'unknown';
  if (/ack|acknowledg/.test(combined)) category = 'ack';
  else if (/conflict|replaced/.test(combined)) category = 'conflict';
  else if (/timed? ?out|timeout/.test(combined)) category = 'timeout';
  else if (/logged.?out|401/.test(combined) || statusCode === DisconnectReason.loggedOut) category = 'logged_out';
  else if (/stream errored|connection closed|socket|websocket|network|econn|reset/.test(combined)) category = 'network_or_stream';

  return {
    statusCode: Number.isFinite(statusCode) ? statusCode : null,
    errorName: errorName || null,
    errorMessage: errorMessage.slice(0, 300) || null,
    category,
    reason: errorMessage || (statusCode ? `statusCode=${statusCode}` : 'disconnect_details_unavailable')
  };
}

// Refresh the participating-group cache without touching the WhatsApp session.
// A failed refresh leaves the last known-good list intact.
async function refreshParticipatingGroups(trigger = 'scheduled') {
  if (status !== 'CONNECTED' || !sock || typeof sock.groupFetchAllParticipating !== 'function') {
    return { refreshed: false, reason: 'not_connected', count: groupsList.length };
  }
  if (groupRefreshInProgress) {
    return { refreshed: false, reason: 'already_running', count: groupsList.length };
  }
  groupRefreshInProgress = true;
  try {
    const fetchedGroups = await sock.groupFetchAllParticipating();
    const refreshedGroups = Object.values(fetchedGroups).map(g => ({
      id: g.id,
      name: g.subject || 'Unnamed Group',
      membersCount: g.participants ? g.participants.length : 0,
      platform: 'WhatsApp (Real)'
    }));
    const previousCount = groupsList.length;
    groupsList = refreshedGroups;
    console.log('[WhatsApp groups] Refreshed via ' + trigger + '; groups=' + groupsList.length +
      '; previous=' + previousCount + '; added=' + Math.max(0, groupsList.length - previousCount));
    broadcast({ type: 'STATUS', status, qrDataUrl: null, connectedUser, groups: groupsList });
    return { refreshed: true, count: groupsList.length, previousCount };
  } catch (err) {
    console.error('[WhatsApp groups] Refresh failed via ' + trigger + '; keeping ' + groupsList.length +
      ' cached groups: ' + err.message);
    return { refreshed: false, reason: 'refresh_failed', count: groupsList.length };
  } finally {
    groupRefreshInProgress = false;
  }
}
const broadcast = (data) => {
  const payload = JSON.stringify(data);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
};

// Send a short-stay guest enquiry alert to the chosen WhatsApp number using the active Baileys session.
async function sendWhatsAppAlert(lead) {
  if (!sock || status !== 'CONNECTED') {
    console.warn('[WhatsApp alert] Cannot send: WhatsApp session is not connected.');
    return false;
  }

  const priorityLabel = '🏡 POTENTIAL ACCOMMODATION INQUIRY';

  const text = [
    priorityLabel,
    '',
    `📍 Area: ${(lead.matchedAreas || []).join(', ') || 'Nyali / Kileleshwa / Westlands / Kilimani / Lavington'}`,
    `👥 Group: ${lead.groupName || 'WhatsApp Group'}`,
    `👤 Sender: ${lead.author || 'Unknown'} (${lead.authorPhone || 'Unknown'})`,
    `🏷️ Category: ${lead.ruleName || 'Property inquiry'}`,
    `🎯 Matched signals: ${(lead.matchedKeywords || []).join(', ') || 'N/A'}`,
    '',
    '💬 Message:',
    lead.text || '',
    '',
    `⏰ Time: ${lead.timestamp || new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })}`
  ].join('\n');

  const recipient = getLeadsWhatsAppJid();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      if (!sock || status !== 'CONNECTED') {
        throw new Error('WhatsApp session disconnected before delivery');
      }
      await sock.sendMessage(recipient, { text });
      console.log(`[WhatsApp alert] Guest enquiry alert delivered to ${recipient}; attempt=${attempt}.`);
      return true;
    } catch (err) {
      console.error(`[WhatsApp alert] Delivery attempt ${attempt}/3 failed for ${recipient}: ${err.message}`);
      if (attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1500));
      }
    }
  }
  console.error(`[WhatsApp alert] DELIVERY FAILED after 3 attempts; recipient=${recipient}; leadId=${lead.id || 'unknown'}.`);
  return false;
}

// Initialize Baileys WhatsApp Connection
async function initWhatsAppSession() {
  if (sessionInitInProgress) {
    console.log('[WhatsApp] Session initialization already in progress; skipping duplicate start.');
    return;
  }
  sessionInitInProgress = true;
  try {
    // On Render, protect the primary Baileys credentials with a PostgreSQL
    // advisory lock. During a rolling deployment, a replacement process waits
    // until the old process exits and releases its database connection.
    if (process.env.DATABASE_URL && !postgresWhatsAppSessionLock) {
      postgresWhatsAppSessionLock = await acquirePostgresWhatsAppSessionLock(process.env.DATABASE_URL);
      if (!postgresWhatsAppSessionLock) {
        status = 'WAITING_FOR_SESSION_LOCK';
        sessionInitInProgress = false;
        console.warn('[WhatsApp session lock] Another process owns the session; waiting 10 seconds before retrying.');
        broadcast({ type: 'STATUS', status, qrDataUrl: null, connectedUser: null, groupsCount: groupsList.length });
        setTimeout(initWhatsAppSession, 10000);
        return;
      }
      console.log('[WhatsApp session lock] Acquired PostgreSQL single-session lock.');
    }

    console.log('🔄 Initializing WhatsApp connection...');
    status = 'CONNECTING';
    broadcast({ type: 'STATUS', status, qrDataUrl, connectedUser, groupsCount: groupsList.length });

    const authFolder = AUTH_FOLDER;
    if (!fs.existsSync(authFolder)) {
      fs.mkdirSync(authFolder, { recursive: true });
    }

    // Prefer PostgreSQL on Render Free so credentials AND Signal encryption keys
    // survive restarts. Keep the file-based adapter as a local-development fallback.
    const authState = process.env.DATABASE_URL
      ? await usePostgresAuthState(process.env.DATABASE_URL)
      : await useMultiFileAuthState(authFolder);
    if (process.env.DATABASE_URL) {
      console.log('[WhatsApp auth] Using PostgreSQL-backed credentials and Signal keys.');
    } else {
      console.warn('[WhatsApp auth] DATABASE_URL is missing; using local file storage, which is ephemeral on Render Free.');
    }
    const { state, saveCreds } = authState;

    // WhatsApp may reject Baileys' bundled client revision with HTTP 405.
    // Resolve the live revision from WhatsApp Web itself and fail closed if unavailable.
    const waVersionResult = await fetchLatestWaWebVersion();
    if (!waVersionResult?.isLatest) {
      const versionError = waVersionResult?.error?.message || 'Live WhatsApp Web version could not be verified';
      console.error(`[WhatsApp version] Live version lookup failed; refusing to connect with a potentially stale bundled version. ${versionError}`);
      throw new Error(versionError);
    }
    console.log(`[WhatsApp version] Using live WhatsApp Web version ${waVersionResult.version.join('.')}`);

    sock = makeWASocket({
      version: waVersionResult.version,
      auth: state,
      printQRInTerminal: false,
      browser: ['GroupPulse AI', 'Chrome', '1.0.0']
    });

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (error) {
        // A transient PostgreSQL outage must not become an unhandled rejection
        // from Baileys' EventEmitter callback. Later credential updates retry
        // persistence; the pool reconnects after a broken idle connection.
        console.error('[WhatsApp auth] Failed to persist updated credentials:', error?.message || error);
      }
    });

    // Observe adjacent Baileys activity without recording message bodies, phone
    // numbers, JIDs, or other personal content. These events help distinguish a
    // silent message stream from a completely idle socket.
    for (const eventName of Object.keys(baileysEventCounts)) {
      sock.ev.on(eventName, (payload) => {
        baileysEventCounts[eventName] += 1;
        lastBaileysEventAt = new Date().toISOString();
        lastBaileysEventName = eventName;

        let itemCount = 0;
        if (Array.isArray(payload)) itemCount = payload.length;
        else if (payload && typeof payload === 'object') {
          const candidate = payload.chats || payload.messages || payload.contacts || payload.presences;
          if (Array.isArray(candidate)) itemCount = candidate.length;
          else itemCount = 1;
        }

        console.log(
          `[WhatsApp event diagnostic] event=${eventName}; count=${itemCount}; ` +
          `total=${baileysEventCounts[eventName]}; at=${lastBaileysEventAt}`
        );
      });
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      lastConnectionUpdateAt = new Date().toISOString();

      if (connection) {
        console.log(`[WhatsApp connection] state=${connection}; status=${status}; updatedAt=${lastConnectionUpdateAt}`);
      }

      if (qr) {
        status = 'QR_READY';
        rawQrString = qr;
        qrDataUrl = await QRCode.toDataURL(qr);
        
        console.log('\n================================================================');
        console.log('📱 SCAN THIS WHATSAPP QR CODE WITH YOUR PHONE (Linked Devices):');
        console.log('================================================================\n');
        try {
          qrcodeTerminal.generate(qr, { small: true });
        } catch (e) {}
        console.log('\n👉 Or view the QR code in your browser at: http://localhost:' + PORT + '/qr\n');

        broadcast({ type: 'STATUS', status, qrDataUrl, connectedUser, groupsCount: groupsList.length });
      }

      if (connection === 'open') {
        lastConnectedAt = lastConnectionUpdateAt;
        if (!groupRefreshTimer) {
          groupRefreshTimer = setInterval(() => {
            refreshParticipatingGroups('five-minute interval');
          }, 5 * 60 * 1000);
          groupRefreshTimer.unref?.();
        }
        if (!heartbeatTimer) {
          heartbeatTimer = setInterval(() => {
            const now = Date.now();
            const lastUpsertAgeSeconds = lastMessageUpsertAt
              ? Math.max(0, Math.floor((now - Date.parse(lastMessageUpsertAt)) / 1000))
              : null;
            const lastEventAgeSeconds = lastBaileysEventAt
              ? Math.max(0, Math.floor((now - Date.parse(lastBaileysEventAt)) / 1000))
              : null;
            console.log(
              `[WhatsApp heartbeat] status=${status}; socketPresent=${Boolean(sock)}; ` +
              `uptimeSeconds=${Math.floor(process.uptime())}; groups=${groupsList.length}; ` +
              `upserts=${messageUpsertTotal}; notify=${messageUpsertCounts.notify}; ` +
              `append=${messageUpsertCounts.append}; lastUpsertAgeSeconds=${lastUpsertAgeSeconds}; ` +
              `lastOtherEvent=${lastBaileysEventName || 'none'}; lastOtherEventAgeSeconds=${lastEventAgeSeconds}`
            );
          }, 60000);
          heartbeatTimer.unref?.();
        }
        status = 'CONNECTED';
        qrDataUrl = null;
        rawQrString = null;
        connectedUser = sock.user ? { name: sock.user.name || 'WhatsApp User', id: sock.user.id.split(':')[0] } : null;

        console.log('\n================================================================');
        console.log('✅ WHATSAPP CONNECTED SUCCESSFULLY!');
        console.log(`📱 User Account: ${connectedUser ? connectedUser.id : 'Active'}`);
        console.log('👂 NOW ACTIVELY LISTENING TO ALL JOINED WHATSAPP GROUPS...');
        console.log('================================================================\n');

        await refreshParticipatingGroups('connection-open');

        broadcast({ 
          type: 'STATUS', 
          status, 
          qrDataUrl: null, 
          connectedUser, 
          groups: groupsList 
        });
      }

      if (connection === 'close') {
        lastDisconnectedAt = lastConnectionUpdateAt;
        const disconnectDetails = getDisconnectDiagnostics(lastDisconnect);
        lastDisconnectStatusCode = disconnectDetails.statusCode;
        lastDisconnectErrorName = disconnectDetails.errorName;
        lastDisconnectErrorMessage = disconnectDetails.errorMessage;
        lastDisconnectCategory = disconnectDetails.category;
        lastDisconnectReason = disconnectDetails.reason;
        const statusCode = disconnectDetails.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const shouldReconnect = !isLoggedOut;
        console.warn(
          `[WhatsApp disconnect diagnostic] category=${disconnectDetails.category}; ` +
          `statusCode=${statusCode ?? 'unavailable'}; errorName=${disconnectDetails.errorName || 'unavailable'}; ` +
          `reason=${disconnectDetails.errorMessage || 'details unavailable'}; ` +
          `lastDisconnectPresent=${Boolean(lastDisconnect)}; reconnect=${shouldReconnect}; at=${lastDisconnectedAt}`
        );
        
        status = 'DISCONNECTED';
        qrDataUrl = null;
        rawQrString = null;
        connectedUser = null;
        broadcast({ type: 'STATUS', status, qrDataUrl: null, connectedUser: null, groupsCount: 0 });

        if (isLoggedOut) {
          // Never erase Baileys credentials automatically. On Render Free the
          // auth directory is ephemeral, and clearing it removes the only
          // recoverable copy of the linked-device state.
          console.error(
            '[WhatsApp auth] WhatsApp reported loggedOut. Existing auth files were PRESERVED. ' +
            'Do not delete baileys_auth automatically; inspect/backup the session before manually relinking.'
          );
          status = 'REAUTH_REQUIRED';
          broadcast({ type: 'STATUS', status, qrDataUrl: null, connectedUser: null, groups: groupsList });
          // Stop retrying with a logged-out credential set. An operator can
          // explicitly clear/relink after confirming a backup.
        } else {
          setTimeout(initWhatsAppSession, 5000);
        }
      }
    });

    // Main Group Message Listener. Baileys emits this only after successful
    // decryption; encrypted group messages that fail sender-key decryption
    // will not reach this handler, so compare this counter with Baileys logs.
    let upsertEvents = 0;
    sock.ev.on('messages.upsert', async (m) => {
      upsertEvents += 1;
      lastMessageUpsertAt = new Date().toISOString();
      lastMessageUpsertType = typeof m.type === 'string' ? m.type : 'unknown';
      messageUpsertTotal += 1;
      if (lastMessageUpsertType === 'notify' || lastMessageUpsertType === 'append') {
        messageUpsertCounts[lastMessageUpsertType] += 1;
      } else {
        messageUpsertCounts.other += 1;
      }
      const eventMessages = Array.isArray(m.messages) ? m.messages : [];
      const diagnostics = eventMessages.reduce((summary, msg) => {
        const remoteJid = msg?.key?.remoteJid || '';
        const isGroup = remoteJid.endsWith('@g.us');
        const hasMessage = Boolean(msg?.message);
        summary.groups += Number(isGroup);
        summary.fromMe += Number(Boolean(msg?.key?.fromMe));
        summary.withMessage += Number(hasMessage);
        summary.withoutMessage += Number(!hasMessage);
        return summary;
      }, { groups: 0, fromMe: 0, withMessage: 0, withoutMessage: 0 });

      console.log(
        `[WhatsApp listener diagnostic] upsert #${upsertEvents}; type=${m.type}; count=${eventMessages.length}; ` +
        `groupMessages=${diagnostics.groups}; fromMe=${diagnostics.fromMe}; ` +
        `withMessage=${diagnostics.withMessage}; withoutMessage=${diagnostics.withoutMessage}`
      );

      // Log metadata only (never message text) so we can distinguish live events
      // from history sync and identify which filters would exclude each message.
      for (const msg of eventMessages) {
        const remoteJid = msg?.key?.remoteJid || '';
        if (!remoteJid.endsWith('@g.us')) continue;
        const group = groupsList.find(item => item.id === remoteJid);
        const participant = msg?.key?.participant || '';
        const senderDigits = participant.split('@')[0].replace(/\D/g, '');
        const maskedSender = senderDigits.length > 4
          ? `…${senderDigits.slice(-4)}`
          : (senderDigits || 'unknown');
        console.log(
          `[WhatsApp listener diagnostic] group="${group?.name || 'unlisted group'}"; ` +
          `fromMe=${Boolean(msg?.key?.fromMe)}; hasMessage=${Boolean(msg?.message)}; ` +
          `sender=${maskedSender}; eventType=${m.type}`
        );
      }

      // Process live notifications and only very recent append events. Baileys can
      // deliver newly received messages as append; older append batches are history
      // backfill and must never trigger a burst of stale lead alerts.
      if (m.type !== 'notify' && m.type !== 'append') return;
      if (eventMessages.length === 0) return;

      for (const msg of eventMessages) {
        try {
          if (!msg?.message || msg.key?.fromMe) continue;

          if (m.type === 'append') {
            const messageTimestamp = Number(msg.messageTimestamp);
            const messageAgeMs = Number.isFinite(messageTimestamp)
              ? Date.now() - (messageTimestamp * 1000)
              : Number.POSITIVE_INFINITY;
            // Append is also used for historical sync. Only consider messages
            // timestamped within the last 15 minutes (allow 60s clock skew).
            if (messageAgeMs > 15 * 60 * 1000 || messageAgeMs < -60 * 1000) {
              console.log('[WhatsApp listener] Skipped stale/undated append message; ageSeconds=' +
                (Number.isFinite(messageAgeMs) ? Math.round(messageAgeMs / 1000) : 'unknown'));
              continue;
            }
          }

          const remoteJid = msg.key?.remoteJid;
          const messageId = msg.key?.id;
          if (remoteJid && messageId) {
            const dedupeKey = `${remoteJid}:${messageId}`;
            if (processedMessageIds.has(dedupeKey)) continue;
            // Record after a lead matches, so non-lead messages don't fill the cache.
          }

          const isGroup = typeof remoteJid === 'string' && remoteJid.endsWith('@g.us');
          if (!isGroup) continue;

          // Ignore protocol-only events and extract common text/caption formats.
          const messageContent = msg.message;
          const text = messageContent.conversation
            || messageContent.extendedTextMessage?.text
            || messageContent.imageMessage?.caption
            || messageContent.videoMessage?.caption
            || messageContent.documentMessage?.caption
            || messageContent.buttonsResponseMessage?.selectedDisplayText
            || messageContent.listResponseMessage?.title
            || messageContent.templateButtonReplyMessage?.selectedDisplayText
            || '';

          if (typeof text !== 'string' || !text.trim()) continue;

          const senderPhone = msg.key?.participant
            ? msg.key.participant.split('@')[0]
            : 'Unknown';
          const senderName = msg.pushName || (senderPhone !== 'Unknown' ? `+${senderPhone}` : 'Unknown');

          const foundGroup = groupsList.find(group => group.id === remoteJid);
          const groupName = foundGroup?.name || remoteJid.replace('@g.us', '');

          console.log(`[Message in "${groupName}"] from ${senderName}: "${text.slice(0, 80)}"`);

          const match = checkMessageForKeywords(text);
          if (!match) continue;

          // Cross-group deduplication check:
          // If the same user or identical inquiry was already posted in another group recently,
          // suppress extra prompts so the user ONLY receives one prompt.
          const dedupeResult = leadDeduplicator.checkAndRecord(senderPhone, text, groupName);
          if (dedupeResult.isDuplicate) {
            console.log(`\n⏭️ [Deduplicator] Suppressed duplicate inquiry from ${senderName} (${senderPhone}) in group "${groupName}".`);
            console.log(`   (Original prompt was already sent from group "${dedupeResult.firstGroupName}" | duplicate #${dedupeResult.duplicateCount})\n`);
            continue; // SKIP extra prompt! Only ONE prompt is sent!
          }

          const messageDedupeKey = remoteJid && messageId ? `${remoteJid}:${messageId}` : null;
          if (messageDedupeKey && processedMessageIds.has(messageDedupeKey)) continue;

          console.log(`\n🏠 GUEST ENQUIRY MATCHED in [${groupName}]!`);
          console.log(`Category: ${match.ruleName}`);
          console.log(`Areas: ${match.matchedAreas.join(', ')}`);
          console.log(`Sender: ${senderName} (${senderPhone})`);
          console.log(`Text: "${text}"\n`);

          const leadAlert = {
            isQualifiedInquiry: true,
            id: `lead-${msg.key?.id || Date.now()}`,
            groupName,
            author: senderName,
            authorPhone: senderPhone === 'Unknown' ? 'Unknown' : `+${senderPhone}`,
            text,
            ruleName: match.ruleName,
            leadType: match.leadType,
            priority: match.priority,
            matchedKeywords: match.matchedKeywords,
            matchedAreas: match.matchedAreas,
            timestamp: new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' })
          };

          broadcast({ type: 'REAL_MESSAGE', message: leadAlert });
          const delivered = await sendWhatsAppAlert(leadAlert);
          if (delivered) {
            if (messageDedupeKey) {
              processedMessageIds.add(messageDedupeKey);
              if (processedMessageIds.size > MAX_PROCESSED_MESSAGE_IDS) {
                const oldestKey = processedMessageIds.values().next().value;
                processedMessageIds.delete(oldestKey);
              }
            }
          } else {
            // Do not let a failed send poison the six-hour dedupe window.
            // A later repost/re-delivery of this inquiry can be attempted again.
            leadDeduplicator.forget(senderPhone, text);
            if (messageDedupeKey) processedMessageIds.delete(messageDedupeKey);
            console.error(`[WhatsApp alert] Lead remains eligible for retry; group="${groupName}"; messageId=${messageId || 'unknown'}.`);
          }
        } catch (messageError) {
          console.error('[WhatsApp] Failed to process an incoming group message:', messageError.message);
        }
      }
    });

    sessionInitInProgress = false;
  } catch (err) {
    sessionInitInProgress = false;
    console.error('Failed to start WhatsApp session:', err);
    status = 'DISCONNECTED';
    broadcast({ type: 'STATUS', status, qrDataUrl: null, connectedUser: null });
    // Version lookup or socket setup failures do not emit a connection.close event.
    // Retry more slowly than the normal disconnect path to avoid a tight loop.
    setTimeout(initWhatsAppSession, 15000);
  }
}

// REST Endpoints
function getWhatsAppDiagnostics() {
  return {
    status,
    socketPresent: Boolean(sock),
    sessionInitInProgress,
    lastConnectionUpdateAt,
    lastConnectedAt,
    lastDisconnectedAt,
    lastDisconnectReason,
    lastDisconnectStatusCode,
    lastDisconnectErrorName,
    lastDisconnectErrorMessage,
    lastDisconnectCategory,
    lastMessageUpsertAt,
    lastMessageUpsertType,
    messageUpsertTotal,
    messageUpsertCounts: { ...messageUpsertCounts },
    baileysEventCounts: { ...baileysEventCounts },
    lastBaileysEventAt,
    lastBaileysEventName,
    processUptimeSeconds: Math.floor(process.uptime()),
    monitoredGroups: groupsList.length
  };
}

app.get('/api/status', (req, res) => {
  res.json({
    status,
    qrDataUrl,
    connectedUser,
    groups: groupsList,
    diagnostics: getWhatsAppDiagnostics()
  });
});

// Separate WhatsApp health endpoint: Render's /health only confirms that the
// HTTP process is alive. This endpoint reports whether Baileys is connected.
app.get('/health/whatsapp', (req, res) => {
  const diagnostics = getWhatsAppDiagnostics();
  const connected = status === 'CONNECTED' && Boolean(sock);
  res.status(connected ? 200 : 503).json({
    healthy: connected,
    ...diagnostics
  });
});

// Dedicated QR page for easy scanning on any device / phone
app.get('/qr', (req, res) => {
  if (status === 'CONNECTED') {
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>WhatsApp Connected - GroupPulse AI</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { font-family: sans-serif; background: #0b141a; color: #fff; text-align: center; padding: 40px; }
          .card { background: #111b21; border: 1px solid #00a884; border-radius: 16px; padding: 30px; display: inline-block; max-width: 400px; }
          h2 { color: #00a884; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>✅ WhatsApp is Connected!</h2>
          <p>Listening to groups in real time.</p>
          <p>Account: <strong>${connectedUser ? connectedUser.id : 'Active'}</strong></p>
          <p style="color: #8696a0; font-size: 13px;">Any matching Nyali / Kileleshwa / Westlands / Kilimani / Lavington property leads will be sent to the configured WhatsApp destination: ${LEADS_WHATSAPP_NUMBER}.</p>
        </div>
      </body>
      </html>
    `);
  }

  if (qrDataUrl) {
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Scan WhatsApp QR Code</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="refresh" content="20">
        <style>
          body { font-family: sans-serif; background: #0b141a; color: #fff; text-align: center; padding: 20px; }
          .card { background: #111b21; border: 1px solid #202c33; border-radius: 16px; padding: 24px; display: inline-block; max-width: 420px; }
          img { border: 6px solid #00a884; border-radius: 12px; margin: 15px 0; max-width: 280px; }
          ol { text-align: left; font-size: 14px; color: #8696a0; line-height: 1.6; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2 style="color: #00a884; margin-bottom: 5px;">Scan WhatsApp QR Code</h2>
          <p style="font-size: 13px; color: #8696a0;">Auto-refreshes every 20s</p>
          <img src="${qrDataUrl}" alt="WhatsApp QR Code" />
          <ol>
            <li>Open <strong>WhatsApp</strong> on your phone</li>
            <li>Tap <strong>Settings</strong> or <strong>Menu (⋮)</strong></li>
            <li>Select <strong>Linked Devices</strong> → <strong>Link a Device</strong></li>
            <li>Scan this QR code</li>
          </ol>
        </div>
      </body>
      </html>
    `);
  }

  res.send(`
    <!DOCTYPE html>
    <html>
    <head><title>Starting...</title><meta http-equiv="refresh" content="3"></head>
    <body style="background: #0b141a; color: #fff; text-align: center; padding: 40px; font-family: sans-serif;">
      <h2>Generating WhatsApp QR Code...</h2>
      <p style="color: #8696a0;">Page will refresh automatically in 3 seconds.</p>
    </body>
    </html>
  `);
});

app.post('/api/connect', (req, res) => {
  if (status !== 'CONNECTED' && status !== 'QR_READY') {
    initWhatsAppSession();
  }
  res.json({ status });
});

app.post('/api/disconnect', async (req, res) => {
  try {
    if (sock) {
      await sock.logout();
    }
    const authFolder = AUTH_FOLDER;
    if (fs.existsSync(authFolder)) {
      fs.rmSync(authFolder, { recursive: true, force: true });
    }
    status = 'DISCONNECTED';
    qrDataUrl = null;
    connectedUser = null;
    groupsList = [];
    broadcast({ type: 'STATUS', status, qrDataUrl: null, connectedUser: null, groups: [] });
    res.json({ message: 'Disconnected & cleared session.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health check endpoint for Render / cloud monitoring
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// Test WhatsApp lead notification route
app.post('/api/test-whatsapp', async (req, res) => {
  const success = await sendWhatsAppAlert({
    groupName: 'Nyali, Westlands & Kileleshwa Real Estate Deals',
    author: 'Test Client',
    authorPhone: '+254700000000',
    ruleName: 'Short-stay / Airbnb inquiry',
    leadType: 'Potential short-stay / Airbnb guest',
    priority: 'CRITICAL',
    matchedAreas: ['Nyali'],
    matchedKeywords: ['Nyali', 'Short-stay / Airbnb inquiry'],
    timestamp: new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' }),
    text: 'Hello, I am looking for an Airbnb in Nyali for 2 nights.'
  });
  res.status(success ? 200 : 503).json({
    success,
    message: success
      ? 'Test alert sent to the configured WhatsApp destination.'
      : 'Test alert could not be sent. Check that WhatsApp is connected and review the server logs.'
  });
});

// Catch-all for single-page app (Express 5 compatible)
app.use((req, res) => {
  if (fs.existsSync(path.join(distPath, 'index.html'))) {
    res.sendFile(path.join(distPath, 'index.html'));
  } else {
    res.redirect('/qr');
  }
});

// Process-level safety guards to prevent crash-loops
process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

// Self-ping keepalive for Render Free tier
if (process.env.RENDER_EXTERNAL_URL) {
  const url = process.env.RENDER_EXTERNAL_URL;
  console.log(`[KeepAlive] Configured self-ping for Render: ${url}/health`);
  setInterval(() => {
    fetch(`${url}/health`).catch(() => {});
  }, 10 * 60 * 1000);
}

// Start Server bound to 0.0.0.0 for Render / Docker compatibility
const HOST = '0.0.0.0';
server.listen(PORT, HOST, () => {
  console.log(`\n🚀 GroupPulse AI WhatsApp Listener Server running on http://${HOST}:${PORT}`);
  console.log(`📱 Scan QR Code in browser at: http://${HOST}:${PORT}/qr\n`);
  
  // Auto-start WhatsApp connection immediately
  initWhatsAppSession();
});
