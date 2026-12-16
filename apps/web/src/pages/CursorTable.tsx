import {
  Button,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { pageSchema } from '@shipmap/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import { api } from '../api/client';
import { QueryState } from '../components/status';
import { Panel } from '../components/ui';

/** Cursor-paginated table with a "Load more" button. */
export function CursorTable<T extends z.ZodType>({
  title,
  queryKey,
  path,
  item,
  columns,
  row,
  rowKey,
}: {
  title?: string;
  queryKey: readonly unknown[];
  path: string;
  item: T;
  columns: string[];
  row: (value: z.infer<T>) => ReactNode[];
  rowKey: (value: z.infer<T>) => string;
}) {
  const schema = pageSchema(item);
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        `${path}${path.includes('?') ? '&' : '?'}limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        schema,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  return (
    <>
      {title && <Typography sx={{ mb: 1.5, fontSize: 15, fontWeight: 600 }}>{title}</Typography>}
      <QueryState
        query={query}
        empty={(data) => data.pages.every((page) => page.items.length === 0)}
      >
        {(data) => (
          <Stack spacing={2}>
            <Panel>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    {columns.map((column) => (
                      <TableCell key={column}>{column}</TableCell>
                    ))}
                  </TableRow>
                </TableHead>
                <TableBody>
                  {data.pages.flatMap((page) =>
                    page.items.map((value) => (
                      <TableRow key={rowKey(value)}>
                        {row(value).map((cell, index) => (
                          <TableCell key={columns[index] ?? index}>{cell}</TableCell>
                        ))}
                      </TableRow>
                    )),
                  )}
                </TableBody>
              </Table>
            </Panel>
            {query.hasNextPage && (
              <Button
                onClick={() => void query.fetchNextPage()}
                disabled={query.isFetchingNextPage}
                sx={{ alignSelf: 'flex-start' }}
              >
                Load more
              </Button>
            )}
          </Stack>
        )}
      </QueryState>
    </>
  );
}
