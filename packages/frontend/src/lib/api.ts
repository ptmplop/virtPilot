import axios from 'axios';

/** A question that hasn't been answered by now won't be. */
const ANSWER_WITHIN_MS = 30_000;

export const api = axios.create({ baseURL: '' });

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('virtpilotToken');
  if (token) config.headers['Authorization'] = `Bearer ${token}`;
  // Only questions are given up on. Giving up on a change doesn't stop it, and copying or moving a
  // disk can take hours: it would be reported as failed while the server is still at it.
  if (config.method === 'get') config.timeout ||= ANSWER_WITHIN_MS;
  return config;
});

api.interceptors.response.use(
  (r) => r,
  (err) => {
    // While signing in there is no session to have ended: it is the password or the code that is wrong.
    if (err.response?.status === 401 && !err.config?.url?.startsWith('/api/auth/')) {
      localStorage.removeItem('virtpilotToken');
      window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

/** Why a request failed: in the server's own words, or that no answer came to something it may still be doing. */
function whyFailed(err: unknown): string | undefined {
  if (!axios.isAxiosError(err)) return undefined;
  const said: unknown = err.response?.data?.error;
  if (typeof said === 'string' && said.trim()) return said.replace(/^(?:Error|DeviceError): /, '');
  // 502 and 504 are nginx's, for a backend that is restarting or was cut off.
  const unanswered = !err.response || err.response.status === 502 || err.response.status === 504;
  return unanswered && err.config?.method !== 'get'
    ? 'The connection to the server was lost. It may still be working on this, so look before trying again.'
    : undefined;
}

/**
 * The server's own words for a failed request, when it sent any: a VM that
 * won't start because of a passed-through device says which and why, and
 * "Request failed with status code 409" helps nobody.
 */
export const apiErrorMessage = (err: unknown, fallback: string): string => whyFailed(err) ?? fallback;

/** Refused because the storage can't be reached or written to right now. What is on it can only be forgotten. */
export const isStorageAway = (err: unknown): boolean => axios.isAxiosError(err) && err.response?.data?.storageAway === true;

/** Refused only because whoever asked may know better: the same request with `anyway=true` goes ahead. */
export const canGoAnyway = (err: unknown): boolean => axios.isAxiosError(err) && err.response?.data?.anyway === true;

/** The same after what it was, for a message that can come long after the click: "Backup failed: ...". */
export function failureMessage(what: string, err: unknown): string {
  const why = whyFailed(err);
  return why ? `${what}: ${why}` : what;
}

/** That as what a toast.promise says when it fails, for long enough to be read. */
export const failureToast = (what: string) => (err: unknown) => ({ message: failureMessage(what, err), duration: 15_000 });
