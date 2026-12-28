import axios from 'axios';
import { app, clipboard, ipcMain, safeStorage, shell } from 'electron';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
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

function readLocalFile<T>(file: string): T | undefined {
  if (!existsSync(file)) {
    return;
  }
  const { encrypted, data } = JSON.parse(readFileSync(file, 'utf8'));
  const state = encrypted
    ? safeStorage.decryptString(Buffer.from(data, 'base64'))
    : data;

  return JSON.parse(state);
}

function saveLocalFile(file: string, value: unknown) {
  const temp = `${file}.tmp`;
  const json = JSON.stringify(value);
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

function readState() {
  return readLocalFile<LocalState>(statePath());
}

function saveState(state: LocalState) {
  saveLocalFile(statePath(), state);
}

class RelayRequestError extends Error {
  constructor(
    message: string,
    public readonly endpoint: string,
    public readonly status?: number,
    public readonly code?: string,
    public readonly retryAfter?: number,
  ) {
    super(message);
  }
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
      const retryAfter = Number(error.response?.headers['retry-after']);

      throw new RelayRequestError(
        error.response?.data?.error || 'The companion relay is unavailable.',
        endpoint,
        error.response?.status,
        error.code,
        Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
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

function channelRequestKey(key: string, pairingId: string) {
  // Existing phones have a decrypt-only pairing key. Give them a separate
  // derived key for channel requests, wrapped with the original pairing key.
  return createHmac('sha256', Buffer.from(key, 'base64url'))
    .update(`1:channel-request-key:${pairingId}`)
    .digest('base64url');
}

interface ChannelRequest {
  id: string;
  iv: string;
  ciphertext: string;
}

type ChannelRequestOutcome = 'added' | 'already_present' | 'invalid';

function readChannelRequest(
  request: ChannelRequest,
  key: string,
  pairingId: string,
) {
  try {
    const bytes = Buffer.from(request.ciphertext, 'base64url');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'base64url'),
      Buffer.from(request.iv, 'base64url'),
    );

    decipher.setAAD(
      Buffer.from(`1:channel-request:${pairingId}:${request.id}`),
    );
    decipher.setAuthTag(bytes.subarray(-16));

    const value = Buffer.concat([
      decipher.update(bytes.subarray(0, -16)),
      decipher.final(),
    ]).toString('utf8');
    const url = new URL(value);

    if (
      url.hostname &&
      ['http:', 'https:', 'rtmp:', 'rtmps:'].includes(url.protocol) &&
      url.href.length <= 2048
    ) {
      return url.href;
    }
  } catch {
    // Invalid or unauthentic requests cannot modify the channel list.
  }
}

export function startCompanionChannelSync(
  addChannel: (url: string) => ChannelRequestOutcome,
) {
  async function checkRequests() {
    const state = readState();

    if (!state || !Object.keys(state.keys).length || changingPairing) {
      return;
    }

    const { pairingId, requests } = await request<{
      pairingId: string | null;
      requests: ChannelRequest[];
    }>(state, 'desktop/channel-requests');
    const key = pairingId && state.keys[pairingId];

    if (!pairingId || !key || !Array.isArray(requests)) {
      return;
    }

    const requestKey = channelRequestKey(key, pairingId);

    for (const item of requests) {
      if (changingPairing || readState()?.keys[pairingId] !== key) {
        return;
      }
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          item.id,
        )
      ) {
        continue;
      }

      const url = readChannelRequest(item, requestKey, pairingId);
      const outcome = url ? addChannel(url) : 'invalid';

      logger('info', 'companion_channel_request', item.id, outcome);
      await request(state, `desktop/channel-requests/${item.id}`, 'PUT', {
        pairingId,
        outcome,
      });
    }
  }

  function tick() {
    let delay = 10_000;

    void checkRequests()
      .catch((error) => {
        delay = 30_000;
        if (!(error instanceof RelayRequestError && error.status === 404)) {
          logger('warn', 'companion_channel_sync_failed', error);
        }
      })
      .finally(() => setTimeout(tick, delay).unref());
  }

  tick();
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

type LiveAlert = {
  type: 'live';
  name: string;
  pinned: boolean;
  desktopEligible: boolean;
};
type Alert = LiveAlert | { type: 'test'; name: string };

interface QueuedAlert extends LiveAlert {
  id: string;
  time: number;
  pairingIds: string[];
  attempts: number;
  retryAt: number;
}

const alertLifetime = 15 * 60 * 1000;

function queuePath() {
  return join(app.getPath('userData'), 'companion-alert-queue.json');
}

function readQueue() {
  return readLocalFile<QueuedAlert[]>(queuePath()) ?? [];
}

function saveQueue(queue: QueuedAlert[]) {
  saveLocalFile(queuePath(), queue);
}

function updateQueuedAlert(id: string, next?: QueuedAlert) {
  const queue = readQueue();
  const index = queue.findIndex((alert) => alert.id === id);

  if (index !== -1) {
    queue.splice(index, 1, ...(next ? [next] : []));
    saveQueue(queue);
  }
}

function eligibleForAlert(alert: LiveAlert, mode: RelayStatus['alertMode']) {
  return (
    mode === 'all' ||
    (mode === 'pinned' && alert.pinned) ||
    (mode === 'desktop' && alert.desktopEligible)
  );
}

async function sendEvent(
  state: LocalState,
  pairingId: string,
  key: string,
  alert: Alert,
  id: string,
  time: number,
) {
  const payload = JSON.stringify({
    type: alert.type,
    name: channelName(alert.name),
    time,
  });

  await request(state, 'events', 'POST', {
    id,
    pairingId,
    ...encrypt(key, payload, `1:${pairingId}:${id}`),
  });
}

async function sendTestAlert() {
  const state = readState();

  if (!state || Object.keys(state.keys).length === 0) {
    throw new Error('Pair a phone first.');
  }

  const { activeId, subscribed } = await request<RelayStatus>(state, 'desktop');
  const key = activeId && state.keys[activeId];

  if (!activeId || !key || !subscribed) {
    throw new Error('Enable notifications on the paired phone first.');
  }

  const id = randomUUID();

  try {
    await sendEvent(
      state,
      activeId,
      key,
      { type: 'test', name: 'Test notification' },
      id,
      Date.now(),
    );
    logger('info', 'companion_push_accepted', id, 'test');
  } catch (error) {
    logger('warn', 'companion_push_failed', id, 'test', error);
    throw error;
  }
}

async function deliverQueuedAlert(alert: QueuedAlert) {
  const state = readState();

  if (!state || !alert.pairingIds.some((id) => state.keys[id])) {
    return 'pairing_removed';
  }

  const {
    activeId,
    subscribed,
    alertMode = 'desktop',
  } = await request<RelayStatus>(state, 'desktop');
  const key = activeId && state.keys[activeId];

  if (!activeId || !key || !alert.pairingIds.includes(activeId)) {
    return 'pairing_changed';
  }
  if (!subscribed) {
    return 'phone_not_subscribed';
  }
  if (!eligibleForAlert(alert, alertMode)) {
    return `filtered_${alertMode}`;
  }

  // Bind the event to this pairing before the first send, including retries
  // after a desktop restart or a timeout with an ambiguous outcome.
  alert.pairingIds = [activeId];
  updateQueuedAlert(alert.id, alert);
  await sendEvent(state, activeId, key, alert, alert.id, alert.time);

  return 'accepted';
}

let flushingAlerts = false;
let alertRetryAfter = 0;

async function flushAlerts() {
  if (flushingAlerts || Date.now() < alertRetryAfter) {
    return;
  }
  flushingAlerts = true;

  try {
    for (const alert of readQueue()) {
      const now = Date.now();

      if (now - alert.time >= alertLifetime) {
        updateQueuedAlert(alert.id);
        logger(
          'warn',
          'companion_push_expired',
          alert.id,
          alert.name,
          alert.attempts,
        );
        continue;
      }
      if (now < alert.retryAt) {
        continue;
      }

      const attempt = alert.attempts + 1;

      try {
        const outcome = await deliverQueuedAlert(alert);

        updateQueuedAlert(alert.id);
        logger(
          'info',
          `companion_push_${outcome}`,
          alert.id,
          alert.name,
          attempt,
        );
      } catch (error) {
        const endpoint =
          error instanceof RelayRequestError ? error.endpoint : undefined;
        const status =
          error instanceof RelayRequestError ? error.status : undefined;
        const code =
          error instanceof RelayRequestError ? error.code : undefined;
        const retryable =
          status === undefined ||
          status === 408 ||
          status === 429 ||
          status >= 500;
        const message =
          error instanceof Error ? error.message : 'Unknown error';

        logger(
          'warn',
          'companion_push_failed',
          alert.id,
          alert.name,
          attempt,
          endpoint,
          status,
          code,
          message,
        );

        if (!retryable) {
          updateQueuedAlert(alert.id);
          continue;
        }

        const delay = Math.min(
          alertLifetime,
          Math.max(
            Math.min(60_000, 5000 * 2 ** (attempt - 1)),
            error instanceof RelayRequestError ? (error.retryAfter ?? 0) : 0,
          ),
        );

        alert.attempts = attempt;
        alert.retryAt = Date.now() + delay;
        updateQueuedAlert(alert.id, alert);
        alertRetryAfter = alert.retryAt;
        logger(
          'info',
          'companion_push_retry',
          alert.id,
          alert.name,
          attempt,
          delay,
        );
        break;
      }
    }
  } catch (error) {
    logger('warn', 'companion_push_queue_failed', error);
  } finally {
    flushingAlerts = false;
  }
}

export function publishLiveAlert(
  id: string,
  name: string,
  pinned: boolean,
  desktopEligible: boolean,
) {
  try {
    const state = readState();
    const pairingIds = Object.keys(state?.keys ?? {});

    if (!pairingIds.length) {
      return;
    }

    const alert: QueuedAlert = {
      type: 'live',
      name: channelName(name),
      pinned,
      desktopEligible,
      id,
      time: Date.now(),
      pairingIds,
      attempts: 0,
      retryAt: 0,
    };

    saveQueue([...readQueue(), alert]);
    logger('info', 'companion_push_queued', alert.id, alert.name);
    void flushAlerts();
  } catch (error) {
    logger('warn', 'companion_push_queue_failed', id, name, error);
  }
}

export function startCompanionAlertSync() {
  void flushAlerts();
  setInterval(() => void flushAlerts(), 5000).unref();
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

    if (!activeId || !key || alertMode === undefined) {
      retryAfter = Date.now() + 30_000;

      return;
    }

    await request(state, 'live', 'PUT', {
      pairingId: activeId,
      ...encrypt(key, payload, `1:live:${activeId}`),
      channelRequestKey: encrypt(
        key,
        channelRequestKey(key, activeId),
        `1:channel-key:${activeId}`,
      ),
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
    companion_test: sendTestAlert,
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
