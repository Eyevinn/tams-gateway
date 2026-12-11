// A URL that is safe to write to a log: the user name and password are replaced
// by a mask, everything else (scheme, host, port, path) is kept so the log still
// says where the gateway connects. Input that is not a URL is masked entirely
// rather than risk printing a secret.
export const redactUrl = (value: string | URL): string => {
  try {
    const url = new URL(value.toString());
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '***';
  }
};
