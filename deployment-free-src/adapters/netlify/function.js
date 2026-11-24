// What Netlify runs for every /api/* request. All the work is in handler.js.
import { buildNetlifyHandler } from './handler.js';

const handle = buildNetlifyHandler(process.env);

export default async (request, context) => handle(request, { ip: String(context?.ip || '') });

// the API, the home page (so its link preview has absolute tags; with no match Netlify serves index.html), plus the pages search engines and AI assistants read (robots.txt, sitemap.xml, llms.txt, one page per public project and person)
export const config = { path: ['/', '/api/*', '/robots.txt', '/sitemap.xml', '/llms.txt', '/p/*', '/u/*'] };
