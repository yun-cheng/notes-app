import type { ReportKind } from '../domain/reports';
import { askForReport } from '../state/reports';
import { snapshot } from './snapshot';

/** Starts a report about what's on screen now, its picture taken before the form covers it. */
export const reportHere = (kind: ReportKind) => askForReport({ kind, screen: snapshot() });

/** The same from a menu, once it has closed, so the picture is of the page under it. */
export const reportUnder = (kind: ReportKind) => void setTimeout(() => reportHere(kind), 80);
