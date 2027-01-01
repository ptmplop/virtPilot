import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useQuery } from '@/lib/query';
import type { PortForward } from '@/types';

// A forward reserves its VM's address, and gives it back with the last one: the NIC's row says which it is.
const reservationsOf = (vmUuid: string) => ({ queryKey: ['vms', vmUuid, 'reservations'] });

const KEYS = {
  forNetwork: (networkId: string) => ['port-forwards', 'network', networkId] as const,
  forVm: (vmUuid: string) => ['port-forwards', 'vm', vmUuid] as const,
};

export function useNetworkPortForwards(networkId: string) {
  return useQuery({
    queryKey: KEYS.forNetwork(networkId),
    queryFn: async () => {
      const { data } = await api.get<{ forwards: PortForward[] }>(`/api/networks/${networkId}/port-forwards`);
      return data.forwards;
    },
    enabled: !!networkId,
  });
}

export function useVmPortForwards(vmUuid: string) {
  return useQuery({
    queryKey: KEYS.forVm(vmUuid),
    queryFn: async () => {
      const { data } = await api.get<{ forwards: PortForward[] }>(`/api/vms/${vmUuid}/port-forwards`);
      return data.forwards;
    },
    enabled: !!vmUuid,
  });
}

export function useCreatePortForward(networkId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      vmUuid: string;
      mac: string;
      protocol: 'tcp' | 'udp';
      hostPort: number;
      vmPort: number;
      description?: string;
      sourceNat?: boolean;
    }) => {
      const { data } = await api.post<{ forward: PortForward }>(
        `/api/networks/${networkId}/port-forwards`,
        payload
      );
      return data.forward;
    },
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: KEYS.forNetwork(networkId) });
      qc.invalidateQueries({ queryKey: KEYS.forVm(variables.vmUuid) });
      qc.invalidateQueries(reservationsOf(variables.vmUuid));
    },
  });
}

export function useSetForwardSourceNat(networkId: string, vmUuid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ forwardId, sourceNat }: { forwardId: string; sourceNat: boolean }) => {
      await api.patch(`/api/networks/${networkId}/port-forwards/${forwardId}`, { sourceNat });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEYS.forVm(vmUuid) });
      qc.invalidateQueries({ queryKey: KEYS.forNetwork(networkId) });
    },
  });
}

export function useDeletePortForward(networkId: string, vmUuid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (forwardId: string) => {
      await api.delete(`/api/networks/${networkId}/port-forwards/${forwardId}`);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEYS.forNetwork(networkId) });
      qc.invalidateQueries({ queryKey: KEYS.forVm(vmUuid) });
      qc.invalidateQueries(reservationsOf(vmUuid));
    },
  });
}

export function useUnlockIp(vmUuid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (mac: string) => {
      await api.delete(`/api/vms/${vmUuid}/reservations/${mac}`);
    },
    onSettled: () => qc.invalidateQueries(reservationsOf(vmUuid)),
  });
}

export function useReserveIp(networkId: string, vmUuid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (mac: string) => {
      const { data } = await api.post<{ ip: string }>(`/api/networks/${networkId}/reserve`, { vmUuid, mac });
      return data.ip;
    },
    onSuccess: () => {
      qc.invalidateQueries(reservationsOf(vmUuid));
      qc.invalidateQueries({ queryKey: KEYS.forVm(vmUuid) });
    },
  });
}
