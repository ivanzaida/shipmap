import { InstanceInfoSchema, type InstanceInfo } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';

/** What this server offers before sign-in; today only whether it sends email (ADR 0012). */
export function useInstance(): InstanceInfo | undefined {
  return useQuery({
    queryKey: ['instance'],
    queryFn: async ({ signal }): Promise<InstanceInfo> => {
      const response = await fetch('/v1/instance', {
        signal,
        headers: { Accept: 'application/json' },
      });
      return InstanceInfoSchema.parse(await response.json());
    },
    staleTime: Infinity,
  }).data;
}
