/**
 * Gemini API Integration für den eingebauten KI-Chat im FISI-Organizer:
 * - Verwendet den privaten Google-AI-Studio-API-Key des Nutzers (nur in IndexedDB / privatem Drive gespeichert)
 * - Automatische Modell-Erkennung über /v1beta/models + Fallback bei veralteten Modell-IDs
 * - Unterstützt Text- & Bild-Anhänge (z. B. Code-Screenshots, Arbeitsblätter)
 * - Kontext-Übergabe direkt aus Hausaufgaben („KI fragen“)
 */

import { getSetting, setSetting } from './db.js';

export const GEMINI_API_KEY_SETTING = 'geminiApiKey';
export const GEMINI_MODEL_SETTING = 'geminiModel';
export const GEMINI_CHATS_SETTING = 'geminiChatSessions';
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_SAVED_CHATS = 20;
const MAX_MESSAGES_PER_CHAT = 40;

export const FALLBACK_GEMINI_MODELS = Object.freeze([
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }
]);

let pendingHomeworkContext = null;
let cachedModels = null;

export function setPendingHomeworkChat(homework) {
  pendingHomeworkContext = homework ? { ...homework } : null;
}

export function consumePendingHomeworkChat() {
  const hw = pendingHomeworkContext;
  pendingHomeworkContext = null;
  return hw;
}

export async function loadGeminiConfig() {
  const [apiKey, model] = await Promise.all([
    getSetting(GEMINI_API_KEY_SETTING, ''),
    getSetting(GEMINI_MODEL_SETTING, DEFAULT_GEMINI_MODEL)
  ]);
  return {
    apiKey: String(apiKey || '').trim(),
    model: String(model || '').trim() || DEFAULT_GEMINI_MODEL
  };
}

export async function saveGeminiConfig({ apiKey, model } = {}) {
  if (typeof apiKey === 'string') {
    await setSetting(GEMINI_API_KEY_SETTING, apiKey.trim());
    cachedModels = null;
  }
  if (typeof model === 'string' && model.trim()) {
    await setSetting(GEMINI_MODEL_SETTING, model.trim());
  }
}

export async function loadGeminiChats() {
  const stored = await getSetting(GEMINI_CHATS_SETTING, []);
  if (!Array.isArray(stored)) return [];
  return stored.filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages));
}

export async function saveGeminiChats(chats) {
  const sanitized = (Array.isArray(chats) ? chats : [])
    .slice(0, MAX_SAVED_CHATS)
    .map((chat) => ({
      id: chat.id,
      title: String(chat.title || 'Neuer Chat').slice(0, 90),
      updatedAt: chat.updatedAt || new Date().toISOString(),
      homeworkContext: chat.homeworkContext || null,
      messages: (chat.messages || []).slice(-MAX_MESSAGES_PER_CHAT).map((m) => ({
        role: m.role === 'model' ? 'model' : 'user',
        text: String(m.text || ''),
        hasImage: Boolean(m.hasImage || m.imageDataUrl),
        createdAt: m.createdAt || new Date().toISOString()
      }))
    }));
  await setSetting(GEMINI_CHATS_SETTING, sanitized);
  return sanitized;
}

/**
 * Fragt die für diesen API-Key verfügbaren Gemini-Chat-Modelle live ab.
 * @param {string} apiKey
 * @returns {Promise<Array<{ id: string, label: string }>>}
 */
export async function fetchAvailableGeminiModels(apiKey, { force = false } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return [...FALLBACK_GEMINI_MODELS];
  if (!force && Array.isArray(cachedModels) && cachedModels.length > 0) {
    return cachedModels;
  }

  const res = await fetch(`${API_BASE}/models?pageSize=100`, {
    method: 'GET',
    headers: { 'x-goog-api-key': key }
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let msg = `API-Key konnte nicht geprüft werden (HTTP ${res.status}).`;
    if (res.status === 400 || res.status === 403) {
      msg = 'Ungültiger oder gesperrter Gemini-API-Key. Bitte prüfe den Key in Google AI Studio.';
    } else if (errText) {
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.error?.message) msg = parsed.error.message;
      } catch {
        // Fallback belassen
      }
    }
    throw new Error(msg);
  }

  const data = await res.json();
  const rawModels = Array.isArray(data?.models) ? data.models : [];

  const filtered = rawModels
    .filter((m) => {
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes('generateContent')) return false;
      const id = String(m.name || '').replace(/^models\//, '').toLowerCase();
      if (!id.startsWith('gemini-')) return false;
      if (/(embedding|imagen|tts|audio|robotics|computer-use|deep-research|vision-only|aqa)/.test(id)) {
        return false;
      }
      return true;
    })
    .map((m) => {
      const id = String(m.name || '').replace(/^models\//, '');
      const label = String(m.displayName || id).trim();
      return { id, label };
    });

  // Aktuelle Gemini-4-/3-/2.5-Modelle sauber nach oben sortieren (Free-Tier-freundliche zuerst als Standard)
  const rankModel = (id) => {
    const low = id.toLowerCase();
    let score = 50;
    if (low.includes('flash') && !low.includes('lite') && !low.includes('exp')) score -= 24;
    else if (low.includes('hydrogen')) score -= 22;
    else if (low.includes('neon')) score -= 20;
    else if (low.includes('carbon')) score -= 18;
    else if (low.includes('flash-lite')) score -= 18;
    else if (low.includes('flash')) score -= 14;
    else if (low.includes('pro') && !low.includes('exp')) score -= 10;

    if (low.startsWith('gemini-4')) score -= 16;
    else if (low.startsWith('gemini-3')) score -= 12;
    else if (low.startsWith('gemini-2.5')) score -= 8;
    else if (low.startsWith('gemini-1.5') || low.startsWith('gemini-1.0')) score += 25;

    if (low.includes('preview') || low.includes('exp')) score += 6;
    return score;
  };

  filtered.sort((a, b) => rankModel(a.id) - rankModel(b.id) || a.id.localeCompare(b.id));

  cachedModels = filtered.length > 0 ? filtered.slice(0, 35) : [...FALLBACK_GEMINI_MODELS];
  return cachedModels;
}

export function buildFisiSystemPrompt(homeworkContext = null) {
  const base = [
    'Du bist der eingebaute KI-Assistent im „FISI-Organizer“ für einen Fachinformatiker für Systemintegration (FISI) Azubi in Berlin (OSZ IMT).',
    'Antworte immer auf Deutsch, klar strukturiert, freundlich, praxisnah und ohne unnötiges Gerede.',
    'Schwerpunkte: Java-Programmierung (OSZ IMT Lernfeld 5), Netzwerktechnik & Subnetting, Linux/Windows/Active Directory, IT-Sicherheit (BSI IT-Grundschutz), SQL, WiSo/BWL-Kalkulationen sowie IHK-Berichtsheft-Formulierungen.',
    'Bei Schulaufgaben erkläre den Lösungsweg verständlich Schritt für Schritt, zeige saubere Beispiele mit Code-Blöcken und hilf dem Azubi, das Thema wirklich zu verstehen.'
  ];

  if (homeworkContext && homeworkContext.title) {
    base.push('');
    base.push('--- Aktuell verknüpfte Aufgabe aus dem FISI-Organizer ---');
    base.push(`Titel: ${homeworkContext.title}`);
    if (homeworkContext.subject) base.push(`Fach: ${homeworkContext.subject}`);
    if (homeworkContext.dueDate) base.push(`Fälligkeitsdatum: ${homeworkContext.dueDate}`);
    if (homeworkContext.description) base.push(`Beschreibung: ${homeworkContext.description}`);
    if (Array.isArray(homeworkContext.subtasks) && homeworkContext.subtasks.length > 0) {
      base.push(
        `Teilaufgaben / Abgaben:\n${homeworkContext.subtasks
          .map((s) => `- [${s.done ? 'x' : ' '}] ${s.text}`)
          .join('\n')}`
      );
    }
    if (Array.isArray(homeworkContext.links) && homeworkContext.links.length > 0) {
      base.push(
        `Verknüpfte Materialien:\n${homeworkContext.links
          .map((l) => `- ${l.label}: ${l.url}`)
          .join('\n')}`
      );
    }
  }

  return base.join('\n');
}

function toGeminiContents(messages) {
  return (messages || []).map((msg) => {
    const parts = [];
    if (msg.imageBase64 && msg.imageMimeType) {
      parts.push({
        inlineData: {
          mimeType: msg.imageMimeType,
          data: msg.imageBase64
        }
      });
    }
    if (msg.text) {
      parts.push({ text: msg.text });
    }
    return {
      role: msg.role === 'model' ? 'model' : 'user',
      parts: parts.length > 0 ? parts : [{ text: ' ' }]
    };
  });
}

async function callGenerateContent(apiKey, model, systemInstruction, messages) {
  const cleanModel = String(model || DEFAULT_GEMINI_MODEL).replace(/^models\//, '');
  const res = await fetch(`${API_BASE}/models/${encodeURIComponent(cleanModel)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemInstruction }]
      },
      contents: toGeminiContents(messages),
      generationConfig: {
        temperature: 0.6
      }
    })
  });

  if (!res.ok) {
    let apiMessage = '';
    try {
      const errData = await res.json();
      apiMessage = errData?.error?.message || '';
    } catch {
      // ignorieren
    }
    const err = new Error(apiMessage || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  const text = parts
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim();

  if (!text) {
    const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || 'leer';
    throw new Error(`Gemini hat keine Textantwort geliefert (Grund: ${reason}).`);
  }

  return { text, modelUsed: cleanModel };
}

/**
 * Sendet eine Nachricht an Gemini und wechselt bei einem veralteten Modell (404) automatisch auf ein verfügbares Flash-Modell.
 */
export async function sendGeminiMessage({ apiKey, model, systemInstruction, messages }) {
  const key = String(apiKey || '').trim();
  if (!key) {
    throw new Error('Kein Gemini-API-Key hinterlegt.');
  }
  if (!navigator.onLine) {
    throw new Error('Du bist aktuell offline. Für den KI-Chat wird eine Internetverbindung benötigt.');
  }

  try {
    return await callGenerateContent(key, model, systemInstruction, messages);
  } catch (err) {
    if (err.status === 404) {
      // Automatisches Fallback auf das erste verfügbare Live-Modell für diesen Key
      const models = await fetchAvailableGeminiModels(key, { force: true });
      const fallbackId = models[0]?.id;
      if (fallbackId && fallbackId !== model) {
        await saveGeminiConfig({ model: fallbackId });
        return callGenerateContent(key, fallbackId, systemInstruction, messages);
      }
    }
    if (err.status === 400 || err.status === 403) {
      throw new Error('Ungültiger oder gesperrter Gemini-API-Key. Bitte prüfe deinen Key in den Einstellungen.');
    }
    if (err.status === 429) {
      throw new Error('Free-Tier-Limit kurzzeitig erreicht – warte bitte ca. 30–60 Sekunden und sende erneut.');
    }
    throw err;
  }
}
