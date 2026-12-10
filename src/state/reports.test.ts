import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../sync/http', () => ({
  fetchReportsSummary: vi.fn(),
  sendReport: vi.fn(),
}));

import { fetchReportsSummary } from '../sync/http';
import { lookForReports } from './reports';

describe('lookForReports', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('fetches the new account immediately when switching accounts while an earlier request is in flight', async () => {
    let releaseA!: (v: { unread: number }) => void;
    vi.mocked(fetchReportsSummary)
      .mockImplementationOnce(() => new Promise((resolve) => (releaseA = resolve)))
      .mockResolvedValueOnce({ unread: 3 });

    const reqA = lookForReports('acct-a', true);
    const reqB = lookForReports('acct-b', true);
    await reqB;
    releaseA({ unread: 9 });
    await reqA;

    expect(fetchReportsSummary).toHaveBeenCalledTimes(2);
  });
});
