import { useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useQuery } from '@/lib/query';

export interface SystemInfo {
  hostname: string;
  cpuModel: string;
  cpuCores: number;
  load: [number, number, number];
  kernelVersion: string;
  qemuVersion: string;
  /** Seconds since the host booted (absent from backends older than 2.12). */
  uptimeSeconds?: number;
}

export interface StatsSample {
  timestamp: number;
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  diskReadBps: number;
  diskWriteBps: number;
  netRxBps: number;
  netTxBps: number;
  diskUsedGb: number;
  diskTotalGb: number;
}

export interface AptPackage {
  name: string;
  version: string;
  arch: string;
  currentVersion: string;
}

export interface AptUpdates {
  packages: AptPackage[];
  /** Newer versions that apt leaves alone for now, on hold or not yet due under Ubuntu's phased updates. */
  heldBack: number;
  /** Left half installed by an upgrade that was cut short, or by one that is at work. */
  unfinished: number;
  atWork: boolean;
  restartNeeded: boolean;
}

export function useSystemStats() {
  return useQuery({
    queryKey: ['system', 'stats'],
    queryFn: async () => {
      const { data } = await api.get<{ current: StatsSample; history: StatsSample[] }>('/api/system/stats');
      return data;
    },
    refetchInterval: 2000,
    staleTime: 0,
  });
}

export type SystemMetricsRange = '1h' | '24h' | '7d' | '30d';

export interface SystemMetricsPoint {
  ts: number;
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  diskReadBps: number;
  diskWriteBps: number;
  netRxBps: number;
  netTxBps: number;
}

interface SystemMetricsResponse {
  range: SystemMetricsRange;
  history: SystemMetricsPoint[];
}

export function useSystemMetricsHistory(range: SystemMetricsRange, enabled = true) {
  return useQuery({
    queryKey: ['system', 'metrics', range],
    queryFn: async () => {
      const { data } = await api.get<SystemMetricsResponse>('/api/system/metrics', { params: { range } });
      return data;
    },
    enabled,
    refetchInterval: range === '1h' ? 30_000 : 5 * 60_000,
    retry: false,
  });
}

export function useAptPackages() {
  return useQuery({
    queryKey: ['system', 'apt'],
    queryFn: async () => {
      return (await api.get<AptUpdates>('/api/system/apt')).data;
    },
    refetchInterval: 60_000,
  });
}

export function useSystemInfo() {
  return useQuery({
    queryKey: ['system', 'info'],
    queryFn: async () => {
      const { data } = await api.get<SystemInfo>('/api/system/info');
      return data;
    },
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
}

// The host's name, for page titles. Shares the info query's cache; fetched once per
// session here (the dashboard's own observer keeps it fresh while it is open).
export function useHostName(): string | undefined {
  const { data } = useQuery({
    queryKey: ['system', 'info'],
    queryFn: async () => {
      const { data } = await api.get<SystemInfo>('/api/system/info');
      return data;
    },
    staleTime: Infinity,
  });
  return data?.hostname;
}

// Stable across renders so consumers can list it in useEffect deps without
// triggering re-runs every render. Without useCallback the returned arrow is a
// fresh ref every call, which silently breaks any effect that depends on it
// (e.g. the upgrade-modal polling loop).
export function useInvalidateApt() {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries({ queryKey: ['system', 'apt'] }), [qc]);
}

export interface VirtPilotVersion {
  current: string;
  latest: string | null;
  latestTag: string | null;
  releaseUrl: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  updateAvailable: boolean;
  /** Some of what this version sets up on the host is missing. Running its upgrade again sees to it. */
  unfinished: boolean;
  /** Why GitHub couldn't be asked which release is the latest; null when it could. */
  checkProblem: string | null;
  repoOk: boolean;
  repoReason: string | null;
  repoPath: string;
}

export function useVirtPilotVersion() {
  return useQuery({
    queryKey: ['system', 'version'],
    queryFn: async () => {
      const { data } = await api.get<VirtPilotVersion>('/api/system/version');
      return data;
    },
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });
}

export function useInvalidateVersion() {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries({ queryKey: ['system', 'version'] }), [qc]);
}

// Forces the backend to bypass its 10-minute GitHub release cache. Used by the
// "Check now" button on the dashboard so users don't have to wait for the
// next polling interval to discover a new release.
export function useCheckVersionNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data } = await api.get<VirtPilotVersion>('/api/system/version?force=1');
      return data;
    },
    onSuccess: (data) => {
      qc.setQueryData(['system', 'version'], data);
    },
  });
}
