import { useRef } from 'react';
import {
  hashKey, useQuery as useLibraryQuery,
  type DefaultError, type QueryKey, type UseQueryOptions, type UseQueryResult,
} from '@tanstack/react-query';

/**
 * React Query's `useQuery`, for a page that keeps asking. On its own, a query that has never had an
 * answer goes back to "loading" every time it tries again, so the page would flicker between that
 * and the reason it failed. Here the reason stays until there is an answer.
 */
export function useQuery<TQueryFnData = unknown, TError = DefaultError, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey>(
  options: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryResult<TData, TError> {
  const query = useLibraryQuery(options);
  const failure = useRef<{ key: string; error: TError } | null>(null);
  const key = hashKey(options.queryKey);

  if (query.data !== undefined || failure.current?.key !== key) failure.current = null;
  if (query.data === undefined && query.error) failure.current = { key, error: query.error };

  if (!query.isLoading || !failure.current) return query;
  return {
    ...query,
    status: 'error', error: failure.current.error,
    isError: true, isLoadingError: true, isPending: false, isLoading: false,
  };
}
