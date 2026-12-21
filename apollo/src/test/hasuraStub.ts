import http from 'http';
import { AddressInfo } from 'net';

export type HasuraRequest = { query: string; variables?: Record<string, any> };
export type Responder = (body: HasuraRequest) => object;

export type HasuraStub = {
  url: string;
  requests: HasuraRequest[];
  respond: (responder: Responder) => void;
  close: () => Promise<void>;
};

// Minimal stand-in for Hasura's GraphQL endpoint: records every request body and
// answers with whatever the current responder returns.
export const startHasuraStub = async (): Promise<HasuraStub> => {
  const requests: HasuraRequest[] = [];
  let responder: Responder = () => ({ data: {} });

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw) as HasuraRequest;
      requests.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responder(body)));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1/graphql`,
    requests,
    respond: (next) => {
      responder = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
};
