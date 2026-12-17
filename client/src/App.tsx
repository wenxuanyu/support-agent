import { useQuery } from '@tanstack/react-query';
import type { HealthResponse } from '../../shared/types.ts';

async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch('/api/health');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<HealthResponse>; // server contract: shared/types.ts
}

export default function App() {
  const { data, error, isPending } = useQuery({ queryKey: ['health'], queryFn: fetchHealth });

  return (
    <main className="mx-auto mt-16 max-w-xl px-4">
      <h1 className="text-2xl font-bold">React + Express Starter</h1>
      {error && <p className="mt-4 text-red-600">API error: {error.message}</p>}
      {isPending && <p className="mt-4">Loading…</p>}
      {data && <pre className="mt-4 rounded-lg bg-gray-100 p-4">{JSON.stringify(data, null, 2)}</pre>}
    </main>
  );
}
