// A private GitHub repository's git remote on a local port, for the tests of
// the tools that fetch: it serves a bare repository over HTTP to requests that
// carry token as actions/checkout sends it, and answers any other with 401.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

// privateRemote returns the server's origin (a run's GITHUB_SERVER_URL) and
// url, the remote's. It serves repository as it is at the call, and closes
// when the test ends.
export async function privateRemote(t, repository, token) {
  // The index git reads a repository's files by, over plain HTTP.
  execFileSync('git', ['-C', repository, 'update-server-info']);
  const authorization = `basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== authorization) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' });
      res.end();
      return;
    }
    const { pathname } = new URL(req.url, 'http://localhost');
    const file = path.join(repository, pathname.replace(/^\/repo\.git\//, ''));
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, url: `${origin}/repo.git` };
}
