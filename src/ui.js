// ============================================================
// UI HELPER — Baileys v7 Official (ESM)
// ============================================================
// Menyediakan format pesan modern WhatsApp di atas Baileys v7 resmi:
//   • Album Message (native v7: album + albumParentKey)
//   • Interactive Buttons & Dropdown (nativeFlowMessage + biz/bot nodes)
//   • AI Rich Response (Code Block + Tabel Responsif via AIRichResponseMessage)
//   • Welcome Card (externalAdReply thumbnail avatar)
//   • Parser respon tombol (extractInteractiveId)
//
// Semua fungsi memiliki fallback otomatis ke safeSend() biasa jika gagal
// atau dimatikan lewat CONFIG.UI_* di src/config.js.
//
// Catatan kredit:
//   - Pola wrapper biz/bot node interactiveMessage mengacu pada protokol
//     WhatsApp Web native_flow (seperti di baileys_helpers).
//   - Pola wrapper botForwardedMessage + unifiedResponse untuk AIRichResponseMessage
//     mengacu pada struktur protokol Meta AI WhatsApp (itsliaaa/baileys).
// ============================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRandomValues, randomBytes, randomUUID } from 'node:crypto';
import {
  generateWAMessageFromContent,
  generateMessageIDV2,
  normalizeMessageContent,
  getContentType,
  jidNormalizedUser,
  proto,
} from '@whiskeysockets/baileys';
import { CONFIG, log } from './config.js';
import { safeSend, rememberSentMessage } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_MODE_FILE = path.join(__dirname, '..', 'ui_mode.json');

// Mode UI: 'interactive' (tombol/dropdown + AI Rich) | 'rich' (AI Rich tanpa tombol) | 'text' (teks biasa)
let currentUiMode = 'interactive';
try {
  if (fs.existsSync(UI_MODE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(UI_MODE_FILE, 'utf8'));
    if (['interactive', 'rich', 'text'].includes(saved?.mode)) {
      currentUiMode = saved.mode;
    }
  }
} catch (_) {}

export function getUiMode() {
  return currentUiMode;
}

export function setUiMode(mode) {
  if (!['interactive', 'rich', 'text'].includes(mode)) {
    throw new Error('Mode UI harus: interactive, rich, atau text');
  }
  currentUiMode = mode;
  try {
    fs.writeFileSync(UI_MODE_FILE, JSON.stringify({ mode }, null, 2), 'utf8');
  } catch (_) {}
}

const TEXT_ENCODER = new TextEncoder();

// ============================================================
// 1. EXTRACT INTERACTIVE BUTTON / LIST CLICK ID
// ============================================================
// Menangkap ID tombol saat user klik quick_reply atau single_select,
// sehingga handler.js bisa langsung melemparnya ke handleCommand().
export function extractInteractiveId(msg) {
  const inner = normalizeMessageContent(msg?.message);
  if (!inner) return null;

  // nativeFlowResponseMessage (dipakai single_select & quick_reply modern)
  const nf = inner.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (nf?.paramsJson) {
    try {
      const parsed = JSON.parse(nf.paramsJson);
      if (typeof parsed?.id === 'string' && parsed.id.trim()) {
        return parsed.id.trim();
      }
    } catch (_) { /* abaikan JSON rusak */ }
  }

  // Fallback format lama / klien tertentu
  const btnId =
    inner.templateButtonReplyMessage?.selectedId ||
    inner.buttonsResponseMessage?.selectedButtonId ||
    inner.listResponseMessage?.singleSelectReply?.selectedRowId ||
    null;

  return typeof btnId === 'string' && btnId.trim() ? btnId.trim() : null;
}

// ============================================================
// 2. INTERACTIVE MESSAGE (quick_reply, single_select, cta_copy, cta_url)
// ============================================================
function buildBizNodeForInteractive(nativeFlow) {
  const firstBtn = nativeFlow?.buttons?.[0]?.name || '';
  const specialFlows = new Set([
    'mpm', 'cta_catalog', 'send_location',
    'call_permission_request', 'wa_payment_transaction_details',
    'automated_greeting_message_view_catalog', 'form_message', 'payment_key_info',
  ]);

  const bizAttrs = {
    actual_actors: '2',
    host_storage: '2',
    privacy_mode_ts: String(Math.floor(Date.now() / 1000)),
  };

  const qualityControl = {
    tag: 'quality_control',
    attrs: {
      decision_id: randomBytes(20).toString('hex'),
      source_type: 'third_party',
    },
    content: [
      { tag: 'decision_source', attrs: { value: 'df' } },
    ],
  };

  if (firstBtn === 'review_and_pay' || firstBtn === 'payment_info') {
    return {
      tag: 'biz',
      attrs: {
        ...bizAttrs,
        native_flow_name: firstBtn === 'review_and_pay' ? 'order_details' : firstBtn,
      },
      content: [qualityControl],
    };
  }

  if (specialFlows.has(firstBtn)) {
    return {
      tag: 'biz',
      attrs: bizAttrs,
      content: [
        {
          tag: 'interactive',
          attrs: { type: 'native_flow', v: '1' },
          content: [{
            tag: 'native_flow',
            attrs: (firstBtn === 'form_message' || firstBtn === 'payment_key_info')
              ? { name: firstBtn }
              : { v: '2', name: firstBtn },
          }],
        },
        qualityControl,
      ],
    };
  }

  return {
    tag: 'biz',
    attrs: bizAttrs,
    content: [
      {
        tag: 'interactive',
        attrs: { type: 'native_flow', v: '1' },
        content: [{
          tag: 'native_flow',
          attrs: { v: '9', name: 'mixed' },
        }],
      },
      qualityControl,
    ],
  };
}

export async function sendInteractive(sock, jid, {
  title = '',
  subtitle = '',
  body = '',
  footer = '',
  buttons = [],
  fallbackText = '',
  quoted = null,
  minimalBizNode = true,
} = {}) {
  const fallback = fallbackText || [title, body, footer].filter(Boolean).join('\n\n');

  if (!CONFIG.UI_INTERACTIVE || currentUiMode === 'text' || !buttons.length || typeof sock?.relayMessage !== 'function') {
    return await safeSend(sock, jid, { text: fallback, ...(quoted ? { quoted } : {}) });
  }

  // Mode 'rich': kirim sebagai AI Rich Message (tidak bergantung pada nativeFlow button)
  if (currentUiMode === 'rich') {
    return await sendRichMessage(sock, jid, {
      submessages: [
        {
          messageType: SUB_TYPE.AI_RICH_RESPONSE_TEXT,
          messageText: [title ? `*${title}*` : '', body, footer ? `_${footer}_` : ''].filter(Boolean).join('\n\n'),
        },
      ],
      disclaimerText: title || `Bot v${CONFIG.VERSION}`,
      fallbackText: fallback,
      quoted,
    });
  }

  try {
    const nativeFlowMessage = {
      messageParamsJson: JSON.stringify({}),
      buttons: buttons.map((btn) => {
        if (btn.name && btn.buttonParamsJson) {
          return {
            name: btn.name,
            buttonParamsJson: typeof btn.buttonParamsJson === 'string'
              ? btn.buttonParamsJson
              : JSON.stringify(btn.buttonParamsJson),
          };
        }
        return {
          name: 'quick_reply',
          buttonParamsJson: JSON.stringify({
            display_text: String(btn.text || btn.displayText || btn.id || 'Pilih'),
            id: String(btn.id || btn.text || 'btn'),
          }),
        };
      }),
    };

    const interactiveMessage = {
      header: {
        title: title || '',
        subtitle: subtitle || '',
        hasMediaAttachment: false,
      },
      body: { text: body || ' ' },
      footer: { text: footer || '' },
      nativeFlowMessage,
    };

    const userJid = sock.authState?.creds?.me?.id || sock.user?.id || '';
    const messageId = generateMessageIDV2(userJid);

    const fullMsg = generateWAMessageFromContent(
      jid,
      { interactiveMessage },
      {
        userJid,
        messageId,
        timestamp: new Date(),
        ...(quoted ? { quoted } : {}),
      }
    );

    const bizNode = minimalBizNode
      ? {
          tag: 'biz',
          attrs: {},
          content: [{
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
          }],
        }
      : buildBizNodeForInteractive(nativeFlowMessage);

    const additionalNodes = [bizNode];

    await sock.relayMessage(jid, fullMsg.message, {
      messageId: fullMsg.key.id,
      additionalNodes,
    });

    log.info(`[UI] sendInteractive OK -> ${jid} (id=${fullMsg.key.id}, mode=${minimalBizNode ? 'minimal' : 'biz+qc'})`);
    rememberSentMessage(fullMsg);
    return fullMsg;
  } catch (err) {
    log.warn(`sendInteractive gagal (${err.message}), fallback ke teks biasa.`);
    return await safeSend(sock, jid, { text: fallback, ...(quoted ? { quoted } : {}) });
  }
}

export async function sendDropdown(sock, jid, {
  title = '',
  body = '',
  footer = '',
  buttonLabel = 'Pilih Menu',
  sections = [],
  extraButtons = [],
  fallbackText = '',
  quoted = null,
} = {}) {
  const buttons = [
    {
      name: 'single_select',
      buttonParamsJson: JSON.stringify({
        title: buttonLabel,
        sections,
      }),
    },
    ...extraButtons,
  ];

  return await sendInteractive(sock, jid, {
    title,
    body,
    footer,
    buttons,
    fallbackText,
    quoted,
  });
}

export async function sendToggleCard(sock, jid, {
  title = '',
  body = '',
  footer = '',
  buttons = [],
  fallbackText = '',
  quoted = null,
} = {}) {
  return await sendInteractive(sock, jid, {
    title,
    body,
    footer,
    buttons,
    fallbackText,
    quoted,
  });
}

// ============================================================
// 3. AI RICH RESPONSE (Code Block + Tabel Responsif)
// ============================================================
const SUB_TYPE = proto.AIRichResponseSubMessageType;
const CODE_HL = proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType;

const CODE_HL_NAMES = {
  [CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT]: 'DEFAULT',
  [CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD]: 'KEYWORD',
  [CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD] : 'METHOD',
  [CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING] : 'STRING',
  [CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER] : 'NUMBER',
  [CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT]: 'COMMENT',
};

const LANG_KEYWORDS = {
  javascript: new Set(['async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield']),
  typescript: new Set(['any', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'interface', 'keyof', 'let', 'new', 'null', 'number', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'static', 'string', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'unknown', 'var', 'void', 'while']),
  python    : new Set(['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield']),
  bash      : new Set(['case', 'do', 'done', 'echo', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in', 'local', 'return', 'then', 'until', 'while']),
  sql       : new Set(['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP', 'BY', 'ORDER', 'LIMIT', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'PRIMARY', 'KEY', 'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'join', 'on', 'group', 'by', 'order', 'limit', 'as', 'and', 'or']),
  go        : new Set(['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var']),
  rust      : new Set(['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while']),
};

const LANG_ALIASES = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python',
  sh: 'bash', shell: 'bash', zsh: 'bash',
};

const LEXER_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b([A-Za-z_$][\w$]*)(?=\s*\()|\b([A-Za-z_$][\w$]*)\b|\b(\d+(?:\.\d+)?)\b|([^\s\w"'`/]+|\s+|.)/g;

export function tokenizeCode(code, language = 'javascript') {
  const normLang = LANG_ALIASES[language?.toLowerCase()] || language?.toLowerCase() || 'javascript';
  const keywords = LANG_KEYWORDS[normLang] || LANG_KEYWORDS.javascript;
  const blocks = [];

  LEXER_RE.lastIndex = 0;
  let match;
  while ((match = LEXER_RE.exec(code)) !== null) {
    if (match[1]) {
      blocks.push({ highlightType: CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT, codeContent: match[1] });
    } else if (match[2]) {
      blocks.push({ highlightType: CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING, codeContent: match[2] });
    } else if (match[3]) {
      blocks.push({
        highlightType: keywords.has(match[3])
          ? CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD
          : CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD,
        codeContent: match[3],
      });
    } else if (match[4]) {
      blocks.push({
        highlightType: keywords.has(match[4])
          ? CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD
          : CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT,
        codeContent: match[4],
      });
    } else if (match[5]) {
      blocks.push({ highlightType: CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER, codeContent: match[5] });
    } else if (match[6]) {
      blocks.push({ highlightType: CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT, codeContent: match[6] });
    }
  }

  return blocks.length
    ? blocks
    : [{ highlightType: CODE_HL.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT, codeContent: code }];
}

function buildUnifiedResponse(submessages, uuid) {
  return {
    response_id: uuid,
    sections: submessages.map((sub) => {
      if (sub.messageType === SUB_TYPE.AI_RICH_RESPONSE_CODE) {
        const cm = sub.codeMetadata;
        return {
          view_model: {
            primitive: {
              language: cm.codeLanguage || 'text',
              code_blocks: (cm.codeBlocks || []).map((b) => ({
                content: b.codeContent,
                type: CODE_HL_NAMES[b.highlightType] || 'DEFAULT',
              })),
              __typename: 'GenAICodeUXPrimitive',
            },
            __typename: 'GenAISingleLayoutViewModel',
          },
        };
      }

      if (sub.messageType === SUB_TYPE.AI_RICH_RESPONSE_TABLE) {
        const tm = sub.tableMetadata;
        return {
          view_model: {
            primitive: {
              title: tm.title || '',
              rows: (tm.rows || []).map((row) => ({
                is_header: !!row.isHeading,
                cells: row.items || [],
                markdown_cells: (row.items || []).map((item) => ({ text: String(item) })),
              })),
              __typename: 'GenATableUXPrimitive',
            },
            __typename: 'GenAISingleLayoutViewModel',
          },
        };
      }

      return {
        view_model: {
          primitive: {
            text: sub.messageText || '',
            inline_entities: [],
            __typename: 'GenAIMarkdownTextUXPrimitive',
          },
          __typename: 'GenAISingleLayoutViewModel',
        },
      };
    }),
  };
}

function createBotMetadataProof() {
  const sig = new Uint8Array(64);
  getRandomValues(sig);
  const makeCert = (len) => {
    const cert = new Uint8Array(len);
    cert[0] = 48;
    cert[1] = 130;
    getRandomValues(cert.subarray(2));
    return cert;
  };
  return {
    certificateChain: [makeCert(685), makeCert(892)],
    version: 1,
    useCase: 1,
    signature: sig,
  };
}

function buildQuotedContext(jid, quoted, userJid) {
  if (!quoted?.key || !quoted?.message) return {};
  try {
    const participant = quoted.key.fromMe
      ? userJid
      : quoted.participant || quoted.key.participant || quoted.key.remoteJid;
    let quotedMsg = normalizeMessageContent(quoted.message);
    const msgType = getContentType(quotedMsg);
    if (!msgType) return {};
    quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] });
    const inner = quotedMsg[msgType];
    if (inner && typeof inner === 'object' && 'contextInfo' in inner) {
      delete inner.contextInfo;
    }
    const ctx = {
      stanzaId: quoted.key.id,
      participant: jidNormalizedUser(participant),
      quotedMessage: quotedMsg,
    };
    if (jid !== quoted.key.remoteJid) {
      ctx.remoteJid = quoted.key.remoteJid;
    }
    return ctx;
  } catch (_) {
    return {};
  }
}

export async function sendRichMessage(sock, jid, {
  submessages = [],
  disclaimerText = '',
  fallbackText = '',
  quoted = null,
} = {}) {
  const fallback = fallbackText || submessages
    .map((s) => s.messageText || s.codeMetadata?.codeBlocks?.map((b) => b.codeContent).join('') || '')
    .filter(Boolean)
    .join('\n\n');

  if (!CONFIG.UI_AI_RICH || currentUiMode === 'text' || !submessages.length || typeof sock?.relayMessage !== 'function') {
    return await safeSend(sock, jid, { text: fallback, ...(quoted ? { quoted } : {}) });
  }

  try {
    const uuid = randomUUID();
    const unified = buildUnifiedResponse(submessages, uuid);
    const userJid = sock.authState?.creds?.me?.id || sock.user?.id || '';
    const quotedCtx = buildQuotedContext(jid, quoted, userJid);

    const richResponseMessage = proto.AIRichResponseMessage.create({
      messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
      submessages,
      unifiedResponse: {
        data: TEXT_ENCODER.encode(JSON.stringify(unified)),
      },
      contextInfo: {
        ...quotedCtx,
        isForwarded: true,
        forwardingScore: 1,
        forwardedAiBotMessageInfo: { botJid: '867051314767696@bot' },
        forwardOrigin: 4,
      },
    });

    const botMetadata = {
      botResponseId: uuid,
      verificationMetadata: {
        proofs: [createBotMetadataProof()],
      },
    };
    if (disclaimerText) {
      botMetadata.messageDisclaimerText = disclaimerText;
    }

    const rawMessage = {
      messageContextInfo: { botMetadata },
      botForwardedMessage: {
        message: { richResponseMessage },
      },
    };

    const fullMsg = generateWAMessageFromContent(jid, rawMessage, {
      userJid,
      messageId: generateMessageIDV2(userJid),
      timestamp: new Date(),
    });

    await sock.relayMessage(jid, fullMsg.message, {
      messageId: fullMsg.key.id,
    });

    log.info(`[UI] sendRichMessage OK -> ${jid} (id=${fullMsg.key.id}, submessages=${submessages.length})`);
    rememberSentMessage(fullMsg);
    return fullMsg;
  } catch (err) {
    log.warn(`sendRichMessage gagal (${err.message}), fallback ke teks biasa.`);
    return await safeSend(sock, jid, { text: fallback, ...(quoted ? { quoted } : {}) });
  }
}

export async function sendRichTable(sock, jid, {
  title = '',
  headers = [],
  rows = [],
  headerText = '',
  footerText = '',
  disclaimerText = '',
  fallbackText = '',
  quoted = null,
} = {}) {
  const submessages = [];
  if (headerText) {
    submessages.push({
      messageType: SUB_TYPE.AI_RICH_RESPONSE_TEXT,
      messageText: headerText,
    });
  }

  const tableRows = [];
  if (headers.length) {
    tableRows.push({ isHeading: true, items: headers.map(String) });
  }
  for (const row of rows) {
    tableRows.push({ isHeading: false, items: row.map(String) });
  }

  submessages.push({
    messageType: SUB_TYPE.AI_RICH_RESPONSE_TABLE,
    tableMetadata: { title, rows: tableRows },
  });

  if (footerText) {
    submessages.push({
      messageType: SUB_TYPE.AI_RICH_RESPONSE_TEXT,
      messageText: footerText,
    });
  }

  const autoFallback = fallbackText || [
    headerText,
    title ? `*${title}*` : '',
    ...rows.map((r) => `• ${r.join(' : ')}`),
    footerText,
  ].filter(Boolean).join('\n');

  return await sendRichMessage(sock, jid, {
    submessages,
    disclaimerText,
    fallbackText: autoFallback,
    quoted,
  });
}

// ============================================================
// 4. MARKDOWN -> AI RICH SUBMESSAGES PARSER (untuk src/ai.js)
// ============================================================
// Mendeteksi fenced code block (```lang ... ```) dan tabel Markdown
// (| col1 | col2 | / |---|---|) di dalam jawaban AI.
function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTextAndTables(textChunk) {
  const lines = textChunk.split('\n');
  const out = [];
  let textBuf = [];
  let hasTable = false;

  const flushText = () => {
    const joined = textBuf.join('\n').trim();
    textBuf = [];
    if (joined) {
      out.push({
        messageType: SUB_TYPE.AI_RICH_RESPONSE_TEXT,
        messageText: joined,
      });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const next = lines[i + 1];

    if (line.includes('|') && next && isTableSeparator(next)) {
      const headers = splitTableRow(line);
      if (headers.length >= 2) {
        flushText();
        hasTable = true;
        const rows = [{ isHeading: true, items: headers }];
        i += 2;
        while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('```')) {
          const cells = splitTableRow(lines[i]);
          if (cells.length >= 2) {
            // Normalisasi jumlah kolom agar cocok dengan header
            while (cells.length < headers.length) cells.push('');
            rows.push({ isHeading: false, items: cells.slice(0, headers.length) });
          }
          i++;
        }
        out.push({
          messageType: SUB_TYPE.AI_RICH_RESPONSE_TABLE,
          tableMetadata: { title: '', rows },
        });
        continue;
      }
    }

    textBuf.push(line);
    i++;
  }

  flushText();
  return { items: out, hasTable };
}

export function parseMarkdownToRichSubmessages(markdown) {
  const raw = String(markdown || '');
  const codeFenceRe = /```([a-zA-Z0-9_+#.-]*)\r?\n([\s\S]*?)```/g;
  const submessages = [];
  let lastIndex = 0;
  let hasRichBlocks = false;
  let match;

  while ((match = codeFenceRe.exec(raw)) !== null) {
    const before = raw.slice(lastIndex, match.index);
    if (before.trim()) {
      const parsed = parseTextAndTables(before);
      if (parsed.hasTable) hasRichBlocks = true;
      submessages.push(...parsed.items);
    }

    const lang = (match[1] || 'text').trim() || 'text';
    const code = match[2].replace(/\r?\n$/, '');
    if (code.trim()) {
      hasRichBlocks = true;
      submessages.push({
        messageType: SUB_TYPE.AI_RICH_RESPONSE_CODE,
        codeMetadata: {
          codeLanguage: lang,
          codeBlocks: tokenizeCode(code, lang),
        },
      });
    }

    lastIndex = match.index + match[0].length;
  }

  const after = raw.slice(lastIndex);
  if (after.trim()) {
    const parsed = parseTextAndTables(after);
    if (parsed.hasTable) hasRichBlocks = true;
    submessages.push(...parsed.items);
  }

  return { hasRichBlocks, submessages };
}

export async function sendRichMarkdown(sock, jid, markdownText, {
  disclaimerText = 'AI Assistant',
  quoted = null,
} = {}) {
  if (!CONFIG.UI_AI_RICH || !markdownText || markdownText.length > 12_000) {
    return false;
  }

  const { hasRichBlocks, submessages } = parseMarkdownToRichSubmessages(markdownText);
  if (!hasRichBlocks || !submessages.length) {
    return false;
  }

  await sendRichMessage(sock, jid, {
    submessages,
    disclaimerText,
    fallbackText: markdownText.replace(/\*\*/g, '*'),
    quoted,
  });
  return true;
}

// ============================================================
// 5. ALBUM MESSAGE (Native Official Baileys v7)
// ============================================================
// Menggabungkan >1 foto/video ke dalam satu kotak grid album WhatsApp.
// Jika cuma 1 item atau album gagal, otomatis kirim media biasa.
export async function sendAlbum(sock, jid, items = [], {
  quoted = null,
  delayMs = 350,
} = {}) {
  const valid = items.filter((it) => it && (it.image || it.video));
  if (!valid.length) return { sentCount: 0, usedAlbum: false };

  // 1 media atau fitur album nonaktif → kirim media tunggal biasa
  if (valid.length === 1 || !CONFIG.UI_ALBUM) {
    let sentCount = 0;
    for (let i = 0; i < valid.length; i++) {
      const it = valid[i];
      const payload = it.image
        ? { image: it.image, caption: it.caption }
        : { video: it.video, caption: it.caption };
      const res = await safeSend(sock, jid, payload, quoted && i === 0 ? { quoted } : {});
      if (res) sentCount++;
    }
    return { sentCount, usedAlbum: false };
  }

  const expectedImageCount = valid.filter((it) => !!it.image).length;
  const expectedVideoCount = valid.filter((it) => !!it.video).length;

  try {
    const albumMsg = await sock.sendMessage(
      jid,
      {
        album: {
          expectedImageCount,
          expectedVideoCount,
        },
      },
      quoted ? { quoted } : {}
    );

    if (!albumMsg?.key) {
      throw new Error('Parent album key kosong');
    }
    rememberSentMessage(albumMsg);

    let sentCount = 0;
    for (let i = 0; i < valid.length; i++) {
      const it = valid[i];
      const payload = it.image
        ? { image: it.image, caption: it.caption, albumParentKey: albumMsg.key }
        : { video: it.video, caption: it.caption, albumParentKey: albumMsg.key };

      const res = await safeSend(sock, jid, payload);
      if (res) sentCount++;

      if (i < valid.length - 1 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    return { sentCount, usedAlbum: true };
  } catch (err) {
    log.warn(`sendAlbum gagal (${err.message}), fallback kirim media satu-satu.`);
    let sentCount = 0;
    for (let i = 0; i < valid.length; i++) {
      const it = valid[i];
      const payload = it.image
        ? { image: it.image, caption: it.caption }
        : { video: it.video, caption: it.caption };
      const res = await safeSend(sock, jid, payload, quoted && i === 0 ? { quoted } : {});
      if (res) sentCount++;
    }
    return { sentCount, usedAlbum: false };
  }
}

// ============================================================
// 6. WELCOME / GOODBYE CARD (Avatar Thumbnail via externalAdReply)
// ============================================================
export async function sendWelcomeCard(sock, jid, {
  text,
  mentions = [],
  title = 'Selamat Datang',
  subtitle = '',
  participantJid = '',
  groupJid = '',
} = {}) {
  if (!CONFIG.UI_WELCOME_CARD) {
    return await safeSend(sock, jid, { text, mentions });
  }

  let thumbnailUrl = null;
  if (typeof sock?.profilePictureUrl === 'function') {
    for (const target of [participantJid, groupJid].filter(Boolean)) {
      try {
        thumbnailUrl = await sock.profilePictureUrl(target, 'image');
        if (thumbnailUrl) break;
      } catch (_) { /* PP privat / tidak ada */ }
    }
  }

  try {
    const res = await sock.sendMessage(jid, {
      text,
      mentions,
      contextInfo: {
        mentionedJid: mentions,
        externalAdReply: {
          title,
          body: subtitle,
          mediaType: 1,
          renderLargerThumbnail: false,
          ...(thumbnailUrl ? { thumbnailUrl } : {}),
        },
      },
    });
    if (res) rememberSentMessage(res);
    return res;
  } catch (err) {
    log.warn(`sendWelcomeCard gagal (${err.message}), fallback ke teks biasa.`);
    return await safeSend(sock, jid, { text, mentions });
  }
}
