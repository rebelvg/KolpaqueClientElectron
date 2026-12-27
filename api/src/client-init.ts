import { init as checkInit } from './channel-check';
import { init as infoInit } from './channel-info';
import { init as importInit } from './channel-import';
import { init as versionInit } from './version-check';
import { init as logsInit, logger } from './logs';
import { init as socketInit } from './socket-client';
import { init as clientsInit } from './api-clients';
import {
  startCompanionAlertSync,
  startCompanionChannelSync,
  startCompanionLiveSync,
} from './companion';
import { addCompanionChannel, config } from './settings-file';

export async function init(): Promise<void> {
  logger('info', 'init_start');

  logsInit();

  socketInit();

  await clientsInit();

  startCompanionAlertSync();
  await checkInit();
  startCompanionChannelSync(addCompanionChannel);
  startCompanionLiveSync(() => config.find({ isLive: true }).channels);
  await infoInit();

  await importInit();
  await versionInit();

  logger('info', 'init_done');
}
