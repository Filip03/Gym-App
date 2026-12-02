// Lokalni dev server — pokreće ISTE Lambda handlere na http://localhost:3000.
//
// ZAŠTO, KAD POSTOJI `sam local start-api`
//
// `sam local` diže Docker kontejner po funkciji i treba AWS SAM CLI. Za
// svakodnevni razvoj to je sporo i teško. Ovaj server radi ono što API Gateway
// radi u oblaku — od HTTP zahtjeva napravi Lambda događaj (format 2.0),
// pozove odgovarajući handler po prvom segmentu putanje i vrati odgovor —
// bez Dockera, bez AWS naloga, sa promjenama koda bez builda (tsx).
//
// Pokretanje:  npm run dev        (čita backend/.env.local)

import { createServer } from 'node:http';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';

import { router as training } from '../src/functions/training/handler';
import { router as plans } from '../src/functions/plans/handler';
import { router as leaderboard } from '../src/functions/leaderboard/handler';
import { router as profile } from '../src/functions/profile/handler';
import { router as exercices } from '../src/functions/exercices/handler';
import { router as blog } from '../src/functions/blog/handler';
import { router as news } from '../src/functions/news/handler';
import { router as auth } from '../src/functions/auth/handler';

/** Isto mapiranje kao `Events` u template.yaml. */
const FUNCTIONS = {
  training, plans, leaderboard, profiles: profile, exercices, blog, news, auth
} as const;

const PORT = Number(process.env.PORT ?? 3000);

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const prefix = url.pathname.split('/').filter(Boolean)[0] as keyof typeof FUNCTIONS;
  const fn = FUNCTIONS[prefix];

  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString('utf8');

  const started = Date.now();

  if (!fn) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: { message: `Nema funkcije za /${prefix ?? ''}` } }));
    return;
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k.toLowerCase()] = v;

  const event = {
    version: '2.0',
    routeKey: '$default',
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    queryStringParameters: Object.fromEntries(url.searchParams),
    requestContext: { http: { method: req.method ?? 'GET', path: url.pathname } },
    body: body || undefined,
    isBase64Encoded: false
  } as unknown as APIGatewayProxyEventV2;

  const result = await fn.dispatch(event);

  res.writeHead(result.statusCode ?? 200, result.headers as Record<string, string>);
  res.end(result.body ?? '');

  console.log(`${req.method} ${url.pathname} → ${result.statusCode} (${Date.now() - started} ms) [${prefix}]`);
}).listen(PORT, '0.0.0.0', () => {
  console.log(`GymApp Lambda dev server: http://localhost:${PORT}`);
  console.log(`Supabase: ${process.env.SUPABASE_URL ?? '(SUPABASE_URL nije postavljen — vidi .env.local.example)'}`);
});
