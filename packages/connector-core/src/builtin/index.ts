import type { ConnectorModule } from '../types.js';
import { createFileLocalConnector } from './file-local.js';
import { createScheduleIcsConnector } from './schedule-ics.js';
import { createCampusConnector, type CampusConnectorOptions } from './campus-adapter.js';

export interface BuiltinConnectorsOptions {
  allowedRoots?: string[];
  fileAllowedRoots?: string[];
  scheduleAllowedHosts?: string[];
  campus?: {
    treehole?: Partial<CampusConnectorOptions>;
    pkuknow?: Partial<CampusConnectorOptions>;
    homeworkEmail?: Partial<CampusConnectorOptions>;
    homework_email?: Partial<CampusConnectorOptions>;
  };
}

export function createBuiltinConnectors(opts: BuiltinConnectorsOptions = {}): ConnectorModule[] {
  const campus = opts.campus ?? {};
  return [
    createFileLocalConnector({ allowedRoots: opts.fileAllowedRoots ?? opts.allowedRoots }),
    createScheduleIcsConnector({ allowedHosts: opts.scheduleAllowedHosts }),
    createCampusConnector({
      platform: 'treehole',
      ...(campus.treehole ?? {}),
    }),
    createCampusConnector({
      platform: 'pkuknow',
      ...(campus.pkuknow ?? {}),
    }),
    createCampusConnector({
      platform: 'homework_email',
      ...(campus.homework_email ?? campus.homeworkEmail ?? {}),
    }),
  ];
}

export { createFileLocalConnector } from './file-local.js';
export type { FileLocalConnectorOptions } from './file-local.js';
export {
  createScheduleIcsConnector,
  parseIcsCalendar,
  parseCsvSchedule,
  parseSchedule,
  parseWeekdayNumber,
} from './schedule-ics.js';
export type { IcsParseOptions, ParseScheduleInput } from './schedule-ics.js';
export { createCampusConnector } from './campus-adapter.js';
export type { CampusConnectorOptions, CampusPlatform } from './campus-adapter.js';
