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

dotenv.config();

const apolloConfig = getApolloConfig();

const app = express();
app.use(authRouter);

const server = new ApolloServer({
  typeDefs,
  resolvers,
  introspection: apolloConfig.introspection,
  // Shutdown is handled below; Apollo's own handler re-raises the signal, which PID 1 ignores.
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
      return { user };
    } catch {
      return {}; // invalid token, no user
    }
  },
});

const SHUTDOWN_TIMEOUT_MS = 5000;

async function start() {
  await server.start();
  server.applyMiddleware({ app });
  const httpServer = app.listen({ port: 4000 }, () =>
    console.log(`🚀 GraphQL ready at http://localhost:4000/graphql`)
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down`);

    // Safety net: never hang past the container stop grace period.
    setTimeout(() => {
      console.error(`Shutdown took longer than ${SHUTDOWN_TIMEOUT_MS} ms, forcing exit`);
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    try {
      // Stop accepting connections, let in-flight requests finish, drop idle keep-alives.
      const closed = new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve()))
      );
      httpServer.closeIdleConnections();
      await closed;
      await server.stop();
      process.exit(0);
    } catch (err) {
      console.error('Error during shutdown', err);
      process.exit(1);
    }
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start();
