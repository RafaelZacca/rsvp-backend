import http from 'http';
import { AddressInfo } from 'net';

export type HasuraRequest = { query: string; variables?: Record<string, unknown> };
export type Responder = (body: HasuraRequest) => object;

export type HasuraStub = {
  url: string;
  requests: HasuraRequest[];
  // Headers of each request, in the same order as `requests`.
  headers: http.IncomingHttpHeaders[];
  respond: (responder: Responder) => void;
  close: () => Promise<void>;
};

// Minimal stand-in for Hasura's GraphQL endpoint: records every request body and its headers,
// and answers with whatever the current responder returns.
export const startHasuraStub = async (): Promise<HasuraStub> => {
  const requests: HasuraRequest[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  let responder: Responder = () => ({ data: {} });

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      let body: HasuraRequest;
      try {
        body = JSON.parse(raw) as HasuraRequest;
      } catch {
        // Answer like a GraphQL server would, so the calling test fails on its assertions
        // instead of the stub throwing and taking down the test process.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'hasuraStub: request body is not JSON' }] }));
        return;
      }
      requests.push(body);
      headers.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responder(body)));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1/graphql`,
    requests,
    headers,
    respond: (next) => {
      responder = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
};

// Error body in the shape Hasura v2 returns, e.g. hasuraError('data-exception', 'invalid input ...').
export const hasuraError = (code: string, message: string) => ({
  errors: [{ message, extensions: { path: '$', code } }],
});
