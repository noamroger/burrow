/**
 * TanStack Query hooks. Components never call `fetch` directly: they use these
 * hooks, which share caching, polling and invalidation rules.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from './client';
import type {
  AuditQuery,
  ChannelInput,
  MeResponse,
  MonitoringRange,
  OriginHealth,
  ProxyHost,
  ProxyHostInput,
  ProxyHostList,
  UpdateTunnelInput,
} from '@burrow/shared';
import {
  authApi,
  cloudflareApi,
  healthApi,
  hostsApi,
  setupApi,
  syncApi,
  tunnelApi,
  tunnelsApi,
  tokensApi,
  configApi,
  driftApi,
  dockerApi,
  maintenanceApi,
  backupsApi,
  monitoringApi,
  notificationsApi,
  trafficApi,
  homepageApi,
  zonesApi,
  twoFactorApi,
  auditApi,
} from './endpoints';

export const queryKeys = {
  setupStatus: ['setup', 'status'] as const,
  me: ['auth', 'me'] as const,
  twoFactor: ['auth', '2fa'] as const,
  audit: ['audit'] as const,
  cloudflare: ['cloudflare'] as const,
  zones: ['zones'] as const,
  tunnel: ['tunnel'] as const,
  tunnels: ['tunnels'] as const,
  tunnelInfo: (id: number) => ['tunnels', id] as const,
  availableTunnels: ['tunnels', 'available'] as const,
  hosts: ['hosts'] as const,
  hostUpstreams: (id: number) => ['hosts', id, 'upstreams'] as const,
  sync: ['sync'] as const,
  logs: ['logs'] as const,
  health: ['health'] as const,
  tokens: ['tokens'] as const,
  drift: ['drift'] as const,
  backups: ['backups'] as const,
  docker: ['docker'] as const,
  maintenancePage: ['maintenance', 'page'] as const,
  monitoring: ['monitoring'] as const,
  notifications: ['notifications'] as const,
  traffic: ['traffic'] as const,
  homepageSettings: ['homepage', 'settings'] as const,
  home: ['home'] as const,
  trafficHost: (id: number, range: MonitoringRange) => ['traffic', id, range] as const,
  monitoringHost: (id: number, range: MonitoringRange) => ['monitoring', id, range] as const,
};

/** Polling intervals (ms). */
export const POLL = { hosts: 15_000, tunnel: 10_000, upstreams: 3_000 } as const;

/* ---------------------------- setup & auth ---------------------------- */

export function useSetupStatus() {
  return useQuery({ queryKey: queryKeys.setupStatus, queryFn: setupApi.status, staleTime: 30_000 });
}

export function useMe() {
  return useQuery({ queryKey: queryKeys.me, queryFn: authApi.me, staleTime: 5 * 60_000 });
}

export function useCreateAdmin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: setupApi.createAdmin,
    onSuccess: (me) => {
      qc.setQueryData(queryKeys.me, me);
      return qc.invalidateQueries({ queryKey: queryKeys.setupStatus });
    },
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: authApi.login,
    onSuccess: (res) => {
      if (!('csrfToken' in res)) return; // second factor needed
      qc.setQueryData(queryKeys.me, res);
      return qc.invalidateQueries({ queryKey: queryKeys.setupStatus });
    },
  });
}

/** Finish a sign-in (second factor or passkey): store the new session. */
export function useCompleteLogin<V>(mutationFn: (vars: V) => Promise<MeResponse>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (me) => {
      qc.setQueryData(queryKeys.me, me);
      return qc.invalidateQueries({ queryKey: queryKeys.setupStatus });
    },
  });
}

/* ---------------------------- two-factor ----------------------------- */

export function useTwoFactor() {
  return useQuery({ queryKey: queryKeys.twoFactor, queryFn: twoFactorApi.status });
}

function useTwoFactorMutation<V, R>(mutationFn: (vars: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.twoFactor }),
  });
}

export const useStartTotp = () => useMutation({ mutationFn: twoFactorApi.startTotp });
export const useEnableTotp = () => useTwoFactorMutation(twoFactorApi.enableTotp);
export const useDisableTotp = () => useTwoFactorMutation(twoFactorApi.disableTotp);
export const useRegenerateCodes = () => useTwoFactorMutation(twoFactorApi.regenerateCodes);
export const useAddPasskey = () => useTwoFactorMutation(twoFactorApi.addPasskey);
export const useRenamePasskey = () =>
  useTwoFactorMutation((v: { id: number; name: string }) =>
    twoFactorApi.renamePasskey(v.id, v.name),
  );
export const useRemovePasskey = () =>
  useTwoFactorMutation((v: { id: number; password: string }) =>
    twoFactorApi.removePasskey(v.id, v.password),
  );

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: authApi.logout,
    onSettled: () => {
      // Drop every cached resource: nothing should survive a logout.
      qc.removeQueries({
        predicate: (q) => q.queryKey[0] !== 'setup' && q.queryKey[0] !== 'health',
      });
      qc.setQueryData(queryKeys.me, null);
    },
  });
}

export function useChangePassword() {
  return useMutation({ mutationFn: authApi.changePassword });
}

/* ----------------------------- cloudflare ----------------------------- */

export function useCloudflareSettings(enabled = true) {
  return useQuery({ queryKey: queryKeys.cloudflare, queryFn: cloudflareApi.get, enabled });
}

export function useSaveToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: cloudflareApi.saveToken,
    onSuccess: (settings) => {
      qc.setQueryData(queryKeys.cloudflare, settings);
      void qc.invalidateQueries({ queryKey: queryKeys.setupStatus });
      void qc.invalidateQueries({ queryKey: queryKeys.zones });
      void qc.invalidateQueries({ queryKey: queryKeys.tunnel });
    },
  });
}

export function useRemoveToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: cloudflareApi.removeToken,
    onSuccess: () => qc.invalidateQueries(),
  });
}

/* -------------------------------- zones ------------------------------- */

export function useZones(enabled = true) {
  return useQuery({
    queryKey: queryKeys.zones,
    queryFn: zonesApi.list,
    enabled,
    select: (d) => d.zones,
  });
}

export function useUpdateZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      zonesApi.update(id, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.zones }),
  });
}

/* ------------------------------- tunnel ------------------------------- */

export function useTunnel() {
  return useQuery({
    queryKey: queryKeys.tunnel,
    queryFn: tunnelApi.get,
    refetchInterval: POLL.tunnel,
  });
}

export function useTunnelAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'start' | 'stop' | 'restart') => tunnelApi[action](),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.tunnel }),
  });
}

/* ------------------------------ tunnels ------------------------------- */

export function useTunnels() {
  return useQuery({
    queryKey: queryKeys.tunnels,
    queryFn: tunnelsApi.list,
    refetchInterval: POLL.tunnel,
    select: (d) => d.tunnels,
  });
}

export function useTunnelInfo(id: number | undefined) {
  return useQuery({
    queryKey: queryKeys.tunnelInfo(id ?? 0),
    queryFn: () => tunnelsApi.get(id!),
    enabled: id !== undefined,
    refetchInterval: POLL.tunnel,
  });
}

export function useAvailableTunnels(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.availableTunnels,
    queryFn: tunnelsApi.available,
    enabled,
    select: (d) => d.tunnels,
  });
}

/** Refresh everything that depends on the tunnel list. */
function invalidateTunnels(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: queryKeys.tunnels });
  void qc.invalidateQueries({ queryKey: queryKeys.tunnel });
  void qc.invalidateQueries({ queryKey: queryKeys.hosts });
  void qc.invalidateQueries({ queryKey: queryKeys.zones });
}

export function useCreateTunnel() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: tunnelsApi.create, onSuccess: () => invalidateTunnels(qc) });
}

export function useImportTunnel() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: tunnelsApi.import, onSuccess: () => invalidateTunnels(qc) });
}

export function useUpdateTunnel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: number; input: UpdateTunnelInput }) =>
      tunnelsApi.update(id, input),
    onSuccess: () => invalidateTunnels(qc),
  });
}

export function useDeleteTunnel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, deleteOnCloudflare }: { id: number; deleteOnCloudflare: boolean }) =>
      tunnelsApi.remove(id, deleteOnCloudflare),
    onSuccess: () => invalidateTunnels(qc),
  });
}

export function useTunnelControl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: number; action: 'start' | 'stop' | 'restart' }) =>
      tunnelsApi.action(id, action),
    onSuccess: (_s, { id }) => {
      void qc.invalidateQueries({ queryKey: queryKeys.tunnelInfo(id) });
      void qc.invalidateQueries({ queryKey: queryKeys.tunnels });
      void qc.invalidateQueries({ queryKey: queryKeys.tunnel });
    },
  });
}

/* ------------------------------- drift -------------------------------- */

export function useDrift() {
  return useQuery({ queryKey: queryKeys.drift, queryFn: driftApi.get, refetchInterval: 60_000 });
}

export function useCheckDrift() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: driftApi.check,
    onSuccess: (report) => {
      qc.setQueryData(queryKeys.drift, report);
      void qc.invalidateQueries({ queryKey: queryKeys.hosts });
    },
  });
}

export function useResolveDrift() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: driftApi.resolve,
    onSuccess: (report) => {
      qc.setQueryData(queryKeys.drift, report);
      invalidateTunnels(qc);
    },
  });
}

export function useDriftSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: driftApi.settings,
    onSuccess: (report) => qc.setQueryData(queryKeys.drift, report),
  });
}

/* ----------------------------- maintenance ---------------------------- */

export function useMaintenancePage() {
  return useQuery({ queryKey: queryKeys.maintenancePage, queryFn: maintenanceApi.page });
}

export function useSaveMaintenancePage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: maintenanceApi.savePage,
    onSuccess: (page) => qc.setQueryData(queryKeys.maintenancePage, page),
  });
}

export function useHostMaintenance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      input,
    }: {
      id: number;
      input: Parameters<typeof maintenanceApi.setHost>[1];
    }) => maintenanceApi.setHost(id, input),
    onSettled: () => void qc.invalidateQueries({ queryKey: queryKeys.hosts }),
  });
}

/* ------------------------------- docker ------------------------------- */

export function useDocker() {
  return useQuery({ queryKey: queryKeys.docker, queryFn: dockerApi.get, refetchInterval: 30_000 });
}

function useDockerMutation<T>(fn: (arg: T) => ReturnType<typeof dockerApi.get>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (status) => {
      qc.setQueryData(queryKeys.docker, status);
      void qc.invalidateQueries({ queryKey: queryKeys.hosts });
    },
  });
}

export function useDockerScan() {
  return useDockerMutation<void>(() => dockerApi.scan());
}

export function useDockerSettings() {
  return useDockerMutation<boolean>(dockerApi.setEnabled);
}

/* ------------------------------- backups ------------------------------ */

export function useBackups() {
  return useQuery({ queryKey: queryKeys.backups, queryFn: backupsApi.get });
}

export function useSaveBackups() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: backupsApi.save,
    onSuccess: (status) => qc.setQueryData(queryKeys.backups, status),
  });
}

export function useRunBackup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: backupsApi.run,
    onSettled: () => void qc.invalidateQueries({ queryKey: queryKeys.backups }),
  });
}

/* ------------------------------ monitoring ---------------------------- */

export function useMonitoring() {
  return useQuery({
    queryKey: queryKeys.monitoring,
    queryFn: monitoringApi.overview,
    refetchInterval: 30_000,
  });
}

export function useHostMonitoring(id: number, range: MonitoringRange) {
  return useQuery({
    queryKey: queryKeys.monitoringHost(id, range),
    queryFn: () => monitoringApi.host(id, range),
    refetchInterval: 60_000,
    placeholderData: (previous) => previous,
  });
}

export function useBadge(id: number) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: queryKeys.monitoring });
  return {
    enable: useMutation({ mutationFn: () => monitoringApi.enableBadge(id), onSuccess: invalidate }),
    disable: useMutation({
      mutationFn: () => monitoringApi.disableBadge(id),
      onSuccess: invalidate,
    }),
  };
}

/* ------------------------------- traffic ------------------------------ */

export function useTrafficOverview() {
  return useQuery({
    queryKey: queryKeys.traffic,
    queryFn: trafficApi.overview,
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
  });
}

export function useHostTraffic(id: number, range: MonitoringRange) {
  return useQuery({
    queryKey: queryKeys.trafficHost(id, range),
    queryFn: () => trafficApi.host(id, range),
    staleTime: 5 * 60_000,
    // A missing permission will not fix itself: do not retry it.
    retry: (count, error) => count < 1 && !isApiError(error, 'CLOUDFLARE_PERMISSION_MISSING'),
    placeholderData: (previous) => (previous?.hostId === id ? previous : undefined),
  });
}

/* ------------------------------- homepage ----------------------------- */

export function useHomepageSettings() {
  return useQuery({ queryKey: queryKeys.homepageSettings, queryFn: homepageApi.settings });
}

export function useSaveHomepageSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: homepageApi.saveSettings,
    onSuccess: (settings) => {
      qc.setQueryData(queryKeys.homepageSettings, settings);
      void qc.invalidateQueries({ queryKey: queryKeys.home });
    },
  });
}

/** The homepage itself (public or for the signed-in admin). */
export function useHome() {
  return useQuery({
    queryKey: queryKeys.home,
    queryFn: homepageApi.data,
    refetchInterval: 60_000,
    retry: (count, error) => count < 2 && (!isApiError(error) || error.status >= 500),
  });
}

/* ---------------------------- notifications --------------------------- */

export function useNotificationChannels() {
  return useQuery({
    queryKey: queryKeys.notifications,
    queryFn: notificationsApi.list,
    select: (d) => d.channels,
  });
}

export function useSaveChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: number | null; input: ChannelInput }) =>
      id === null ? notificationsApi.create(input) : notificationsApi.update(id, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.notifications }),
  });
}

export function useDeleteChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: notificationsApi.remove,
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.notifications }),
  });
}

export function useTestChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: notificationsApi.test,
    onSettled: () => qc.invalidateQueries({ queryKey: queryKeys.notifications }),
  });
}

/* ------------------------------ API tokens ---------------------------- */

export function useApiTokens() {
  return useQuery({ queryKey: queryKeys.tokens, queryFn: tokensApi.list, select: (d) => d.tokens });
}

export function useCreateApiToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: tokensApi.create,
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.tokens }),
  });
}

export function useDeleteApiToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: tokensApi.remove,
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.tokens }),
  });
}

/* ---------------------------- configuration --------------------------- */

export function useImportConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: configApi.import,
    onSuccess: (report) => {
      if (!report.dryRun) invalidateTunnels(qc);
    },
  });
}

/* -------------------------------- hosts ------------------------------- */

export function useHosts() {
  return useQuery({
    queryKey: queryKeys.hosts,
    queryFn: hostsApi.list,
    refetchInterval: POLL.hosts,
    select: (d) => d.hosts,
  });
}

function upsertHost(list: ProxyHostList | undefined, host: ProxyHost): ProxyHostList | undefined {
  if (!list) return list;
  const exists = list.hosts.some((h) => h.id === host.id);
  return {
    hosts: exists ? list.hosts.map((h) => (h.id === host.id ? host : h)) : [...list.hosts, host],
  };
}

export function useSaveHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id?: number; input: ProxyHostInput }) =>
      id === undefined ? hostsApi.create(input) : hostsApi.update(id, input),
    onSuccess: (host) => {
      qc.setQueryData<ProxyHostList>(queryKeys.hosts, (old) => upsertHost(old, host));
      void qc.invalidateQueries({ queryKey: queryKeys.hosts });
      void qc.invalidateQueries({ queryKey: queryKeys.zones });
    },
  });
}

export function useDeleteHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => hostsApi.remove(id),
    onSuccess: (_void, id) => {
      qc.setQueryData<ProxyHostList>(queryKeys.hosts, (old) =>
        old ? { hosts: old.hosts.filter((h) => h.id !== id) } : old,
      );
      void qc.invalidateQueries({ queryKey: queryKeys.zones });
    },
  });
}

/** Live state of a host's backends (polled while shown). */
export function useHostUpstreams(id: number, enabled = true) {
  return useQuery({
    queryKey: queryKeys.hostUpstreams(id),
    queryFn: () => hostsApi.upstreams(id),
    enabled,
    refetchInterval: POLL.upstreams,
  });
}

export function useCheckHost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => hostsApi.check(id),
    onSuccess: (health: OriginHealth, id) => {
      qc.setQueryData<ProxyHostList>(queryKeys.hosts, (old) =>
        old ? { hosts: old.hosts.map((h) => (h.id === id ? { ...h, health } : h)) } : old,
      );
    },
  });
}

/* -------------------------------- sync -------------------------------- */

export function useRunSync() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: syncApi.run,
    onSuccess: (result) => {
      qc.setQueryData(queryKeys.sync, result);
      void qc.invalidateQueries({ queryKey: queryKeys.hosts });
      void qc.invalidateQueries({ queryKey: queryKeys.tunnel });
    },
  });
}

/* -------------------------------- health ------------------------------- */

export function useHealth() {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: healthApi.get,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/* ------------------------------ audit log ----------------------------- */

export function useAuditLog(filters: Omit<AuditQuery, 'before'>) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.audit, filters],
    queryFn: ({ pageParam }) => auditApi.list({ ...filters, before: pageParam }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
}

/** Undo a change: anything may have moved, so refresh everything. */
export function useUndoChange() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: auditApi.undo,
    onSuccess: () => qc.invalidateQueries(),
  });
}
