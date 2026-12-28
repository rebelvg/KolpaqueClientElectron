import { shell, Notification, nativeImage, NativeImage } from 'electron';

import { randomUUID } from 'node:crypto';
import { config } from './settings-file';
import { logger } from './logs';
import { iconPathBalloon } from './main';
import { Channel } from './channel-class';
import { sleep } from './helpers';

export function printNotification(
  title: string,
  content: string,
  channel: Channel | null = null,
  id: string = randomUUID(),
): void {
  logger('info', 'printNotification', title, content);

  const eligible = shouldNotify(channel);

  logger('info', 'notification_eligibility', id, {
    title,
    service: channel?.service.name,
    channel: channel?.name,
    isPinned: channel?.isPinned,
    showNotifications: config.settings.showNotifications,
    showNotificationsOnlyFavorites:
      config.settings.showNotificationsOnlyFavorites,
    eligible,
  });
  if (!eligible) {
    return;
  }

  try {
    printNewNotification(title, content, channel, id);
  } catch (error) {
    logger('warn', 'notification_failed', id, error);
  }
}

export function shouldNotify(channel: Channel | null): boolean {
  return (
    config.settings.showNotifications &&
    (!config.settings.showNotificationsOnlyFavorites ||
      !channel ||
      channel.isPinned)
  );
}

function printNewNotification(
  title: string,
  content: string,
  channel: Channel | null,
  id: string,
): void {
  let icon: string | NativeImage = iconPathBalloon;

  if (channel) {
    const iconBuffer = channel.icon();

    if (iconBuffer) {
      icon = nativeImage.createFromBuffer(iconBuffer);
    }
  }

  const notification = new Notification({
    icon: icon,
    title: title,
    body: content,
    silent: !config.settings.enableNotificationSounds,
  });

  notification.on('show', () => logger('info', 'notification_show', id));
  notification.on('close', () => logger('info', 'notification_close', id));
  notification.on('failed', (_event, error) => {
    logger('warn', 'notification_failed', id, error);
  });
  notification.on('click', () => {
    onBalloonClick(title, content, channel);
  });

  notification.show();

  sleep(30 * 1000).then(() => {
    if (channel && !channel.isPinned) {
      notification.close();
    }
  });
}

async function onBalloonClick(
  title: string,
  content: string,
  channel: Channel | null,
) {
  logger('info', 'balloon_click', title, content);

  if (!config.settings.launchOnBalloonClick) {
    return;
  }

  if (title.includes('Stream is Live')) {
    await channel?.startPlaying();
  }

  if (title.includes('Update Available')) {
    shell.openExternal(content);
  }
}
