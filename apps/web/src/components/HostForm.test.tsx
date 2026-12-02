import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../api/client';
import { makeHost, zones, ZONE_ID } from '../test/fixtures';
import { accessChanged, HostForm } from './HostForm';

function setup(props: Partial<Parameters<typeof HostForm>[0]> = {}) {
  const onSubmit = vi.fn(async () => {});
  render(<HostForm zones={zones} onSubmit={onSubmit} onCancel={() => {}} {...props} />);
  return { onSubmit, user: userEvent.setup() };
}

describe('HostForm', () => {
  it('previews the public hostname as the user types', async () => {
    const { user } = setup();
    const preview = screen.getByTestId('fqdn-preview');
    expect(preview).toHaveTextContent('https://example.com');

    await user.type(screen.getByLabelText('Subdomain'), 'Jellyfin');
    expect(preview).toHaveTextContent('https://jellyfin.example.com');

    await user.selectOptions(screen.getByLabelText('Domain'), 'homelab.dev');
    expect(preview).toHaveTextContent('https://jellyfin.homelab.dev');

    await user.clear(screen.getByLabelText('Subdomain'));
    await user.type(screen.getByLabelText('Subdomain'), '@');
    expect(preview).toHaveTextContent('https://homelab.dev');
  });

  it('validates with the shared schema and does not submit invalid input', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'bad_name!');
    await user.type(screen.getByLabelText('Service URL'), 'localhost:3000');
    await user.click(screen.getByRole('button', { name: 'Create host' }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/letters, digits and hyphens/i)).toBeInTheDocument();
    expect(screen.getByText(/Use a URL like/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Service URL')).toHaveAttribute('aria-invalid', 'true');
  });

  it('submits a valid host, and a service example fills the URL', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'app');
    await user.click(screen.getByRole('button', { name: 'http://my-container:3000' }));
    await user.click(screen.getByRole('button', { name: 'Create host' }));

    expect(onSubmit).toHaveBeenCalledWith({
      subdomain: 'app',
      zoneId: ZONE_ID,
      service: 'http://my-container:3000',
      upstreams: [{ url: 'http://my-container:3000', weight: 1 }],
      loadBalancing: {
        policy: 'round_robin',
        healthCheck: {
          enabled: false,
          path: '/',
          interval: '5s',
          timeout: '2s',
          expectStatus: null,
        },
      },
      path: '',
      enabled: true,
      options: { noTLSVerify: false, httpHostHeader: '', originServerName: '' },
      access: {
        enabled: false,
        emails: [],
        emailDomains: [],
        sessionDuration: '24h',
        browserRendering: null,
      },
      template: null,
      home: { visible: true, title: '', description: '', icon: '', group: '' },
    });
  });

  it('adds backends with weights, a policy and a health check', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'web');
    await user.type(screen.getByLabelText('Service URL'), 'http://10.10.30.11:80');
    await user.click(screen.getByText('Backends & load balancing'));
    await user.click(screen.getByRole('button', { name: 'Add a backend' }));
    await user.type(screen.getByLabelText('Backend 2'), 'http://10.10.30.12:80');
    await user.click(screen.getByRole('button', { name: 'Add a backend' }));
    await user.type(screen.getByLabelText('Backend 3'), 'http://10.10.30.13:80');
    const weights = screen.getAllByLabelText('Weight');
    expect(weights).toHaveLength(3);
    await user.clear(weights[0]!);
    await user.type(weights[0]!, '3');

    // A weight that is not a number is refused before saving.
    await user.clear(weights[2]!);
    await user.type(weights[2]!, 'x');
    await user.click(screen.getByRole('button', { name: 'Create host' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Use a whole number from 1 to 100.');
    await user.clear(weights[2]!);

    await user.click(screen.getByRole('button', { name: 'Remove backend 3' }));
    await user.selectOptions(screen.getByLabelText('Policy'), 'first');
    expect(screen.queryByLabelText('Weight')).toBeNull(); // weights only matter for round robin
    await user.click(screen.getByLabelText('Health check'));
    await user.clear(screen.getByLabelText('Path to check'));
    await user.type(screen.getByLabelText('Path to check'), '/healthz');
    await user.type(screen.getByLabelText(/Expected status/), '200');
    await user.click(screen.getByRole('button', { name: 'Create host' }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'http://10.10.30.11:80',
        upstreams: [
          { url: 'http://10.10.30.11:80', weight: 3 },
          { url: 'http://10.10.30.12:80', weight: 1 },
        ],
        loadBalancing: {
          policy: 'first',
          healthCheck: {
            enabled: true,
            path: '/healthz',
            interval: '5s',
            timeout: '2s',
            expectStatus: 200,
          },
        },
      }),
    );
  });

  it('keeps the backends of an existing host and says when it is published directly', () => {
    setup({
      host: makeHost({
        upstreams: [
          { url: 'http://192.168.1.20:5000', weight: 1 },
          { url: 'http://192.168.1.21:5000', weight: 2 },
        ],
        proxy: { mode: 'direct', reason: 'The connector runs elsewhere.' },
      }),
    });
    expect(screen.getByLabelText('Backend 2')).toHaveValue('http://192.168.1.21:5000');
    expect(
      screen.getByText(/This host is published directly: The connector runs elsewhere./),
    ).toBeInTheDocument();
  });

  it('sets up an SSH host with a browser terminal and shows the client command', async () => {
    const { user, onSubmit } = setup();
    await user.selectOptions(screen.getByLabelText(/Start from a template/), 'ssh');
    expect(screen.getByLabelText('Service URL')).toHaveValue('ssh://192.168.1.10:22');
    expect(screen.getByTestId('client-command')).toHaveTextContent(
      'cloudflared access ssh --hostname %h',
    );
    expect(screen.getByLabelText('Open in the browser')).toHaveValue('ssh');
    await user.type(screen.getByLabelText('Allowed emails'), 'me@example.com');
    await user.click(screen.getByRole('button', { name: 'Create host' }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'ssh://192.168.1.10:22',
        access: expect.objectContaining({ enabled: true, browserRendering: 'ssh' }),
      }),
    );
  });

  it('sets the homepage tile, and keeps an existing one open', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'media');
    await user.type(screen.getByLabelText('Service URL'), 'http://jf:8096');
    await user.click(screen.getByText('Homepage'));
    await user.type(screen.getByLabelText(/^Name/), 'Movies');
    await user.type(screen.getByLabelText(/^Section/), 'Media');
    await user.type(screen.getByLabelText(/^Icon/), 'jellyfin');
    await user.click(screen.getByRole('button', { name: 'Create host' }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        home: { visible: true, title: 'Movies', description: '', icon: 'jellyfin', group: 'Media' },
      }),
    );
  });

  it('makes a temporary host that expires after the chosen duration', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'demo');
    await user.type(screen.getByLabelText('Service URL'), 'http://10.0.0.1:3000');
    await user.selectOptions(screen.getByLabelText('Remove automatically'), '120');
    const before = Date.now();
    await user.click(screen.getByRole('button', { name: 'Create host' }));
    const input = (onSubmit.mock.calls[0] as unknown as [{ expiresAt: string }])[0];
    const delta = Date.parse(input.expiresAt) - before;
    expect(delta).toBeGreaterThan(119 * 60_000);
    expect(delta).toBeLessThan(121 * 60_000);
  });

  it('prefills the service and options from a template, keeping a typed address', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Service URL'), 'http://192.168.1.2');
    await user.selectOptions(screen.getByLabelText(/Start from a template/), 'proxmox');

    expect(screen.getByLabelText('Subdomain')).toHaveValue('proxmox');
    expect(screen.getByLabelText('Service URL')).toHaveValue('https://192.168.1.2:8006');
    expect(screen.getByTestId('template-notes')).toHaveTextContent(/self-signed/);

    await user.click(screen.getByRole('button', { name: 'Create host' }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'https://192.168.1.2:8006',
        options: { noTLSVerify: true, httpHostHeader: '', originServerName: '' },
        template: 'proxmox',
      }),
    );
  });

  it('protects a host with Cloudflare Access: emails, domains and session length', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'nas');
    await user.type(screen.getByLabelText('Service URL'), 'http://192.168.1.20:5000');
    expect(screen.queryByLabelText('Allowed emails')).not.toBeInTheDocument();

    await user.click(screen.getByLabelText(/Require sign-in/));
    await user.click(screen.getByRole('button', { name: 'Create host' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/at least one allowed email/i)).toBeInTheDocument();

    await user.type(
      screen.getByLabelText('Allowed emails'),
      'me@example.com{enter}Friend@Example.net',
    );
    await user.type(screen.getByLabelText('Allowed email domains'), '@family.example');
    await user.selectOptions(screen.getByLabelText('Stay signed in for'), '1 week');
    expect(screen.getByText('Changes take about a minute')).toBeInTheDocument();
    expect(screen.getByText(/every path of nas\.example\.com/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create host' }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        access: {
          enabled: true,
          emails: ['me@example.com', 'Friend@Example.net'],
          emailDomains: ['@family.example'],
          sessionDuration: '168h',
          browserRendering: null,
        },
      }),
    );
  });

  it('shows an invalid email on the emails field', async () => {
    const { user, onSubmit } = setup();
    await user.type(screen.getByLabelText('Subdomain'), 'nas');
    await user.type(screen.getByLabelText('Service URL'), 'http://nas:5000');
    await user.click(screen.getByLabelText(/Require sign-in/));
    await user.type(screen.getByLabelText('Allowed emails'), 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Create host' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Allowed emails')).toHaveAttribute('aria-invalid', 'true');
  });

  it('loads the protection of an existing host', () => {
    setup({
      host: makeHost({
        access: {
          enabled: true,
          emails: ['me@example.com'],
          emailDomains: [],
          sessionDuration: '6h',
          browserRendering: null,
        },
      }),
    });
    expect(screen.getByLabelText('Allowed emails')).toHaveValue('me@example.com');
    expect(screen.getByLabelText('Stay signed in for')).toHaveValue('6h');
  });

  it('explains Access conflicts returned by the API', async () => {
    const onSubmit = vi.fn(async () => {
      throw new ApiRequestError(409, 'ACCESS_CONFLICT', 'covered by "My NAS"');
    });
    const user = userEvent.setup();
    render(<HostForm zones={zones} host={makeHost()} onSubmit={onSubmit} onCancel={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      await screen.findByText('nas.example.com is already protected by another Access application'),
    ).toBeInTheDocument();
  });

  it('explains DNS conflicts returned by the API', async () => {
    const onSubmit = vi.fn(async () => {
      throw new ApiRequestError(409, 'DNS_CONFLICT', 'A CNAME record already exists');
    });
    const user = userEvent.setup();
    render(<HostForm zones={zones} host={makeHost()} onSubmit={onSubmit} onCancel={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText('nas.example.com already has a DNS record')).toBeInTheDocument();
    expect(screen.getByText(/was not created by Burrow/)).toBeInTheDocument();
  });
});

describe('accessChanged', () => {
  const on = {
    enabled: true,
    emails: ['me@example.com'],
    emailDomains: [],
    sessionDuration: '24h',
    browserRendering: null,
  } as const;
  const priv = makeHost({ access: { ...on, emails: [...on.emails], emailDomains: [] } });
  const pub = makeHost();

  it('is true for a new private host, false for a new public one', () => {
    expect(accessChanged(undefined, priv)).toBe(true);
    expect(accessChanged(undefined, pub)).toBe(false);
  });

  it('is true when protection is turned on, off, or its rules change', () => {
    expect(accessChanged(pub, priv)).toBe(true);
    expect(accessChanged(priv, pub)).toBe(true);
    expect(
      accessChanged(
        priv,
        makeHost({ access: { ...on, emails: ['friend@example.net'], emailDomains: [] } }),
      ),
    ).toBe(true);
    expect(
      accessChanged(
        priv,
        makeHost({
          access: { ...on, emails: [...on.emails], emailDomains: [], sessionDuration: '6h' },
        }),
      ),
    ).toBe(true);
  });

  it('is false when only unrelated settings change', () => {
    expect(accessChanged(priv, { ...priv, service: 'http://other:80' })).toBe(false);
    expect(accessChanged(pub, { ...pub, service: 'http://other:80' })).toBe(false);
  });
});
