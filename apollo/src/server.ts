import { Server } from 'http';
import express from 'express';
import { ApolloServer } from 'apollo-server-express';
import {
  ApolloServerPluginLandingPageDisabled,
  ApolloServerPluginLandingPageLocalDefault,
} from 'apollo-server-core';
import { typeDefs, resolvers } from './schema';
import dotenv from 'dotenv';
import authRouter from './auth';
import jwt from 'jsonwebtoken';
import { getApolloConfig } from './config';
import type { Lifecycle } from './lifecycle';

dotenv.config();

const apolloConfig = getApolloConfig();

const app = express();
app.use(authRouter);

const server = new ApolloServer({
  typeDefs,
  resolvers,
  introspection: apolloConfig.introspection,
  // Shutdown is handled in one place (lifecycle.ts) with explicit exit codes, so Apollo's own
  // signal handler is turned off.
  stopOnTerminationSignals: false,
  plugins: [
    apolloConfig.landingPage
      ? ApolloServerPluginLandingPageLocalDefault()
      : ApolloServerPluginLandingPageDisabled(),
  ],
  context: ({ req }) => {
    const auth = req.headers.authorization || '';
    const token = auth.replace('Bearer ', '');

    if (!token) return {};

    try {
      const user = jwt.verify(token, process.env.JWT_SECRET!);
      return { user, token };
    } catch {
      return {}; // invalid token, no user
    }
  },
});

export async function start(lifecycle: Pick<Lifecycle, 'setStopper'>) {
  await server.start();
  server.applyMiddleware({ app });
  // A listen error (e.g. the port is taken) rejects here and is reported as a startup failure.
  const httpServer = await new Promise<Server>((resolve, reject) => {
    const listening = app.listen({ port: 4000 });
    listening.once('error', reject);
    listening.once('listening', () => {
      // Later server errors are not startup failures: leave them to the process handlers.
      listening.off('error', reject);
      resolve(listening);
    });
  });
  console.log(`🚀 GraphQL ready at http://localhost:4000/graphql`);

  lifecycle.setStopper(async () => {
    // Stop accepting connections, let in-flight requests finish, drop idle keep-alives.
    const closed = new Promise<void>((resolve, reject) =>
      httpServer.close((err) => (err ? reject(err) : resolve()))
    );
    httpServer.closeIdleConnections();
    await closed;
    await server.stop();
  });
}
