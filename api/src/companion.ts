import axios from 'axios';
import { app, clipboard, ipcMain, safeStorage, shell } from 'electron';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toDataURL } from 'qrcode';

import { KLPQ_SERVICE_URL } from './api-clients';
import type { Channel } from './channel-class';
import { logger } from './logs';
import { main } from './main';

interface LocalState {
  credential: string;
  keys: Record<string, string>;
}

interface RelayStatus {
  activeId: string | null;
  pendingId: string | null;
  subscribed: boolean;
  alertMode?: 'desktop' | 'all' | 'pinned' | 'off';
}

const emptyStatus = { activeId: null, pendingId: null, subscribed: false };

function companionUrl() {
  const url = new URL(
    '/companion/',
    process.env.KLPQ_COMPANION_URL || KLPQ_SERVICE_URL,
  );
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('The companion relay requires HTTPS.');
  }

  return url;
}

function statePath() {
  return join(app.getPath('userData'), 'companion-push.json');
}

function readState(): LocalState | undefined {
  const file = statePath();

  if (!existsSync(file)) {
    return;
  }
  const { encrypted, data } = JSON.parse(readFileSync(file, 'utf8'));
  const state = encrypted
    ? safeStorage.decryptString(Buffer.from(data, 'base64'))
    : data;

  return JSON.parse(state);
}

function saveState(state: LocalState) {
  const file = statePath();
  const temp = `${file}.tmp`;
  const json = JSON.stringify(state);
  const encrypted =
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' ||
      safeStorage.getSelectedStorageBackend() !== 'basic_text');
  const data = encrypted
    ? safeStorage.encryptString(json).toString('base64')
    : json;

  writeFileSync(temp, JSON.stringify({ encrypted, data }), { mode: 0o600 });
  renameSync(temp, file);
}

async function request<T>(
  state: LocalState,
  endpoint: string,
  method = 'GET',
  data?: unknown,
): Promise<T> {
  try {
    const { data: response } = await axios.request<T>({
      url: new URL(`api/v1/${endpoint}`, companionUrl()).href,
      method,
      data,
      headers: { Authorization: `Bearer ${state.credential}` },
      timeout: 10000,
      maxRedirects: 0,
    });

    return response;
  } catch (error) {
    if (axios.isAxiosError<{ error?: string }>(error)) {
      throw new Error(
        error.response?.data?.error || 'The companion relay is unavailable.',
      );
    }
    throw error;
  }
}

function getStatus() {
  const state = readState();

  if (!state) {
    return emptyStatus;
  }

  return request<RelayStatus>(state, 'desktop');
}

async function createInvitation() {
  const state = readState() ?? {
    credential: randomBytes(32).toString('base64url'),
    keys: {},
  };
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const key = randomBytes(32).toString('base64url');
  const code = `klpq1.${id}.${token}.${key}`;
  const link = companionUrl();

  link.hash = `pair=${code}`;

  const qrCode = await toDataURL(link.href, {
    errorCorrectionLevel: 'M',
    scale: 6,
  });
  const current = Object.keys(state.keys).length
    ? await request<RelayStatus>(state, 'desktop')
    : emptyStatus;

  const keys = { [id]: key };

  for (const previous of [current.activeId, current.pendingId]) {
    if (previous && state.keys[previous]) {
      keys[previous] = state.keys[previous];
    }
  }

  // Persist the key before making the code redeemable.
  saveState({ ...state, keys });
  const result = await request<RelayStatus & { expiresAt: string }>(
    state,
    'invites',
    'POST',
    { id, token },
  );

  for (const previous of Object.keys(keys)) {
    if (previous !== result.activeId && previous !== result.pendingId) {
      delete keys[previous];
    }
  }
  saveState({ ...state, keys });

  return { code, qrCode, expiresAt: result.expiresAt };
}

function encrypt(key: string, payload: string, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64url'),
    iv,
  );

  cipher.setAAD(Buffer.from(context));

  const ciphertext = Buffer.concat([
    cipher.update(payload),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  return {
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
}

function channelName(name: string) {
  return Array.from(name).slice(0, 120).join('');
}

function channelWatchUrl(channel: Channel): string | undefined {
  let url: URL;

  try {
    url = new URL(channel.embedUrl());
  } catch {
    return;
  }

  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password
  ) {
    return;
  }

  if (
    channel.service.name.startsWith('youtube-') &&
    (url.hostname === 'www.youtube.com' || url.hostname === 'youtube.com')
  ) {
    url.pathname = url.pathname.replace(/\/streams$/, '/live');
  }

  return url.href;
}

function liveSnapshot(channels: readonly Channel[]) {
  // The relay accepts 600,000 base64url characters, including the 16-byte GCM tag.
  const maxBytes = 450_000 - 16;
  const rows: {
    name: string;
    service: string;
    pinned: boolean;
    liveSince: number;
    watchUrl?: string;
  }[] = [];
  const snapshot = { count: channels.length, channels: rows };
  const emptyBytes = Buffer.byteLength(JSON.stringify(snapshot));
  let bytes = emptyBytes;

  for (const channel of channels.slice(0, 500)) {
    const row = {
      name: channelName(channel.visibleName),
      service: channel.service.name,
      pinned: channel.isPinned,
      liveSince: channel.lastUpdated,
      watchUrl: channelWatchUrl(channel),
    };
    let rowBytes = Buffer.byteLength(JSON.stringify(row));

    if (emptyBytes + rowBytes > maxBytes) {
      row.watchUrl = undefined;
      rowBytes = Buffer.byteLength(JSON.stringify(row));
    }

    bytes += rowBytes + (rows.length ? 1 : 0);
    if (bytes > maxBytes) {
      break;
    }
    rows.push(row);
  }

  return JSON.stringify(snapshot);
}

type Alert =
  | { type: 'live'; name: string; pinned: boolean; desktopEligible: boolean }
  | { type: 'test'; name: string };

async function sendAlert(alert: Alert) {
  const state = readState();

  if (!state || Object.keys(state.keys).length === 0) {
    if (alert.type === 'test') {
      throw new Error('Pair a phone first.');
    }

    return;
  }

  const {
    activeId,
    subscribed,
    alertMode = 'desktop',
  } = await request<RelayStatus>(state, 'desktop');
  const key = activeId && state.keys[activeId];

  if (!key || !subscribed) {
    if (alert.type === 'test') {
      throw new Error('Enable notifications on the paired phone first.');
    }

    return;
  }

  if (
    alert.type === 'live' &&
    alertMode !== 'all' &&
    !(alertMode === 'pinned' && alert.pinned) &&
    !(alertMode === 'desktop' && alert.desktopEligible)
  ) {
    return;
  }

  const id = randomUUID();
  const payload = JSON.stringify({
    type: alert.type,
    name: channelName(alert.name),
    time: Date.now(),
  });

  await request(state, 'events', 'POST', {
    id,
    pairingId: activeId,
    ...encrypt(key, payload, `1:${activeId}:${id}`),
  });
}

export function publishLiveAlert(
  name: string,
  pinned: boolean,
  desktopEligible: boolean,
) {
  void sendAlert({ type: 'live', name, pinned, desktopEligible }).catch(() =>
    logger('warn', 'companion_push_failed'),
  );
}

export function startCompanionLiveSync(liveChannels: () => readonly Channel[]) {
  let lastSnapshot: { payload: string; sentAt: number } | undefined;
  let retryAfter = 0;

  async function publishSnapshot() {
    const state = readState();

    if (!state || Object.keys(state.keys).length === 0) {
      lastSnapshot = undefined;
      retryAfter = 0;

      return;
    }

    const now = Date.now();

    if (now < retryAfter) {
      return;
    }

    const payload = liveSnapshot(liveChannels());

    if (
      lastSnapshot?.payload === payload &&
      now - lastSnapshot.sentAt < 45_000
    ) {
      return;
    }

    const { activeId, alertMode } = await request<RelayStatus>(
      state,
      'desktop',
    );
    const key = activeId && state.keys[activeId];

    if (!key || alertMode === undefined) {
      retryAfter = Date.now() + 30_000;

      return;
    }

    await request(state, 'live', 'PUT', {
      pairingId: activeId,
      ...encrypt(key, payload, `1:live:${activeId}`),
    });
    lastSnapshot = { payload, sentAt: Date.now() };
  }

  function tick() {
    void publishSnapshot()
      .catch(() => {
        retryAfter = Date.now() + 30_000;
        logger('warn', 'companion_live_sync_failed');
      })
      .finally(() => setTimeout(tick, 10_000).unref());
  }

  tick();
}

let changingPairing = false;

async function changePairing<T>(change: () => Promise<T>) {
  if (changingPairing) {
    throw new Error('Another pairing change is in progress.');
  }
  changingPairing = true;
  try {
    return await change();
  } finally {
    changingPairing = false;
  }
}

export function registerCompanionHandlers() {
  const actions = {
    companion_status: getStatus,
    companion_open: () => shell.openExternal(companionUrl().href),
    companion_pair: () => changePairing(createInvitation),
    companion_test: () =>
      sendAlert({ type: 'test', name: 'Test notification' }),
    companion_disconnect: () =>
      changePairing(async () => {
        const state = readState();

        if (state) {
          await request(state, 'desktop', 'DELETE');
          saveState({ ...state, keys: {} });
        }
      }),
    companion_copy: (code: unknown) => {
      if (
        typeof code === 'string' &&
        /^klpq1\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(
          code,
        )
      ) {
        clipboard.writeText(code);
      }
    },
  };

  for (const [channel, action] of Object.entries(actions)) {
    ipcMain.handle(channel, async (event, arg) => {
      if (
        event.sender !== main.mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        return { error: 'Companion settings are unavailable.' };
      }
      try {
        return { result: await action(arg) };
      } catch (error) {
        return {
          error:
            error instanceof Error
              ? error.message
              : 'The companion request failed.',
        };
      }
    });
  }
}
