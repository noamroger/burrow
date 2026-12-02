import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../App';
import { makeHost } from '../test/fixtures';
import { BackendStatus, hasBackendStatus } from './BackendStatus';

afterEach(() => vi.unstubAllGlobals());

const host = makeHost({
  id: 7,
  upstreams: [
    { url: 'http://10.10.30.11:80', weight: 1 },
    { url: 'http://10.10.30.12:80', weight: 1 },
  ],
});

describe('BackendStatus', () => {
  it('shows a live dot per backend and the requests in flight', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(
          JSON.stringify({
            mode: 'caddy',
            available: true,
            upstreams: [
              {
                url: 'http://10.10.30.11:80',
                address: '10.10.30.11:80',
                state: 'up',
                activeRequests: 2,
                fails: 0,
              },
              {
                url: 'http://10.10.30.12:80',
                address: '10.10.30.12:80',
                state: 'down',
                activeRequests: 0,
                fails: 1,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(
      <QueryClientProvider client={createQueryClient()}>
        <BackendStatus host={host} />
      </QueryClientProvider>,
    );
    await waitFor(
      () => expect(container.querySelectorAll('[data-state]')).toHaveLength(2) as unknown as void,
    );
    await waitFor(() => expect(screen.getByText('2 in flight')).toBeInTheDocument());
    const states = [...container.querySelectorAll('[data-state]')].map((e) =>
      e.getAttribute('data-state'),
    );
    expect(states).toEqual(['up', 'down']);
    expect(
      screen.getAllByText('Failing, gets no traffic · 1 recent failures').length,
    ).toBeGreaterThan(0);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/hosts/7/upstreams');
  });

  it('only applies to load-balanced hosts', () => {
    expect(hasBackendStatus(host)).toBe(true);
    expect(hasBackendStatus(makeHost())).toBe(false);
    expect(hasBackendStatus({ ...host, proxy: { mode: 'direct', reason: 'x' } })).toBe(false);
  });
});
