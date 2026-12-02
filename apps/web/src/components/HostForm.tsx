/**
 * Create / edit form for a proxy host.
 *
 * Validation uses the same zod schema as the server (`proxyHostInputSchema`),
 * so the user sees the server's rules before submitting. API errors are shown
 * at the top of the form; DNS_CONFLICT gets a dedicated explanation.
 */
import { useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  ACCESS_SESSION_DURATIONS,
  buildHostname,
  clientCommand,
  findTemplate,
  isNonHttpService,
  serviceProtocol,
  proxyHostInputSchema,
  SERVICE_TEMPLATES,
  TEMPLATE_CATEGORIES,
  TEMPORARY_DURATIONS,
  DEFAULT_HOST_HOME,
  DEFAULT_LOAD_BALANCING,
  LB_POLICIES,
  MAX_UPSTREAMS,
  templateServiceUrl,
  type AccessSessionDuration,
  type LbPolicy,
  type ServiceTemplate,
  type ProxyHost,
  type ProxyHostInput,
  type TunnelSummary,
  type Zone,
} from '@burrow/shared';
import { isApiError } from '../api/client';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { errorMessage } from '../lib/errors';
import { formatMinutes, formatRelative } from '../lib/format';
import { fieldErrors } from '../lib/zod';
import { Icon } from './Icon';
import { Alert } from './ui/Alert';
import { Button, IconButton } from './ui/Button';
import { Checkbox, describedBy, Field, Input, Select, Textarea } from './ui/Field';

export interface HostFormValues {
  subdomain: string;
  /** Burrow tunnel id as a string; '' keeps the current (or default) tunnel. */
  tunnelId: string;
  zoneId: string;
  /** First backend. */
  service: string;
  /** Weight of the first backend, as typed. */
  serviceWeight: string;
  /** Backends after the first one. */
  backends: Array<{ url: string; weight: string }>;
  lbPolicy: LbPolicy;
  hcEnabled: boolean;
  hcPath: string;
  hcInterval: string;
  hcTimeout: string;
  /** '' for any 2xx. */
  hcExpectStatus: string;
  path: string;
  enabled: boolean;
  noTLSVerify: boolean;
  httpHostHeader: string;
  originServerName: string;
  /** Cloudflare Access: require sign-in. */
  accessEnabled: boolean;
  /** Free text, one email per line (commas and spaces also work). */
  accessEmails: string;
  accessEmailDomains: string;
  accessSessionDuration: AccessSessionDuration;
  /** Browser-rendered terminal for SSH / VNC hosts; '' for none. */
  browserRendering: '' | 'ssh' | 'vnc';
  /** Template id, '' for none. */
  template: string;
  /**
   * Temporary host: '' keeps the current expiry (none for a new host),
   * 'never' makes it permanent, a number of minutes sets a new expiry.
   */
  expiresIn: string;
  /** Homepage tile. */
  homeVisible: boolean;
  homeTitle: string;
  homeDescription: string;
  /** '' (automatic), a Dashboard Icons name, an image URL or an uploaded data URL. */
  homeIcon: string;
  homeGroup: string;
}

/** Split a free-text list on new lines, commas, semicolons and spaces. */
export function splitList(value: string): string[] {
  return value
    .split(/[\s,;]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export const SERVICE_EXAMPLES = [
  { url: 'http://192.168.1.20:8080', label: 'host.serviceExampleLan' },
  { url: 'http://my-container:3000', label: 'host.serviceExampleDocker' },
  { url: 'http://100.64.0.10', label: 'host.serviceExampleTailscale' },
] as const;

export function initialValues(host: ProxyHost | undefined, zones: Zone[]): HostFormValues {
  if (host) {
    return {
      subdomain: host.subdomain,
      tunnelId: host.tunnelId !== null ? String(host.tunnelId) : '',
      zoneId: host.zoneId,
      service: host.service,
      ...backendValues(host),
      path: host.path,
      enabled: host.enabled,
      noTLSVerify: host.options.noTLSVerify,
      httpHostHeader: host.options.httpHostHeader,
      originServerName: host.options.originServerName,
      accessEnabled: host.access.enabled,
      accessEmails: host.access.emails.join('\n'),
      accessEmailDomains: host.access.emailDomains.join('\n'),
      accessSessionDuration: host.access.sessionDuration,
      browserRendering: host.access.browserRendering ?? '',
      template: host.template ?? '',
      expiresIn: '',
      homeVisible: host.home.visible,
      homeTitle: host.home.title,
      homeDescription: host.home.description,
      homeIcon: host.home.icon,
      homeGroup: host.home.group,
    };
  }
  return {
    subdomain: '',
    tunnelId: '',
    zoneId: zones[0]?.id ?? '',
    service: '',
    ...backendValues(undefined),
    path: '',
    enabled: true,
    noTLSVerify: false,
    httpHostHeader: '',
    originServerName: '',
    accessEnabled: false,
    accessEmails: '',
    accessEmailDomains: '',
    accessSessionDuration: '24h',
    browserRendering: '',
    template: '',
    expiresIn: '',
    homeVisible: DEFAULT_HOST_HOME.visible,
    homeTitle: '',
    homeDescription: '',
    homeIcon: '',
    homeGroup: '',
  };
}

/** Backends and load balancing fields of the form. */
function backendValues(host: ProxyHost | undefined) {
  const lb = host?.loadBalancing ?? DEFAULT_LOAD_BALANCING;
  return {
    serviceWeight: String(host?.upstreams[0]?.weight ?? 1),
    backends: (host?.upstreams ?? [])
      .slice(1)
      .map((u) => ({ url: u.url, weight: String(u.weight) })),
    lbPolicy: lb.policy,
    hcEnabled: lb.healthCheck.enabled,
    hcPath: lb.healthCheck.path,
    hcInterval: lb.healthCheck.interval,
    hcTimeout: lb.healthCheck.timeout,
    hcExpectStatus: lb.healthCheck.expectStatus !== null ? String(lb.healthCheck.expectStatus) : '',
  };
}

/** True for services the load balancer can handle (and for an empty field, still to be typed). */
export function isLoadBalanceable(service: string): boolean {
  const v = service.trim();
  return v === '' || /^https?:\/\//i.test(v);
}

/** A typed weight: empty means 1; anything else must be a whole number (the schema checks the range). */
function parseWeight(value: string): number {
  const v = value.trim();
  return v === '' ? 1 : /^\d+$/.test(v) ? Number(v) : NaN;
}

/**
 * Apply a template: the service URL and origin options are replaced, the
 * subdomain is only filled when empty. An address the user already typed
 * (host or IP) is kept.
 */
export function applyTemplate(values: HostFormValues, template: ServiceTemplate): HostFormValues {
  const typed = /^[a-z+]+:\/\/([^/:]+)/i.exec(values.service.trim())?.[1];
  return {
    ...values,
    template: template.id,
    subdomain: values.subdomain.trim() ? values.subdomain : template.subdomain,
    service: templateServiceUrl(template, typed ?? template.container),
    noTLSVerify: template.options.noTLSVerify,
    httpHostHeader: template.options.httpHostHeader,
    originServerName: template.options.originServerName,
    browserRendering: template.browserRendering ?? '',
    accessEnabled: template.browserRendering ? true : values.accessEnabled,
  };
}

export function toInput(values: HostFormValues): ProxyHostInput {
  return {
    subdomain: values.subdomain,
    ...(values.tunnelId ? { tunnelId: Number(values.tunnelId) } : {}),
    zoneId: values.zoneId,
    service: values.service,
    ...(/^https?:\/\//i.test(values.service.trim())
      ? {
          upstreams: [
            { url: values.service, weight: parseWeight(values.serviceWeight) },
            ...values.backends.map((b) => ({ url: b.url, weight: parseWeight(b.weight) })),
          ],
          loadBalancing: {
            policy: values.lbPolicy,
            healthCheck: {
              enabled: values.hcEnabled,
              path: values.hcPath,
              interval: values.hcInterval,
              timeout: values.hcTimeout,
              expectStatus: values.hcExpectStatus.trim()
                ? Number(values.hcExpectStatus.trim())
                : null,
            },
          },
        }
      : {}),
    path: values.path,
    enabled: values.enabled,
    options: {
      noTLSVerify: values.noTLSVerify,
      httpHostHeader: values.httpHostHeader,
      originServerName: values.originServerName,
    },
    access: {
      enabled: values.accessEnabled,
      emails: splitList(values.accessEmails),
      emailDomains: splitList(values.accessEmailDomains),
      sessionDuration: values.accessSessionDuration,
      browserRendering:
        values.accessEnabled && values.browserRendering ? values.browserRendering : null,
    },
    template: values.template || null,
    home: {
      visible: values.homeVisible,
      title: values.homeTitle,
      description: values.homeDescription,
      icon: values.homeIcon,
      group: values.homeGroup,
    },
    ...(values.expiresIn === 'never'
      ? { expiresAt: null }
      : values.expiresIn
        ? { expiresAt: new Date(Date.now() + Number(values.expiresIn) * 60_000).toISOString() }
        : {}),
  };
}

/** True when saving this input changes the host's Cloudflare Access protection. */
export function accessChanged(before: ProxyHost | undefined, after: ProxyHost): boolean {
  const a = after.access;
  if (!before) return a.enabled;
  const b = before.access;
  if (!a.enabled && !b.enabled) return false;
  const same = (x: string[], y: string[]) =>
    x.length === y.length && [...x].sort().every((v, i) => v === [...y].sort()[i]);
  return (
    a.enabled !== b.enabled ||
    a.sessionDuration !== b.sessionDuration ||
    !same(a.emails, b.emails) ||
    !same(a.emailDomains, b.emailDomains) ||
    after.hostname !== before.hostname
  );
}

/** First error under a key prefix (`access.emails.2` → shown on the emails field). */
function errorUnder(errors: Record<string, string>, prefix: string): string | undefined {
  const key = Object.keys(errors).find((k) => k === prefix || k.startsWith(`${prefix}.`));
  return key ? errors[key] : undefined;
}

/** Field errors for the form, keyed like the zod paths (`options.httpHostHeader`). */
export function validateHost(values: HostFormValues): Record<string, string> {
  const result = proxyHostInputSchema.safeParse(toInput(values));
  if (result.success) return {};
  const errors = fieldErrors(result.error);
  // The schema's zoneId message is a regex failure: make it human.
  if (errors.zoneId) errors.zoneId = t('host.zoneRequired');
  if (errors.subdomain && values.subdomain.trim() === '')
    errors.subdomain = t('host.subdomainRequired');
  if (errors.service && values.service.trim() === '') errors.service = t('host.serviceRequired');
  // The first backend is the service field.
  if (!errors.service && errors['upstreams.0.url']) errors.service = errors['upstreams.0.url'];
  for (const key of Object.keys(errors)) {
    if (/^upstreams\.\d+\.weight$/.test(key)) errors[key] = t('host.lb.weightInvalid');
  }
  return errors;
}

export interface HostFormProps {
  host?: ProxyHost;
  /** Zones the host can be published in (enabled zones). */
  zones: Zone[];
  /** Tunnels to choose from. The picker is shown only when there are several. */
  tunnels?: TunnelSummary[];
  onSubmit: (input: ProxyHostInput) => Promise<unknown>;
  onCancel: () => void;
}

export function HostForm({ host, zones, tunnels = [], onSubmit, onCancel }: HostFormProps) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const [values, setValues] = useState(() => initialValues(host, zones));
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<unknown>(null);

  // Editing a host whose zone was disabled since: keep it selectable.
  const zoneOptions = useMemo(() => {
    if (!host || zones.some((z) => z.id === host.zoneId)) return zones;
    return [...zones, { id: host.zoneId, name: host.zoneName, enabled: false, hostCount: 0 }];
  }, [host, zones]);

  const zone = zoneOptions.find((z) => z.id === values.zoneId);
  const errors = submitted ? validateHost(values) : {};
  const fqdn = zone ? buildHostname(values.subdomain || '', zone.name) : '';

  const set = <K extends keyof HostFormValues>(key: K, value: HostFormValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (Object.keys(validateHost(values)).length > 0) return;
    setSubmitting(true);
    try {
      await onSubmit(toInput(values));
    } catch (error) {
      setServerError(error);
    } finally {
      setSubmitting(false);
    }
  }

  const advancedSet =
    values.noTLSVerify || values.httpHostHeader !== '' || values.originServerName !== '';

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-5">
      {serverError ? <ServerError error={serverError} hostname={fqdn} /> : null}

      <TemplatePicker
        id={id('template')}
        value={values.template}
        onChange={(templateId) => {
          const template = findTemplate(templateId);
          setValues((v) => (template ? applyTemplate(v, template) : { ...v, template: '' }));
        }}
      />

      <fieldset className="space-y-2">
        <legend className="mb-1.5 text-sm font-medium text-fg">{t('host.publicHostname')}</legend>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-start">
          <div>
            <label htmlFor={id('subdomain')} className="sr-only">
              {t('host.subdomain')}
            </label>
            <Input
              id={id('subdomain')}
              value={values.subdomain}
              onChange={(e) => set('subdomain', e.target.value)}
              placeholder={t('host.subdomainPlaceholder')}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={!!errors.subdomain}
              aria-describedby={describedBy(id('subdomain'), { error: errors.subdomain })}
            />
            {errors.subdomain ? (
              <p
                id={`${id('subdomain')}-error`}
                className="mt-1.5 text-xs font-medium text-danger"
                role="alert"
              >
                {errors.subdomain}
              </p>
            ) : null}
          </div>
          <span className="hidden h-10 items-center text-lg text-fg-muted sm:flex" aria-hidden>
            .
          </span>
          <div>
            <label htmlFor={id('zone')} className="sr-only">
              {t('host.zone')}
            </label>
            <Select
              id={id('zone')}
              value={values.zoneId}
              onChange={(e) => set('zoneId', e.target.value)}
              aria-invalid={!!errors.zoneId}
              aria-describedby={describedBy(id('zone'), { error: errors.zoneId })}
            >
              {zoneOptions.length === 0 ? <option value="">{t('host.noZones')}</option> : null}
              {zoneOptions.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </Select>
            {errors.zoneId ? (
              <p
                id={`${id('zone')}-error`}
                className="mt-1.5 text-xs font-medium text-danger"
                role="alert"
              >
                {errors.zoneId}
              </p>
            ) : null}
          </div>
        </div>
        <p
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted"
          aria-live="polite"
        >
          <span>{t('host.fqdnPreview')}</span>
          <code
            data-testid="fqdn-preview"
            className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[13px] text-fg"
          >
            https://{fqdn || '…'}
            {values.path ? (
              <span className="text-fg-muted">{values.path.replace(/^\^/, '')}</span>
            ) : null}
          </code>
        </p>
        <p className="text-xs text-fg-muted">{t('host.subdomainHint')}</p>
      </fieldset>

      <Field
        id={id('service')}
        label={t('host.service')}
        error={errors.service}
        hint={
          <span className="flex flex-wrap items-center gap-1.5">
            <span>{t('host.serviceExamples')}</span>
            {SERVICE_EXAMPLES.map((ex) => (
              <button
                key={ex.url}
                type="button"
                onClick={() => set('service', ex.url)}
                className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg hover:border-accent"
                title={t(ex.label)}
              >
                {ex.url}
              </button>
            ))}
          </span>
        }
      >
        <Input
          id={id('service')}
          value={values.service}
          onChange={(e) => set('service', e.target.value)}
          placeholder="http://192.168.1.20:8080"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="font-mono"
          aria-invalid={!!errors.service}
          aria-describedby={describedBy(id('service'), { hint: true, error: errors.service })}
        />
      </Field>

      {isNonHttpService(values.service) ? (
        <NonHttpHelp hostname={fqdn || 'host.example.com'} service={values.service} />
      ) : null}

      {isLoadBalanceable(values.service) ? (
        <LoadBalancingSection
          id={id}
          values={values}
          setValues={setValues}
          errors={errors}
          directReason={host?.proxy.mode === 'direct' ? host.proxy.reason : null}
        />
      ) : null}

      {tunnels.length > 1 ? (
        <Field id={id('tunnel')} label={t('host.tunnel')} hint={t('host.tunnelHint')}>
          <Select
            id={id('tunnel')}
            value={values.tunnelId || String(tunnels.find((x) => x.isDefault)?.id ?? '')}
            onChange={(e) => set('tunnelId', e.target.value)}
            aria-describedby={describedBy(id('tunnel'), { hint: true })}
          >
            {tunnels.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
                {x.isDefault ? ` (${t('tunnels.default')})` : ''}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}

      <Field
        id={id('path')}
        label={t('host.path')}
        aside={t('common.optional')}
        error={errors.path}
        hint={t('host.pathHint')}
      >
        <Input
          id={id('path')}
          value={values.path}
          onChange={(e) => set('path', e.target.value)}
          placeholder="^/api"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          aria-describedby={describedBy(id('path'), { hint: true, error: errors.path })}
        />
      </Field>

      <Field
        id={id('expiresIn')}
        label={t('host.expiry.label')}
        hint={
          host?.expiresAt
            ? t('host.expiry.current', { when: formatRelative(host.expiresAt) })
            : t('host.expiry.hint')
        }
      >
        <Select
          id={id('expiresIn')}
          value={values.expiresIn}
          onChange={(e) => set('expiresIn', e.target.value)}
          aria-describedby={describedBy(id('expiresIn'), { hint: true })}
        >
          <option value="">
            {host?.expiresAt ? t('host.expiry.keep') : t('host.expiry.never')}
          </option>
          {host?.expiresAt ? <option value="never">{t('host.expiry.never')}</option> : null}
          {TEMPORARY_DURATIONS.map((m) => (
            <option key={m} value={String(m)}>
              {t('host.expiry.after', { duration: formatMinutes(m) })}
            </option>
          ))}
        </Select>
      </Field>

      <fieldset className="space-y-4 rounded-lg border border-border px-3.5 py-3.5">
        <legend className="sr-only">{t('host.access.legend')}</legend>
        <Checkbox
          id={id('accessEnabled')}
          checked={values.accessEnabled}
          onChange={(e) => set('accessEnabled', e.target.checked)}
          label={
            <span className="inline-flex items-center gap-1.5">
              <Icon name="shield" size={14} className="text-accent" />
              {t('host.access.enabled')}
            </span>
          }
          description={t('host.access.enabledHint')}
        />
        {values.accessEnabled ? (
          <div className="space-y-4 border-t border-border pt-4">
            <Field
              id={id('accessEmails')}
              label={t('host.access.emails')}
              hint={t('host.access.emailsHint')}
              error={errorUnder(errors, 'access.emails')}
            >
              <Textarea
                id={id('accessEmails')}
                value={values.accessEmails}
                onChange={(e) => set('accessEmails', e.target.value)}
                placeholder={'me@example.com\nfriend@example.net'}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                rows={3}
                className="font-mono"
                aria-invalid={!!errorUnder(errors, 'access.emails')}
                aria-describedby={describedBy(id('accessEmails'), {
                  hint: true,
                  error: errorUnder(errors, 'access.emails'),
                })}
              />
            </Field>
            <Field
              id={id('accessEmailDomains')}
              label={t('host.access.emailDomains')}
              aside={t('common.optional')}
              hint={t('host.access.emailDomainsHint')}
              error={errorUnder(errors, 'access.emailDomains')}
            >
              <Input
                id={id('accessEmailDomains')}
                value={values.accessEmailDomains}
                onChange={(e) => set('accessEmailDomains', e.target.value)}
                placeholder="family.example"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className="font-mono"
                aria-invalid={!!errorUnder(errors, 'access.emailDomains')}
                aria-describedby={describedBy(id('accessEmailDomains'), {
                  hint: true,
                  error: errorUnder(errors, 'access.emailDomains'),
                })}
              />
            </Field>
            <Field
              id={id('accessSessionDuration')}
              label={t('host.access.sessionDuration')}
              hint={t('host.access.sessionDurationHint')}
            >
              <Select
                id={id('accessSessionDuration')}
                value={values.accessSessionDuration}
                onChange={(e) =>
                  set('accessSessionDuration', e.target.value as AccessSessionDuration)
                }
                aria-describedby={describedBy(id('accessSessionDuration'), { hint: true })}
              >
                {ACCESS_SESSION_DURATIONS.map((d) => (
                  <option key={d} value={d}>
                    {t(`host.access.duration.${d}`)}
                  </option>
                ))}
              </Select>
            </Field>
            {isNonHttpService(values.service) ? (
              <Field
                id={id('browserRendering')}
                label={t('host.browser.label')}
                hint={t('host.browser.hint')}
                error={errors['access.browserRendering']}
              >
                <Select
                  id={id('browserRendering')}
                  value={values.browserRendering}
                  onChange={(e) =>
                    set('browserRendering', e.target.value as HostFormValues['browserRendering'])
                  }
                  aria-describedby={describedBy(id('browserRendering'), {
                    hint: true,
                    error: errors['access.browserRendering'],
                  })}
                >
                  <option value="">{t('host.browser.off')}</option>
                  <option value="ssh">{t('host.browser.ssh')}</option>
                  <option value="vnc">{t('host.browser.vnc')}</option>
                </Select>
              </Field>
            ) : null}
            <p className="text-xs leading-relaxed text-fg-muted">
              {t('host.access.wholeHostname', { hostname: fqdn || '…' })}
            </p>
            <Alert tone="info" title={t('host.access.delayTitle')}>
              {t('host.access.delayBody')}
            </Alert>
          </div>
        ) : null}
      </fieldset>

      <HomeSection
        id={id}
        values={values}
        set={set}
        errors={errors}
        fallbackTitle={
          findTemplate(values.template)?.name ??
          (values.subdomain && values.subdomain !== '@'
            ? values.subdomain.charAt(0).toUpperCase() + values.subdomain.slice(1)
            : fqdn)
        }
      />

      <details className="group rounded-lg border border-border" open={advancedSet || undefined}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-sm font-medium text-fg select-none">
          <span>{t('host.advanced')}</span>
          <Icon
            name="chevronDown"
            className="text-fg-muted transition-transform group-open:rotate-180"
          />
        </summary>
        <div className="space-y-4 border-t border-border px-3.5 py-4">
          <Checkbox
            id={id('noTLSVerify')}
            checked={values.noTLSVerify}
            onChange={(e) => set('noTLSVerify', e.target.checked)}
            label={<code className="font-mono">noTLSVerify</code>}
            description={t('host.noTLSVerifyHint')}
          />
          <Field
            id={id('httpHostHeader')}
            label={<code className="font-mono">httpHostHeader</code>}
            hint={t('host.httpHostHeaderHint')}
            error={errors['options.httpHostHeader']}
          >
            <Input
              id={id('httpHostHeader')}
              value={values.httpHostHeader}
              onChange={(e) => set('httpHostHeader', e.target.value)}
              placeholder="app.internal"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={describedBy(id('httpHostHeader'), { hint: true })}
            />
          </Field>
          <Field
            id={id('originServerName')}
            label={<code className="font-mono">originServerName</code>}
            hint={t('host.originServerNameHint')}
            error={errors['options.originServerName']}
          >
            <Input
              id={id('originServerName')}
              value={values.originServerName}
              onChange={(e) => set('originServerName', e.target.value)}
              placeholder="app.internal"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={describedBy(id('originServerName'), { hint: true })}
            />
          </Field>
          <Checkbox
            id={id('enabled')}
            checked={values.enabled}
            onChange={(e) => set('enabled', e.target.checked)}
            label={t('host.enabled')}
            description={t('host.enabledHint')}
          />
        </div>
      </details>

      <div className="sticky -bottom-5 -mx-5 -mb-5 flex flex-col-reverse gap-2 border-t border-border bg-surface px-5 py-3.5 sm:flex-row sm:justify-end sm:rounded-b-2xl">
        <Button variant="secondary" onClick={onCancel} disabled={submitting}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" loading={submitting}>
          {host ? t('host.save') : t('host.create')}
        </Button>
      </div>
    </form>
  );
}

/** Extra backends, policy and health check (http/https services only). */
function LoadBalancingSection({
  id,
  values,
  setValues,
  errors,
  directReason,
}: {
  id: (name: string) => string;
  values: HostFormValues;
  setValues: (update: (v: HostFormValues) => HostFormValues) => void;
  errors: Record<string, string>;
  /** Set when the host is routed directly (no load balancer for it). */
  directReason: string | null;
}) {
  const count = values.backends.length + 1;
  const weighted = values.lbPolicy === 'round_robin';
  const sectionError = errors.upstreams;
  const hcError = (field: string) => errors[`loadBalancing.healthCheck.${field}`];
  const open = values.backends.length > 0 || values.hcEnabled || values.lbPolicy !== 'round_robin';

  const setBackend = (index: number, patch: Partial<{ url: string; weight: string }>) =>
    setValues((v) => ({
      ...v,
      backends: v.backends.map((b, i) => (i === index ? { ...b, ...patch } : b)),
    }));
  const set = <K extends keyof HostFormValues>(key: K, value: HostFormValues[K]) =>
    setValues((v) => ({ ...v, [key]: value }));

  return (
    <details className="group rounded-lg border border-border" open={open || undefined}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-sm font-medium text-fg select-none">
        <span className="inline-flex items-center gap-1.5">
          <Icon name="sync" size={14} className="text-accent" />
          {t('host.lb.legend')}
          <span className="font-normal text-fg-muted">
            ·{' '}
            {count > 1
              ? t('host.lb.summaryMany', {
                  count,
                  policy: t(`host.lb.policy.${values.lbPolicy}`),
                })
              : t('host.lb.summaryOne')}
          </span>
        </span>
        <Icon
          name="chevronDown"
          className="text-fg-muted transition-transform group-open:rotate-180"
        />
      </summary>
      <div className="space-y-4 border-t border-border px-3.5 py-4">
        {directReason ? (
          <Alert tone="warning">{t('host.lb.direct', { reason: directReason })}</Alert>
        ) : null}
        <p className="text-xs leading-relaxed text-fg-muted">{t('host.lb.intro')}</p>

        <div className="space-y-2.5">
          <BackendRow
            id={id('backend-0')}
            label={t('host.lb.first')}
            url={values.service}
            weight={values.serviceWeight}
            weighted={weighted && count > 1}
            urlReadOnly
            urlError={undefined}
            weightError={errors['upstreams.0.weight']}
            onWeight={(w) => set('serviceWeight', w)}
          />
          {values.backends.map((b, i) => (
            <BackendRow
              key={i}
              id={id(`backend-${i + 1}`)}
              label={t('host.lb.backend', { n: i + 2 })}
              url={b.url}
              weight={b.weight}
              weighted={weighted}
              urlError={errors[`upstreams.${i + 1}.url`]}
              weightError={errors[`upstreams.${i + 1}.weight`]}
              onUrl={(url) => setBackend(i, { url })}
              onWeight={(weight) => setBackend(i, { weight })}
              removeLabel={t('host.lb.remove', { n: i + 2 })}
              onRemove={() =>
                setValues((v) => ({ ...v, backends: v.backends.filter((_, j) => j !== i) }))
              }
            />
          ))}
          {sectionError ? (
            <p className="text-xs font-medium text-danger" role="alert">
              {sectionError}
            </p>
          ) : null}
          {count < MAX_UPSTREAMS ? (
            <Button
              size="sm"
              variant="secondary"
              icon="plus"
              onClick={() =>
                setValues((v) => ({ ...v, backends: [...v.backends, { url: '', weight: '1' }] }))
              }
            >
              {t('host.lb.add')}
            </Button>
          ) : null}
        </div>

        {count > 1 ? (
          <>
            <Field
              id={id('lbPolicy')}
              label={t('host.lb.policy')}
              hint={t(`host.lb.policyHint.${values.lbPolicy}`)}
            >
              <Select
                id={id('lbPolicy')}
                value={values.lbPolicy}
                onChange={(e) => set('lbPolicy', e.target.value as LbPolicy)}
                aria-describedby={describedBy(id('lbPolicy'), { hint: true })}
              >
                {LB_POLICIES.map((p) => (
                  <option key={p} value={p}>
                    {t(`host.lb.policy.${p}`)}
                  </option>
                ))}
              </Select>
            </Field>
            {/^https:\/\//i.test(values.service.trim()) ? (
              <p className="text-xs text-fg-muted">{t('host.lb.tlsNote')}</p>
            ) : null}
          </>
        ) : null}

        <Checkbox
          id={id('hcEnabled')}
          checked={values.hcEnabled}
          onChange={(e) => set('hcEnabled', e.target.checked)}
          label={t('host.lb.healthCheck')}
          description={t('host.lb.healthCheckHint')}
        />
        {values.hcEnabled ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={id('hcPath')} label={t('host.lb.hcPath')} error={hcError('path')}>
              <Input
                id={id('hcPath')}
                value={values.hcPath}
                onChange={(e) => set('hcPath', e.target.value)}
                placeholder="/health"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={!!hcError('path')}
              />
            </Field>
            <Field
              id={id('hcExpectStatus')}
              label={t('host.lb.hcExpectStatus')}
              aside={t('common.optional')}
              error={hcError('expectStatus')}
            >
              <Input
                id={id('hcExpectStatus')}
                value={values.hcExpectStatus}
                onChange={(e) => set('hcExpectStatus', e.target.value)}
                placeholder={t('host.lb.hcExpectStatusPlaceholder')}
                inputMode="numeric"
                autoComplete="off"
                aria-invalid={!!hcError('expectStatus')}
              />
            </Field>
            <Field
              id={id('hcInterval')}
              label={t('host.lb.hcInterval')}
              hint={t('host.lb.durationHint')}
              error={hcError('interval')}
            >
              <Input
                id={id('hcInterval')}
                value={values.hcInterval}
                onChange={(e) => set('hcInterval', e.target.value)}
                placeholder="5s"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={!!hcError('interval')}
                aria-describedby={describedBy(id('hcInterval'), {
                  hint: true,
                  error: hcError('interval'),
                })}
              />
            </Field>
            <Field id={id('hcTimeout')} label={t('host.lb.hcTimeout')} error={hcError('timeout')}>
              <Input
                id={id('hcTimeout')}
                value={values.hcTimeout}
                onChange={(e) => set('hcTimeout', e.target.value)}
                placeholder="2s"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={!!hcError('timeout')}
              />
            </Field>
          </div>
        ) : null}
      </div>
    </details>
  );
}

/** One backend: URL, weight (round robin) and a remove button. */
function BackendRow({
  id,
  label,
  url,
  weight,
  weighted,
  urlReadOnly = false,
  urlError,
  weightError,
  onUrl,
  onWeight,
  removeLabel,
  onRemove,
}: {
  id: string;
  label: string;
  url: string;
  weight: string;
  weighted: boolean;
  urlReadOnly?: boolean;
  urlError: string | undefined;
  weightError: string | undefined;
  onUrl?: (url: string) => void;
  onWeight: (weight: string) => void;
  removeLabel?: string;
  onRemove?: () => void;
}) {
  const error = urlError ?? weightError;
  return (
    <div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-url`} className="mb-1 block text-xs font-medium text-fg-muted">
            {label}
          </label>
          <Input
            id={`${id}-url`}
            value={url}
            onChange={(e) => onUrl?.(e.target.value)}
            readOnly={urlReadOnly}
            tabIndex={urlReadOnly ? -1 : undefined}
            placeholder="http://192.168.1.21:8080"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className={cn('font-mono', urlReadOnly && 'bg-surface-2 text-fg-muted')}
            aria-invalid={!!urlError}
            aria-describedby={error ? `${id}-error` : undefined}
          />
        </div>
        {weighted ? (
          <div className="w-20 shrink-0">
            <label
              htmlFor={`${id}-weight`}
              className="mb-1 block text-xs font-medium text-fg-muted"
              title={t('host.lb.weightHint')}
            >
              {t('host.lb.weight')}
            </label>
            <Input
              id={`${id}-weight`}
              value={weight}
              onChange={(e) => onWeight(e.target.value)}
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={!!weightError}
              aria-describedby={error ? `${id}-error` : undefined}
            />
          </div>
        ) : null}
        {onRemove ? (
          <IconButton
            icon="trash"
            label={removeLabel ?? label}
            onClick={onRemove}
            className="shrink-0"
          />
        ) : (
          <span className="w-10 shrink-0" aria-hidden />
        )}
      </div>
      {error ? (
        <p id={`${id}-error`} className="mt-1.5 text-xs font-medium text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const MAX_ICON_BYTES = 150 * 1024;

/** Homepage tile of the host (Settings › Homepage shows them). */
function HomeSection({
  id,
  values,
  set,
  errors,
  fallbackTitle,
}: {
  id: (name: string) => string;
  values: HostFormValues;
  set: <K extends keyof HostFormValues>(key: K, value: HostFormValues[K]) => void;
  errors: Record<string, string>;
  fallbackTitle: string;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [iconError, setIconError] = useState<string | null>(null);
  const uploaded = values.homeIcon.startsWith('data:');
  const customized =
    !values.homeVisible ||
    !!(values.homeTitle || values.homeDescription || values.homeIcon || values.homeGroup);

  function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(file.type)) {
      setIconError(t('host.home.iconType'));
      return;
    }
    if (file.size > MAX_ICON_BYTES) {
      setIconError(t('host.home.iconTooLarge'));
      return;
    }
    setIconError(null);
    const reader = new FileReader();
    reader.onload = () => set('homeIcon', String(reader.result));
    reader.readAsDataURL(file);
  }

  const shownIconError = iconError ?? errors['home.icon'];
  return (
    <details className="group rounded-lg border border-border" open={customized || undefined}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-sm font-medium text-fg select-none">
        <span className="inline-flex items-center gap-1.5">
          <Icon name="home" size={14} className="text-accent" />
          {t('host.home.legend')}
        </span>
        <Icon
          name="chevronDown"
          className="text-fg-muted transition-transform group-open:rotate-180"
        />
      </summary>
      <div className="space-y-4 border-t border-border px-3.5 py-4">
        <Checkbox
          id={id('homeVisible')}
          checked={values.homeVisible}
          onChange={(e) => set('homeVisible', e.target.checked)}
          label={t('host.home.visible')}
          description={t('host.home.visibleHint')}
        />
        {values.homeVisible ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                id={id('homeTitle')}
                label={t('host.home.title')}
                aside={t('common.optional')}
                error={errors['home.title']}
              >
                <Input
                  id={id('homeTitle')}
                  value={values.homeTitle}
                  onChange={(e) => set('homeTitle', e.target.value)}
                  placeholder={fallbackTitle || 'Jellyfin'}
                  maxLength={60}
                />
              </Field>
              <Field
                id={id('homeGroup')}
                label={t('host.home.group')}
                aside={t('common.optional')}
                error={errors['home.group']}
              >
                <Input
                  id={id('homeGroup')}
                  value={values.homeGroup}
                  onChange={(e) => set('homeGroup', e.target.value)}
                  placeholder={t('host.home.groupPlaceholder')}
                  maxLength={40}
                />
              </Field>
            </div>
            <Field
              id={id('homeDescription')}
              label={t('host.home.description')}
              aside={t('common.optional')}
              error={errors['home.description']}
            >
              <Input
                id={id('homeDescription')}
                value={values.homeDescription}
                onChange={(e) => set('homeDescription', e.target.value)}
                placeholder={t('host.home.descriptionPlaceholder')}
                maxLength={140}
              />
            </Field>
            <Field
              id={id('homeIcon')}
              label={t('host.home.icon')}
              aside={t('common.optional')}
              hint={t('host.home.iconHint')}
              error={shownIconError}
            >
              <div className="flex flex-wrap gap-2">
                <Input
                  id={id('homeIcon')}
                  value={uploaded ? t('host.home.iconUploaded') : values.homeIcon}
                  readOnly={uploaded}
                  onChange={(e) => set('homeIcon', e.target.value)}
                  placeholder={t('host.home.iconPlaceholder')}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="min-w-0 flex-1 font-mono"
                  aria-invalid={!!shownIconError}
                  aria-describedby={describedBy(id('homeIcon'), {
                    hint: true,
                    error: shownIconError,
                  })}
                />
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
                  className="sr-only"
                  tabIndex={-1}
                  onChange={upload}
                />
                <Button variant="secondary" icon="upload" onClick={() => fileRef.current?.click()}>
                  {t('host.home.upload')}
                </Button>
                {values.homeIcon ? (
                  <Button variant="ghost" onClick={() => set('homeIcon', '')}>
                    {t('host.home.iconReset')}
                  </Button>
                ) : null}
              </div>
            </Field>
          </>
        ) : null}
      </div>
    </details>
  );
}

function ServerError({ error, hostname }: { error: unknown; hostname: string }) {
  if (isApiError(error, 'DNS_CONFLICT')) {
    return (
      <Alert tone="danger" title={t('host.dnsConflictTitle', { hostname })}>
        <p>{t('host.dnsConflictBody')}</p>
        {error.message ? <p className="mt-1 text-xs opacity-80">{error.message}</p> : null}
      </Alert>
    );
  }
  if (isApiError(error, 'ACCESS_CONFLICT')) {
    return (
      <Alert tone="danger" title={t('host.access.conflictTitle', { hostname })}>
        {error.message}
      </Alert>
    );
  }
  if (isApiError(error, 'CONFLICT')) {
    return (
      <Alert tone="danger" title={t('host.conflictTitle')}>
        {error.message}
      </Alert>
    );
  }
  return (
    <Alert tone="danger" title={t('host.saveFailed')}>
      {errorMessage(error)}
    </Alert>
  );
}

function TemplatePicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (templateId: string) => void;
}) {
  const template = findTemplate(value);
  return (
    <div className="space-y-2.5">
      <Field id={id} label={t('host.template.label')} aside={t('common.optional')}>
        <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">{t('host.template.none')}</option>
          {TEMPLATE_CATEGORIES.map((category) => {
            const items = SERVICE_TEMPLATES.filter((x) => x.category === category);
            if (items.length === 0) return null;
            return (
              <optgroup key={category} label={t(`host.template.category.${category}`)}>
                {items.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </Select>
      </Field>
      {template ? <TemplateNotes template={template} /> : null}
    </div>
  );
}

function TemplateNotes({ template }: { template: ServiceTemplate }) {
  const facts = [
    template.websockets ? t('host.template.websockets') : null,
    template.options.noTLSVerify ? t('host.template.noTLSVerify') : null,
    template.recommendAccess ? t('host.template.recommendAccess') : null,
  ].filter((x): x is string => !!x);
  if (facts.length === 0 && template.notes.length === 0) {
    return <p className="text-xs text-fg-muted">{template.description}</p>;
  }
  return (
    <Alert tone="info" title={t('host.template.notesTitle', { name: template.name })}>
      <ul className="list-disc space-y-1 pl-4" data-testid="template-notes">
        {[...facts, ...template.notes].map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
    </Alert>
  );
}

function NonHttpHelp({ hostname, service }: { hostname: string; service: string }) {
  const command = clientCommand(hostname, service);
  const protocol = serviceProtocol(service).toUpperCase();
  return (
    <Alert tone="info" title={t('host.nonHttp.title', { protocol })}>
      <p>{t('host.nonHttp.body')}</p>
      {command ? (
        <code
          data-testid="client-command"
          className="mt-2 block overflow-x-auto rounded bg-surface-2 px-2 py-1.5 font-mono text-[12px] whitespace-pre text-fg"
        >
          {command}
        </code>
      ) : null}
      {protocol === 'RDP' ? <p className="mt-2">{t('host.nonHttp.rdp')}</p> : null}
    </Alert>
  );
}
