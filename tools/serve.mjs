import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/reset-password.html', ['reset-password.html', 'text/html']],
  ['/config.js', ['config.js', 'text/javascript']],
  ['/tenant.js', ['tenant.js','text/javascript']],
  ['/script.js', ['script.js', 'text/javascript']],
  ...['routes.js', 'notifications.js', 'schedule-rules.js', 'views/tasks.js', 'views/zones.js', 'views/management.js', 'views/employees.js', 'views/profile.js', 'views/settings.js', 'views/branch-operations.js']
    .map((name) => ['/' + name, [name, 'text/javascript']]),
  ['/style.css', ['style.css', 'text/css']],
]);

const port = Number(process.argv[2] ?? 8080);
const fixture = process.argv.includes('--fixture', 3);
if (fixture) assets.set('/__fixture.js', ['tests/fixture-sdk.js', 'text/javascript']);
createServer(async (request, response) => {
  const asset = assets.get(request.url.split('?')[0]);
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  if (!asset) {
    response.writeHead(404).end();
    return;
  }

  const [filename, type] = asset;
  try {
    let body = await readFile(new URL('../' + filename, import.meta.url));
    if (fixture && filename === 'index.html') {
      body = body.toString().replace('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2', '/__fixture.js');
    }
    if (fixture && filename === 'tests/fixture-sdk.js') {
      body = 'window.fixtureOperations = window.fixtureSeeded = true;\n' + body.toString();
    }
    response.writeHead(200, {
      'Content-Type': type + '; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(request.method === 'HEAD' ? undefined : body);
  } catch {
    response.writeHead(500).end();
  }
}).listen(port, '127.0.0.1', () => {
  console.log('Детский сад: http://127.0.0.1:' + port);
});
