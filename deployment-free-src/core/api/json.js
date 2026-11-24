// JSON response helper shared by the router and handlers (kept apart from router.js to avoid an import cycle).
export const json = (status, value, headers = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
