/**
 * FISI-Tools (100 % offline):
 * - Interaktiver IPv4-Subnetting-Rechner (Netzadresse, Broadcast, Host-Bereich, Maske, Wildcard, Binär)
 * - Kompakte CIDR- & Standard-Port-Referenz für Berufsschule, Betrieb & IHK-Prüfung
 */

import { copyTextToClipboard } from '../pdf-export.js';
import { ICONS, escapeHtml, showToast } from '../ui.js';

let lastIpInput = '192.168.10.25';
let lastCidr = 24;

function parseIPv4(raw) {
  const clean = String(raw || '').trim();
  const parts = clean.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3]) >>> 0;
}

function intToIPv4(uint) {
  const v = uint >>> 0;
  return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
}

function intToBinaryOctets(uint) {
  const v = uint >>> 0;
  return [
    ((v >>> 24) & 255).toString(2).padStart(8, '0'),
    ((v >>> 16) & 255).toString(2).padStart(8, '0'),
    ((v >>> 8) & 255).toString(2).padStart(8, '0'),
    (v & 255).toString(2).padStart(8, '0')
  ].join('.');
}

function classifyIPv4(ipInt) {
  const o1 = (ipInt >>> 24) & 255;
  const o2 = (ipInt >>> 16) & 255;
  if (o1 === 10) return 'Privat (RFC 1918 · 10.0.0.0/8)';
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return 'Privat (RFC 1918 · 172.16.0.0/12)';
  if (o1 === 192 && o2 === 168) return 'Privat (RFC 1918 · 192.168.0.0/16)';
  if (o1 === 127) return 'Loopback (127.0.0.0/8)';
  if (o1 === 169 && o2 === 254) return 'Link-Local / APIPA (169.254.0.0/16)';
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return 'CGNAT (RFC 6598 · 100.64.0.0/10)';
  if (o1 >= 224 && o1 <= 239) return 'Multicast (224.0.0.0/4)';
  return 'Öffentliche IPv4-Adresse';
}

function calculateSubnet(ipStr, cidr) {
  const ipInt = parseIPv4(ipStr);
  const prefix = Number(cidr);
  if (ipInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return null;
  }

  const maskInt = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const wildcardInt = (~maskInt) >>> 0;
  const networkInt = (ipInt & maskInt) >>> 0;
  const broadcastInt = (networkInt | wildcardInt) >>> 0;
  const totalAddresses = Math.pow(2, 32 - prefix);

  let usableHosts;
  let firstHost;
  let lastHost;

  if (prefix === 32) {
    usableHosts = 1;
    firstHost = intToIPv4(networkInt);
    lastHost = intToIPv4(networkInt);
  } else if (prefix === 31) {
    usableHosts = 2;
    firstHost = intToIPv4(networkInt);
    lastHost = intToIPv4(broadcastInt);
  } else {
    usableHosts = Math.max(0, totalAddresses - 2);
    firstHost = intToIPv4((networkInt + 1) >>> 0);
    lastHost = intToIPv4((broadcastInt - 1) >>> 0);
  }

  return {
    ip: intToIPv4(ipInt),
    prefix,
    network: intToIPv4(networkInt),
    broadcast: intToIPv4(broadcastInt),
    mask: intToIPv4(maskInt),
    wildcard: intToIPv4(wildcardInt),
    firstHost,
    lastHost,
    usableHosts,
    totalAddresses,
    scopeLabel: classifyIPv4(ipInt),
    ipBin: intToBinaryOctets(ipInt),
    maskBin: intToBinaryOctets(maskInt),
    netBin: intToBinaryOctets(networkInt)
  };
}

const CIDR_QUICK_REF = Object.freeze([
  { cidr: '/24', mask: '255.255.255.0', hosts: '254' },
  { cidr: '/25', mask: '255.255.255.128', hosts: '126' },
  { cidr: '/26', mask: '255.255.255.192', hosts: '62' },
  { cidr: '/27', mask: '255.255.255.224', hosts: '30' },
  { cidr: '/28', mask: '255.255.255.240', hosts: '14' },
  { cidr: '/29', mask: '255.255.255.248', hosts: '6' },
  { cidr: '/30', mask: '255.255.255.252', hosts: '2' },
  { cidr: '/16', mask: '255.255.0.0', hosts: '65.534' }
]);

const PORT_QUICK_REF = Object.freeze([
  { port: '22', proto: 'TCP', service: 'SSH / SFTP' },
  { port: '53', proto: 'UDP/TCP', service: 'DNS' },
  { port: '67 / 68', proto: 'UDP', service: 'DHCP' },
  { port: '80 / 443', proto: 'TCP', service: 'HTTP / HTTPS' },
  { port: '123', proto: 'UDP', service: 'NTP (Zeit)' },
  { port: '161 / 162', proto: 'UDP', service: 'SNMP' },
  { port: '389 / 636', proto: 'TCP', service: 'LDAP / LDAPS' },
  { port: '445', proto: 'TCP', service: 'SMB (Windows-Freigaben)' },
  { port: '3389', proto: 'TCP', service: 'RDP (Remote Desktop)' }
]);

export async function renderToolsView(container) {
  const cidrOptions = Array.from({ length: 33 }, (_, i) => i)
    .reverse()
    .map((p) => `<option value="${p}" ${p === lastCidr ? 'selected' : ''}>/${p}</option>`)
    .join('');

  container.innerHTML = `
    <section class="view-header">
      <div>
        <p class="view-header__eyebrow">Offline-Werkzeuge · Systemintegration</p>
        <h1 class="view-header__title">FISI-Tools</h1>
        <p class="view-header__subtitle">
          IPv4-Subnetting-Rechner sowie kompakte CIDR- und Port-Referenz – komplett offline nutzbar.
        </p>
      </div>
    </section>

    <section class="card subnet-card" aria-labelledby="subnet-calc-title">
      <div class="subnet-card__header">
        <div>
          <h2 id="subnet-calc-title" class="card__title">IPv4-Subnetting-Rechner</h2>
          <p class="card__desc">IP-Adresse (oder direkt mit <code>/CIDR</code>) eingeben – Ergebnisse aktualisieren sich sofort.</p>
        </div>
        <button type="button" class="btn btn--secondary btn--sm" id="btn-copy-subnet">
          ${ICONS.copy}
          <span>Ergebnis kopieren</span>
        </button>
      </div>

      <div class="subnet-inputs">
        <div class="form-field subnet-inputs__ip">
          <label class="form-label" for="input-subnet-ip">IPv4-Adresse</label>
          <input
            type="text"
            id="input-subnet-ip"
            class="form-control"
            value="${escapeHtml(lastIpInput)}"
            placeholder="z. B. 192.168.10.25 oder 10.0.0.1/26"
            autocomplete="off"
            spellcheck="false"
          >
        </div>
        <div class="form-field subnet-inputs__cidr">
          <label class="form-label" for="select-subnet-cidr">Präfix (CIDR)</label>
          <select id="select-subnet-cidr" class="form-control">
            ${cidrOptions}
          </select>
        </div>
      </div>

      <div class="subnet-quick-pills" role="group" aria-label="Häufige Präfixe">
        ${[8, 16, 24, 25, 26, 27, 28, 29, 30]
          .map(
            (p) => `
              <button
                type="button"
                class="wochenplan-filter-btn ${p === lastCidr ? 'is-active' : ''}"
                data-subnet-prefix="${p}"
              >/${p}</button>
            `
          )
          .join('')}
      </div>

      <div id="subnet-result-host"></div>
    </section>

    <div class="tools-ref-grid">
      <section class="card" aria-labelledby="ref-cidr-title">
        <h2 id="ref-cidr-title" class="card__title">CIDR-Übersicht</h2>
        <div class="tools-ref-table">
          ${CIDR_QUICK_REF.map(
            (row) => `
              <div class="tools-ref-row">
                <span class="tools-ref-row__key">${row.cidr}</span>
                <span class="tools-ref-row__mid">${row.mask}</span>
                <span class="tools-ref-row__val">${row.hosts} Hosts</span>
              </div>
            `
          ).join('')}
        </div>
      </section>

      <section class="card" aria-labelledby="ref-ports-title">
        <h2 id="ref-ports-title" class="card__title">Wichtige Ports</h2>
        <div class="tools-ref-table">
          ${PORT_QUICK_REF.map(
            (row) => `
              <div class="tools-ref-row">
                <span class="tools-ref-row__key">${row.port}</span>
                <span class="tools-ref-row__mid">${row.proto}</span>
                <span class="tools-ref-row__val">${row.service}</span>
              </div>
            `
          ).join('')}
        </div>
      </section>
    </div>
  `;

  const ipInput = container.querySelector('#input-subnet-ip');
  const cidrSelect = container.querySelector('#select-subnet-cidr');
  const resultHost = container.querySelector('#subnet-result-host');
  const copyBtn = container.querySelector('#btn-copy-subnet');
  let latestCalc = null;

  const updatePrefixButtons = () => {
    container.querySelectorAll('[data-subnet-prefix]').forEach((btn) => {
      btn.classList.toggle('is-active', Number(btn.dataset.subnetPrefix) === lastCidr);
    });
  };

  const renderCalculation = () => {
    const raw = ipInput.value.trim();
    if (raw.includes('/')) {
      const [ipPart, cidrPart] = raw.split('/');
      const parsedCidr = Number(cidrPart);
      if (cidrPart !== '' && Number.isInteger(parsedCidr) && parsedCidr >= 0 && parsedCidr <= 32) {
        lastCidr = parsedCidr;
        cidrSelect.value = String(parsedCidr);
        updatePrefixButtons();
      }
      lastIpInput = ipPart.trim();
    } else {
      lastIpInput = raw;
    }

    const res = calculateSubnet(lastIpInput, lastCidr);
    latestCalc = res;

    if (!res) {
      resultHost.innerHTML = `
        <p class="subnet-error">
          Bitte eine gültige IPv4-Adresse eingeben (z. B. <code>192.168.10.25</code>).
        </p>
      `;
      return;
    }

    const hostFmt = new Intl.NumberFormat('de-DE').format(res.usableHosts);
    const totalFmt = new Intl.NumberFormat('de-DE').format(res.totalAddresses);

    resultHost.innerHTML = `
      <div class="subnet-results-grid">
        <div class="subnet-stat">
          <span class="subnet-stat__label">Netzadresse</span>
          <span class="subnet-stat__value">${escapeHtml(res.network)}/${res.prefix}</span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Broadcast-Adresse</span>
          <span class="subnet-stat__value">${escapeHtml(res.broadcast)}</span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Subnetzmaske</span>
          <span class="subnet-stat__value">${escapeHtml(res.mask)}</span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Wildcard-Maske</span>
          <span class="subnet-stat__value">${escapeHtml(res.wildcard)}</span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Erster Host</span>
          <span class="subnet-stat__value">${escapeHtml(res.firstHost)}</span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Letzter Host</span>
          <span class="subnet-stat__value">${escapeHtml(res.lastHost)}</span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Nutzbare Hosts</span>
          <span class="subnet-stat__value">${escapeHtml(hostFmt)} <span class="subnet-stat__sub">(${escapeHtml(totalFmt)} gesamt)</span></span>
        </div>
        <div class="subnet-stat">
          <span class="subnet-stat__label">Bereich</span>
          <span class="subnet-stat__value subnet-stat__value--text">${escapeHtml(res.scopeLabel)}</span>
        </div>
      </div>

      <div class="subnet-binary-box">
        <div class="subnet-binary-row">
          <span class="subnet-binary-row__label">IP (Binär)</span>
          <code class="subnet-binary-row__bits">${escapeHtml(res.ipBin)}</code>
        </div>
        <div class="subnet-binary-row">
          <span class="subnet-binary-row__label">Maske</span>
          <code class="subnet-binary-row__bits">${escapeHtml(res.maskBin)}</code>
        </div>
        <div class="subnet-binary-row">
          <span class="subnet-binary-row__label">Netz</span>
          <code class="subnet-binary-row__bits">${escapeHtml(res.netBin)}</code>
        </div>
      </div>
    `;
  };

  ipInput.addEventListener('input', renderCalculation);
  cidrSelect.addEventListener('change', () => {
    lastCidr = Number(cidrSelect.value);
    if (ipInput.value.includes('/')) {
      ipInput.value = ipInput.value.split('/')[0].trim();
    }
    updatePrefixButtons();
    renderCalculation();
  });

  container.querySelectorAll('[data-subnet-prefix]').forEach((btn) => {
    btn.addEventListener('click', () => {
      lastCidr = Number(btn.dataset.subnetPrefix);
      cidrSelect.value = String(lastCidr);
      if (ipInput.value.includes('/')) {
        ipInput.value = ipInput.value.split('/')[0].trim();
      }
      updatePrefixButtons();
      renderCalculation();
    });
  });

  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      if (!latestCalc) {
        showToast('Bitte zuerst eine gültige IPv4-Adresse eingeben.', { tone: 'warning' });
        return;
      }
      const text = [
        `IPv4: ${latestCalc.ip}/${latestCalc.prefix}`,
        `Netzadresse: ${latestCalc.network}/${latestCalc.prefix}`,
        `Broadcast: ${latestCalc.broadcast}`,
        `Subnetzmaske: ${latestCalc.mask}`,
        `Wildcard: ${latestCalc.wildcard}`,
        `Host-Bereich: ${latestCalc.firstHost} - ${latestCalc.lastHost}`,
        `Nutzbare Hosts: ${latestCalc.usableHosts}`
      ].join('\n');
      try {
        await copyTextToClipboard(text);
        showToast('Subnetting-Ergebnis kopiert.', { tone: 'success' });
      } catch {
        showToast('Kopieren fehlgeschlagen.', { tone: 'danger' });
      }
    });
  }

  renderCalculation();
}
