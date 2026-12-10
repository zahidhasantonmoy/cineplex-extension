export class ApiClientError extends Error {
  constructor(
    message: string,
    public readonly detail: string,
    public readonly status: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string;
    detail?: string;
    code?: string;
  };
  if (!res.ok) {
    throw new ApiClientError(
      data.error ?? `Request failed (${res.status})`,
      data.detail ?? data.error ?? `HTTP ${res.status} from ${path}`,
      res.status,
      data.code ?? `HTTP_${res.status}`
    );
  }
  return data;
}
