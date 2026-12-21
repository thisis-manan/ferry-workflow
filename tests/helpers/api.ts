export function authHeaders(json = false): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${process.env.API_TOKEN}`,
  };
  if (json) headers["content-type"] = "application/json";
  return headers;
}
