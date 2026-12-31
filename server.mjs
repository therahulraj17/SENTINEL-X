import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createOperatorHandler } from './src/operator-http.mjs';

function readConfig() {
  let config;
  try {
    config = JSON.parse(readFileSync('config.local.json', 'utf8'));
  } catch {
    throw new Error('A readable config.local.json containing valid JSON is required.');
  }

  if (config?.host !== '127.0.0.1') {
    throw new Error('Configure host explicitly as 127.0.0.1.');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error('Configure port explicitly as an integer from 0 through 65535.');
  }
  return config;
}

function start({ host, port, audit }) {
  const operator = createOperatorHandler(audit, fileURLToPath(new URL('.', import.meta.url)));
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/health') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"status":"ok"}');
      return;
    }
    operator.handle(request, response).catch(() => {
      if (response.destroyed) return;
      if (response.headersSent) return response.end();
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end('{"error":"Request could not be completed."}');
    });
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;

  server.on('error', (error) => {
    console.error('Listener failed:', error.code);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    const input = createInterface({ input: process.stdin });
    function stop() {
      input.close();
      void operator.stop();
      server.close();
    }
    input.on('line', (line) => {
      if (line.trim() === 'stop') stop();
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log(`Listening on http://${host}:${server.address().port}`);
  });
}

try {
  start(readConfig());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
