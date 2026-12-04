/**
 * Eingebauter KI-Chat (Gemini) für den FISI-Organizer:
 * - Direktes Gespräch mit Gemini (über privaten Google-AI-Studio-API-Key)
 * - 1-Klick-Kontext aus Hausaufgaben („KI fragen“), Berichtsheft-Hilfe & FISI-Themen
 * - Markdown-Darstellung mit kopierbaren Code-Blöcken & Screenshot-/Bild-Upload (auch per Strg+V)
 * - Gespeicherter Chat-Verlauf in IndexedDB
 */

import { STORES, getActiveRecords } from '../db.js';
import {
  DEFAULT_GEMINI_MODEL,
  FALLBACK_GEMINI_MODELS,
  buildFisiSystemPrompt,
  consumePendingHomeworkChat,
  fetchAvailableGeminiModels,
  getGeminiQuotaPreview,
  loadGeminiChats,
  loadGeminiConfig,
  saveGeminiChats,
  saveGeminiConfig,
  sendGeminiMessage,
  setGeminiDailyLimitOverride
} from '../gemini-api.js';
import { ICONS, escapeHtml, showToast } from '../ui.js';

let activeChatId = null;
let isSending = false;
let pendingImage = null; // { dataUrl, base64, mimeType, fileName }

function formatInlineMarkdown(escapedLine) {
  let out = escapedLine;
  // Inline-Code zuerst schützen
  const codeSlots = [];
  out = out.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code class="ki-inline-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links (bereits HTML-escaped)
  out = out.replace(
    /(https?:\/\/[^\s<)]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer" class="ki-md-link">$1</a>'
  );
  // Fett & Kursiv
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeSlots[Number(i)] || '');
  return out;
}

function renderMarkdownSafe(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const segments = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;

  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    segments.push({
      type: 'code',
      lang: (match[1] || 'code').trim(),
      value: match[2].replace(/\n$/, '')
    });
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return segments
    .map((seg) => {
      if (seg.type === 'code') {
        const encoded = encodeURIComponent(seg.value);
        return `
          <div class="ki-code-block">
            <div class="ki-code-block__head">
              <span>${escapeHtml(seg.lang || 'code')}</span>
              <button type="button" class="ki-code-block__copy" data-ki-copy="${escapeHtml(encoded)}">
                ${ICONS.copy}
                <span>Kopieren</span>
              </button>
            </div>
            <pre><code>${escapeHtml(seg.value)}</code></pre>
          </div>
        `;
      }

      const lines = seg.value.split('\n');
      const htmlParts = [];
      let inUl = false;
      let inOl = false;

      const closeLists = () => {
        if (inUl) {
          htmlParts.push('</ul>');
          inUl = false;
        }
        if (inOl) {
          htmlParts.push('</ol>');
          inOl = false;
        }
      };

      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          closeLists();
          continue;
        }

        const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
        if (hMatch) {
          closeLists();
          const level = Math.min(4, hMatch[1].length + 2);
          htmlParts.push(`<h${level} class="ki-md-h">${formatInlineMarkdown(escapeHtml(hMatch[2]))}</h${level}>`);
          continue;
        }

        const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
        if (ulMatch) {
          if (inOl) {
            htmlParts.push('</ol>');
            inOl = false;
          }
          if (!inUl) {
            htmlParts.push('<ul class="ki-md-list">');
            inUl = true;
          }
          htmlParts.push(`<li>${formatInlineMarkdown(escapeHtml(ulMatch[1]))}</li>`);
          continue;
        }

        const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
        if (olMatch) {
          if (inUl) {
            htmlParts.push('</ul>');
            inUl = false;
          }
          if (!inOl) {
            htmlParts.push('<ol class="ki-md-list ki-md-list--ol">');
            inOl = true;
          }
          htmlParts.push(`<li>${formatInlineMarkdown(escapeHtml(olMatch[1]))}</li>`);
          continue;
        }

        closeLists();
        htmlParts.push(`<p class="ki-md-p">${formatInlineMarkdown(escapeHtml(trimmed))}</p>`);
      }

      closeLists();
      return htmlParts.join('');
    })
    .join('');
}

function readImageFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Bild konnte nicht gelesen werden.'));
        return;
      }
      resolve({
        dataUrl,
        base64: dataUrl.slice(commaIdx + 1),
        mimeType: file.type || 'image/png',
        fileName: file.name || 'Screenshot.png'
      });
    };
    reader.onerror = () => reject(new Error('Bild konnte nicht gelesen werden.'));
    reader.readAsDataURL(file);
  });
}

function createNewChatSession(homeworkContext = null) {
  return {
    id: `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: homeworkContext?.title ? homeworkContext.title.slice(0, 56) : 'Neuer Chat',
    updatedAt: new Date().toISOString(),
    homeworkContext: homeworkContext
      ? {
          id: homeworkContext.id,
          title: homeworkContext.title,
          subject: homeworkContext.subject || '',
          dueDate: homeworkContext.dueDate || '',
          description: homeworkContext.description || '',
          subtasks: Array.isArray(homeworkContext.subtasks) ? homeworkContext.subtasks : [],
          links: Array.isArray(homeworkContext.links) ? homeworkContext.links : []
        }
      : null,
    messages: []
  };
}

export async function renderKiChatView(container, context) {
  const [config, loadedChats] = await Promise.all([loadGeminiConfig(), loadGeminiChats()]);
  let apiKey = config.apiKey;
  let selectedModel = config.model || DEFAULT_GEMINI_MODEL;
  let chats = loadedChats;
  let availableModels = [...FALLBACK_GEMINI_MODELS];
  let showSetupPanel = !apiKey;
  let editingQuotaLimit = false;
  let quotaPreview = await getGeminiQuotaPreview(selectedModel);

  // Prüfen, ob der Nutzer von einer Hausaufgabe über „KI fragen“ gekommen ist
  const incomingHw = consumePendingHomeworkChat();
  if (incomingHw) {
    const existingForHw = chats.find((c) => c.homeworkContext?.id === incomingHw.id);
    if (existingForHw) {
      activeChatId = existingForHw.id;
    } else {
      const fresh = createNewChatSession(incomingHw);
      chats = [fresh, ...chats];
      activeChatId = fresh.id;
      await saveGeminiChats(chats);
    }
  }

  if (chats.length === 0) {
    const initial = createNewChatSession(null);
    chats = [initial];
    activeChatId = initial.id;
  } else if (!activeChatId || !chats.some((c) => c.id === activeChatId)) {
    activeChatId = chats[0].id;
  }

  const getActiveChat = () => chats.find((c) => c.id === activeChatId) || chats[0];

  const render = () => {
    if (showSetupPanel) {
      container.innerHTML = `
        <section class="view-header">
          <div>
            <p class="view-header__eyebrow">Eingebauter Assistent</p>
            <h1 class="view-header__title">KI-Chat (Gemini)</h1>
            <p class="view-header__subtitle">
              Dein direkter Lern- &amp; Ausbildungs-Assistent für Hausaufgaben, Java, Netzwerke und Berichtsheft.
            </p>
          </div>
          ${
            apiKey
              ? `<button type="button" class="btn btn--secondary btn--sm" id="btn-ki-cancel-setup">Zurück zum Chat</button>`
              : ''
          }
        </section>

        <section class="card ki-setup-card">
          <div class="ki-setup-card__head">
            <span class="ki-setup-card__icon">${ICONS.sparkle}</span>
            <div>
              <h2 class="card__title">Kostenlosen Gemini-API-Key verbinden</h2>
              <p class="card__desc">
                Dein API-Key wird nur privat bei dir (und in deinem privaten Google Drive) gespeichert – niemals öffentlich.
              </p>
            </div>
          </div>

          <ol class="ki-setup-steps">
            <li>
              Öffne <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer" class="ki-md-link">Google AI Studio (aistudio.google.com/apikey)</a> mit deinem Google-Konto.
            </li>
            <li>
              Klicke dort auf <strong>„API-Schlüssel erstellen“</strong> (<em>Create API key</em>) und kopiere den Schlüssel (beginnt mit <code>AIza…</code>).
            </li>
            <li>
              Füge den Schlüssel hier unten ein und klicke auf <strong>„Speichern &amp; testen“</strong>.
            </li>
          </ol>

          <form class="ki-setup-form" id="form-ki-setup">
            <div class="form-field">
              <label class="form-label" for="input-ki-apikey">Gemini API-Key</label>
              <input
                type="password"
                id="input-ki-apikey"
                class="form-control"
                placeholder="AIzaSy…"
                autocomplete="off"
                value="${escapeHtml(apiKey)}"
                required
              >
            </div>
            <div class="ki-setup-actions">
              <button type="submit" class="btn btn--primary" id="btn-ki-save-key">
                ${ICONS.sparkle}
                <span>Speichern &amp; testen</span>
              </button>
              ${
                apiKey
                  ? `<button type="button" class="btn btn--danger btn--sm" id="btn-ki-remove-key">Key entfernen</button>`
                  : ''
              }
            </div>
          </form>
        </section>
      `;

      const cancelBtn = container.querySelector('#btn-ki-cancel-setup');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
          showSetupPanel = false;
          render();
        });
      }

      const removeBtn = container.querySelector('#btn-ki-remove-key');
      if (removeBtn) {
        removeBtn.addEventListener('click', async () => {
          await saveGeminiConfig({ apiKey: '' });
          apiKey = '';
          showToast('Gemini API-Key entfernt.', { tone: 'info' });
          render();
        });
      }

      const form = container.querySelector('#form-ki-setup');
      const keyInput = container.querySelector('#input-ki-apikey');
      const saveBtn = container.querySelector('#btn-ki-save-key');
      if (form && keyInput && saveBtn) {
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const entered = keyInput.value.trim();
          if (!entered) return;

          saveBtn.disabled = true;
          saveBtn.innerHTML = `${ICONS.sparkle}<span>Prüfe API-Key…</span>`;
          try {
            const models = await fetchAvailableGeminiModels(entered, { force: true });
            availableModels = models;
            const preferred = models.some((m) => m.id === selectedModel)
              ? selectedModel
              : models[0]?.id || DEFAULT_GEMINI_MODEL;
            selectedModel = preferred;
            apiKey = entered;
            await saveGeminiConfig({ apiKey: entered, model: preferred });
            quotaPreview = await getGeminiQuotaPreview(preferred);
            showSetupPanel = false;
            showToast('Gemini KI-Chat erfolgreich verbunden!', { tone: 'success' });
            render();
          } catch (err) {
            showToast(err?.message || 'API-Key konnte nicht geprüft werden.', {
              tone: 'danger',
              duration: 6000
            });
            saveBtn.disabled = false;
            saveBtn.innerHTML = `${ICONS.sparkle}<span>Speichern &amp; testen</span>`;
          }
        });
      }
      return;
    }

    const activeChat = getActiveChat();
    const hwCtx = activeChat.homeworkContext;

    // Sicherstellen, dass das aktuelle Modell in der Dropdown-Liste erscheint
    const modelOptions = availableModels.some((m) => m.id === selectedModel)
      ? availableModels
      : [{ id: selectedModel, label: selectedModel }, ...availableModels];

    const starterChips = hwCtx
      ? [
          {
            label: 'Schritt-für-Schritt erklären',
            prompt: 'Erkläre mir diese Aufgabe bitte verständlich Schritt für Schritt: Was genau ist das Ziel und wie gehe ich am besten vor?'
          },
          {
            label: 'Start-Ansatz / Grundgerüst',
            prompt: 'Gib mir bitte einen klaren Start-Ansatz bzw. ein Grundgerüst für diese Aufgabe, damit ich sie sauber selbst lösen kann.'
          },
          {
            label: 'Was muss ich abgeben?',
            prompt: 'Fasse mir kurz zusammen, welche Dateien bzw. Ergebnisse ich genau für diese Aufgabe abgeben muss und worauf ich achten sollte.'
          }
        ]
      : [
          {
            label: 'Berichtsheft formulieren',
            prompt: 'Ich gebe dir gleich kurze Stichpunkte von meiner Woche. Formuliere daraus bitte saubere, professionelle Sätze für mein IHK-FISI-Berichtsheft.'
          },
          {
            label: 'Java-Hilfe (LF 5)',
            prompt: 'Hilf mir bitte bei einer Java-Aufgabe aus Lernfeld 5 (Fahrkartenautomat). Ich erkläre dir gleich mein Problem oder füge meinen Code ein.'
          },
          {
            label: 'Subnetting / Netzwerk üben',
            prompt: 'Stell mir bitte eine typische FISI-Subnetting-Übungsaufgabe (IPv4) und erkläre mir den Rechenweg, wenn ich nachfrage.'
          },
          {
            label: 'Offene Hausaufgaben priorisieren',
            action: 'plan-homework'
          }
        ];

    const messagesHtml =
      activeChat.messages.length === 0
        ? `
          <div class="ki-empty">
            <span class="ki-empty__icon">${ICONS.sparkle}</span>
            <h2 class="ki-empty__title">
              ${hwCtx ? `Hilfe zu „${escapeHtml(hwCtx.title)}“` : 'Wobei kann ich dir heute helfen?'}
            </h2>
            <p class="ki-empty__desc">
              ${
                hwCtx
                  ? 'Die Aufgabenstellung, Teilaufgaben und Links sind bereits als Kontext geladen. Du kannst auch direkt Code oder Screenshots (Strg+V) einfügen.'
                  : 'Stell mir Fragen zu Berufsschule, Java, Netzwerken, Betrieb oder Berichtsheft – oder füge direkt einen Screenshot per Strg+V ein.'
              }
            </p>
            <div class="ki-starter-chips">
              ${starterChips
                .map(
                  (chip, idx) => `
                    <button type="button" class="ki-starter-chip" data-ki-starter="${idx}">
                      ${escapeHtml(chip.label)}
                    </button>
                  `
                )
                .join('')}
            </div>
          </div>
        `
        : `
          ${activeChat.messages
            .map(
              (msg) => `
                <div class="ki-msg ki-msg--${msg.role === 'model' ? 'model' : 'user'}">
                  <div class="ki-msg__bubble">
                    ${
                      msg.imageDataUrl
                        ? `<img src="${msg.imageDataUrl}" alt="Angehängtes Bild" class="ki-msg__img">`
                        : msg.hasImage
                          ? `<span class="ki-msg__img-note">Bild angehängt</span>`
                          : ''
                    }
                    <div class="ki-msg__content">
                      ${
                        msg.role === 'model'
                          ? renderMarkdownSafe(msg.text)
                          : `<p class="ki-md-p">${escapeHtml(msg.text).replace(/\n/g, '<br>')}</p>`
                      }
                    </div>
                  </div>
                </div>
              `
            )
            .join('')}
          ${
            isSending
              ? `
                <div class="ki-msg ki-msg--model">
                  <div class="ki-msg__bubble ki-msg__bubble--loading">
                    <span class="ki-typing-dot"></span>
                    <span class="ki-typing-dot"></span>
                    <span class="ki-typing-dot"></span>
                  </div>
                </div>
              `
              : ''
          }
        `;

    container.innerHTML = `
      <section class="ki-layout">
        <aside class="ki-sidebar" aria-label="Chat-Verlauf">
          <button type="button" class="btn btn--primary btn--sm ki-new-chat-btn" id="btn-ki-new-chat">
            ${ICONS.plus}
            <span>Neuer Chat</span>
          </button>

          <div class="ki-chat-list" role="list">
            ${chats
              .map(
                (chat) => `
                  <div class="ki-chat-item ${chat.id === activeChat.id ? 'is-active' : ''}">
                    <button type="button" class="ki-chat-item__select" data-ki-select="${escapeHtml(chat.id)}">
                      <span class="ki-chat-item__title">${escapeHtml(chat.title)}</span>
                      ${chat.homeworkContext?.subject ? `<span class="ki-chat-item__sub">${escapeHtml(chat.homeworkContext.subject)}</span>` : ''}
                    </button>
                    ${
                      chats.length > 1
                        ? `<button type="button" class="ki-chat-item__del" data-ki-delete="${escapeHtml(chat.id)}" aria-label="Chat löschen" title="Löschen">×</button>`
                        : ''
                    }
                  </div>
                `
              )
              .join('')}
          </div>

          <div class="ki-sidebar__footer">
            <div class="ki-quota-box" aria-label="Nutzungslimit-Vorschau">
              <div class="ki-quota-box__top">
                <span class="ki-quota-box__label">Limit-Vorschau</span>
                <span class="ki-quota-box__pct ${quotaPreview.remainingPct <= 5 ? 'is-empty' : quotaPreview.remainingPct <= 25 ? 'is-low' : ''}">
                  ${quotaPreview.remainingPct} % übrig
                </span>
              </div>
              <div class="ki-quota-bar" role="progressbar" aria-valuenow="${quotaPreview.remainingPct}" aria-valuemin="0" aria-valuemax="100">
                <div
                  class="ki-quota-bar__fill ${quotaPreview.remainingPct <= 5 ? 'is-empty' : quotaPreview.remainingPct <= 25 ? 'is-low' : ''}"
                  style="width: ${quotaPreview.remainingPct}%"
                ></div>
              </div>
              <div class="ki-quota-box__meta">
                <span>
                  ${
                    quotaPreview.hit429
                      ? 'Limit erreicht (429)'
                      : `${quotaPreview.remainingRequests} / ${quotaPreview.dailyLimit} heute`
                  }${quotaPreview.usedTokens > 0 ? ` · ${quotaPreview.usedTokens.toLocaleString('de-DE')} Tok.` : ''}
                </span>
              </div>
              ${
                editingQuotaLimit
                  ? `
                    <div class="ki-quota-edit">
                      <input
                        type="number"
                        id="input-ki-quota-limit"
                        class="form-control form-control--sm"
                        min="1"
                        max="100000"
                        value="${quotaPreview.dailyLimit}"
                        aria-label="Tageslimit (Anfragen)"
                      >
                      <button type="button" class="btn btn--primary btn--sm" id="btn-ki-quota-save">OK</button>
                    </div>
                  `
                  : `
                    <div class="ki-quota-box__links">
                      <button type="button" class="ki-quota-link-btn" id="btn-ki-quota-edit">Limit anpassen</button>
                      <a
                        href="https://aistudio.google.com/rate-limit"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="ki-quota-link-btn"
                      >AI Studio ↗</a>
                    </div>
                  `
              }
            </div>

            <label class="form-label ki-model-label" for="ki-model-select">Modell</label>
            <select id="ki-model-select" class="form-control form-control--sm">
              ${modelOptions
                .map(
                  (m) => `
                    <option value="${escapeHtml(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>
                      ${escapeHtml(m.label)}
                    </option>
                  `
                )
                .join('')}
            </select>
            <button type="button" class="btn btn--ghost btn--sm ki-key-btn" id="btn-ki-edit-key">
              ${ICONS.einstellungen}
              <span>API-Key ändern</span>
            </button>
          </div>
        </aside>

        <div class="ki-main">
          <header class="ki-main__header">
            <div class="ki-main__header-text">
              <h1 class="ki-main__title">${escapeHtml(activeChat.title)}</h1>
              ${
                hwCtx
                  ? `
                    <p class="ki-main__context">
                      Verknüpfte Aufgabe${hwCtx.subject ? ` · ${escapeHtml(hwCtx.subject)}` : ''}
                      ${
                        hwCtx.links?.[0]?.url
                          ? ` · <a href="${escapeHtml(hwCtx.links[0].url)}" target="_blank" rel="noopener noreferrer" class="ki-md-link">Moodle öffnen</a>`
                          : ''
                      }
                    </p>
                  `
                  : '<p class="ki-main__context">Gemini KI-Assistent · FISI-Ausbildung</p>'
              }
            </div>
          </header>

          <div class="ki-messages" id="ki-messages">
            ${messagesHtml}
          </div>

          <form class="ki-composer" id="form-ki-composer">
            ${
              pendingImage
                ? `
                  <div class="ki-pending-image">
                    <img src="${pendingImage.dataUrl}" alt="Vorschau">
                    <span>${escapeHtml(pendingImage.fileName)}</span>
                    <button type="button" class="ki-pending-image__remove" id="btn-ki-clear-img" aria-label="Bild entfernen">×</button>
                  </div>
                `
                : ''
            }
            <div class="ki-composer__row">
              <button
                type="button"
                class="btn btn--ghost btn--sm btn--icon-only"
                id="btn-ki-attach-img"
                title="Screenshot oder Bild anhängen (oder Strg+V)"
                aria-label="Bild anhängen"
              >
                ${ICONS.image}
              </button>
              <input type="file" id="input-ki-image" class="sr-only-input" accept="image/*">
              <textarea
                id="input-ki-message"
                class="ki-composer__input"
                rows="1"
                placeholder="Nachricht an Gemini schreiben… (Enter = Senden, Shift+Enter = Zeilenumbruch, Strg+V = Screenshot)"
                ${isSending ? 'disabled' : ''}
              ></textarea>
              <button
                type="submit"
                class="btn btn--primary btn--sm ki-send-btn"
                id="btn-ki-send"
                ${isSending ? 'disabled' : ''}
                aria-label="Nachricht senden"
              >
                ${ICONS.send}
                <span>Senden</span>
              </button>
            </div>
          </form>
        </div>
      </section>
    `;

    const msgBox = container.querySelector('#ki-messages');
    if (msgBox) {
      msgBox.scrollTop = msgBox.scrollHeight;
    }

    const inputEl = container.querySelector('#input-ki-message');
    const composerForm = container.querySelector('#form-ki-composer');

    const submitText = async (overrideText = null) => {
      if (isSending) return;
      const text = String(overrideText !== null ? overrideText : inputEl?.value || '').trim();
      if (!text && !pendingImage) return;

      const chat = getActiveChat();
      const userMsg = {
        role: 'user',
        text: text || 'Bitte schau dir dieses Bild an und hilf mir weiter.',
        imageDataUrl: pendingImage?.dataUrl || null,
        imageBase64: pendingImage?.base64 || null,
        imageMimeType: pendingImage?.mimeType || null,
        hasImage: Boolean(pendingImage),
        createdAt: new Date().toISOString()
      };

      if (chat.messages.length === 0 && !chat.homeworkContext) {
        chat.title = userMsg.text.slice(0, 56);
      }
      chat.messages.push(userMsg);
      chat.updatedAt = new Date().toISOString();
      // Aktiven Chat nach oben sortieren
      chats = [chat, ...chats.filter((c) => c.id !== chat.id)];

      pendingImage = null;
      isSending = true;
      render();

      try {
        const systemInstruction = buildFisiSystemPrompt(chat.homeworkContext);
        const { text: replyText, modelUsed } = await sendGeminiMessage({
          apiKey,
          model: selectedModel,
          systemInstruction,
          messages: chat.messages
        });
        selectedModel = modelUsed;
        chat.messages.push({
          role: 'model',
          text: replyText,
          createdAt: new Date().toISOString()
        });
        chat.updatedAt = new Date().toISOString();
        await saveGeminiChats(chats);
      } catch (err) {
        console.error('[KI-Chat] Anfrage fehlgeschlagen:', err);
        showToast(err?.message || 'Antwort konnte nicht geladen werden.', {
          tone: 'danger',
          duration: 6000
        });
        // Benutzer-Nachricht entfernen, damit er es direkt erneut versuchen kann
        chat.messages.pop();
      } finally {
        quotaPreview = await getGeminiQuotaPreview(selectedModel);
        isSending = false;
        render();
        const nextInput = container.querySelector('#input-ki-message');
        if (nextInput) nextInput.focus();
      }
    };

    // Starter-Chips
    container.querySelectorAll('[data-ki-starter]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const chip = starterChips[Number(btn.dataset.kiStarter)];
        if (!chip) return;
        if (chip.action === 'plan-homework') {
          const allHw = await getActiveRecords(STORES.HAUSAUFGABEN);
          const openHw = allHw.filter((h) => h && !h.completed).slice(0, 20);
          if (openHw.length === 0) {
            await submitText('Ich habe aktuell keine offenen Hausaufgaben – welche FISI-Themen sollte ich als Nächstes wiederholen?');
            return;
          }
          const summaryLines = openHw.map(
            (h) => `- [${h.subject || 'Allgemein'}] ${h.title}${h.dueDate ? ` (Fällig: ${h.dueDate})` : ''}`
          );
          await submitText(
            `Hier sind meine aktuell offenen Hausaufgaben/Moodle-Abgaben. Hilf mir bitte, sie sinnvoll zu priorisieren und einen realistischen Plan zu machen:\n\n${summaryLines.join('\n')}`
          );
          return;
        }
        if (chip.prompt) {
          await submitText(chip.prompt);
        }
      });
    });

    // Neuer Chat
    const newChatBtn = container.querySelector('#btn-ki-new-chat');
    if (newChatBtn) {
      newChatBtn.addEventListener('click', async () => {
        const fresh = createNewChatSession(null);
        chats = [fresh, ...chats];
        activeChatId = fresh.id;
        pendingImage = null;
        await saveGeminiChats(chats);
        render();
      });
    }

    // Chat auswählen
    container.querySelectorAll('[data-ki-select]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeChatId = btn.dataset.kiSelect;
        pendingImage = null;
        render();
      });
    });

    // Chat löschen
    container.querySelectorAll('[data-ki-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.kiDelete;
        chats = chats.filter((c) => c.id !== id);
        if (chats.length === 0) {
          chats = [createNewChatSession(null)];
        }
        if (activeChatId === id) {
          activeChatId = chats[0].id;
        }
        await saveGeminiChats(chats);
        render();
      });
    });

    // Modell wechseln
    const modelSelect = container.querySelector('#ki-model-select');
    if (modelSelect) {
      modelSelect.addEventListener('change', async () => {
        selectedModel = modelSelect.value;
        await saveGeminiConfig({ model: selectedModel });
        quotaPreview = await getGeminiQuotaPreview(selectedModel);
        editingQuotaLimit = false;
        showToast(`Modell gewechselt: ${selectedModel}`, { tone: 'info', duration: 2000 });
        render();
      });
    }

    // Nutzungslimit-Vorschau anpassen
    const editQuotaBtn = container.querySelector('#btn-ki-quota-edit');
    if (editQuotaBtn) {
      editQuotaBtn.addEventListener('click', () => {
        editingQuotaLimit = true;
        render();
        const inp = container.querySelector('#input-ki-quota-limit');
        if (inp) inp.focus();
      });
    }

    const saveQuotaBtn = container.querySelector('#btn-ki-quota-save');
    const quotaLimitInput = container.querySelector('#input-ki-quota-limit');
    if (saveQuotaBtn && quotaLimitInput) {
      const applyQuotaLimit = async () => {
        await setGeminiDailyLimitOverride(selectedModel, quotaLimitInput.value);
        quotaPreview = await getGeminiQuotaPreview(selectedModel);
        editingQuotaLimit = false;
        showToast('Tageslimit für Vorschau aktualisiert', { tone: 'success', duration: 1800 });
        render();
      };
      saveQuotaBtn.addEventListener('click', applyQuotaLimit);
      quotaLimitInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          applyQuotaLimit();
        } else if (ev.key === 'Escape') {
          editingQuotaLimit = false;
          render();
        }
      });
    }

    // API-Key bearbeiten
    const editKeyBtn = container.querySelector('#btn-ki-edit-key');
    if (editKeyBtn) {
      editKeyBtn.addEventListener('click', () => {
        showSetupPanel = true;
        render();
      });
    }

    // Code-Blöcke kopieren
    container.querySelectorAll('[data-ki-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const code = decodeURIComponent(btn.dataset.kiCopy || '');
          await navigator.clipboard.writeText(code);
          showToast('Code kopiert.', { tone: 'success', duration: 1600 });
        } catch {
          showToast('Kopieren fehlgeschlagen.', { tone: 'danger' });
        }
      });
    });

    // Bild anhängen (Button + Strg+V Paste)
    const attachImgBtn = container.querySelector('#btn-ki-attach-img');
    const imgInput = container.querySelector('#input-ki-image');
    const clearImgBtn = container.querySelector('#btn-ki-clear-img');
    if (clearImgBtn) {
      clearImgBtn.addEventListener('click', () => {
        pendingImage = null;
        render();
      });
    }
    if (attachImgBtn && imgInput) {
      attachImgBtn.addEventListener('click', () => {
        imgInput.value = '';
        imgInput.click();
      });
      imgInput.addEventListener('change', async () => {
        const file = imgInput.files?.[0];
        if (!file) return;
        try {
          pendingImage = await readImageFileAsBase64(file);
          render();
        } catch (err) {
          showToast(err?.message || 'Bild konnte nicht geladen werden.', { tone: 'danger' });
        }
      });
    }

    if (inputEl) {
      inputEl.addEventListener('input', () => {
        inputEl.style.height = 'auto';
        inputEl.style.height = `${Math.min(180, inputEl.scrollHeight)}px`;
      });
      inputEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          submitText();
        }
      });
      inputEl.addEventListener('paste', async (ev) => {
        const items = Array.from(ev.clipboardData?.items || []);
        const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
        if (!imgItem) return;
        const file = imgItem.getAsFile();
        if (!file) return;
        ev.preventDefault();
        try {
          pendingImage = await readImageFileAsBase64(file);
          render();
        } catch {
          // ignorieren
        }
      });
    }

    if (composerForm) {
      composerForm.addEventListener('submit', (ev) => {
        ev.preventDefault();
        submitText();
      });
    }
  };

  render();

  // Live verfügbare Modelle im Hintergrund nachladen, falls API-Key gesetzt
  if (apiKey && navigator.onLine) {
    fetchAvailableGeminiModels(apiKey)
      .then((models) => {
        if (Array.isArray(models) && models.length > 0) {
          availableModels = models;
          const selectEl = container.querySelector('#ki-model-select');
          if (selectEl) {
            selectEl.innerHTML = availableModels
              .map(
                (m) => `
                  <option value="${escapeHtml(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>
                    ${escapeHtml(m.label)}
                  </option>
                `
              )
              .join('');
          }
        }
      })
      .catch(() => {});
  }
}
