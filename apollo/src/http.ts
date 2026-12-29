import { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';

// An error whose message is safe to show. `cause` is only logged.
export class RequestError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown
  ) {
    super(message);
  }
}

// A RequestError that is answered as JSON, with this HTTP status.
export class HttpError extends RequestError {
  constructor(
    readonly status: number,
    message: string,
    cause?: unknown
  ) {
    super(message, cause);
  }
}

// Express 4 ignores the promise an async handler returns, so a rejection would be unhandled.
// This passes it to `next`, where errorHandler answers it.
export const asyncHandler =
  (
    handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
  ): RequestHandler =>
  (req, res, next) => {
    handler(req, res, next).catch(next);
  };

const detail = (err: unknown): string => {
  if (err instanceof RequestError && err.cause !== undefined) {
    return `${err.message}: ${detail(err.cause)}`;
  }
  // Only the message: error objects from HTTP clients carry request config, including secrets.
  return err instanceof Error ? err.message : String(err);
};

// The path is logged without the query, which can hold codes.
export const logFailure = (req: Request, err: unknown) =>
  console.error(`${req.method} ${req.path} failed: ${detail(err)}`);

// Logs the failure and answers with JSON. Only an HttpError's own message reaches the client;
// anything else is a generic 500.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  logFailure(req, err);
  if (res.headersSent) return next(err);

  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
  } else {
    res.status(500).json({ error: 'Internal server error' });
  }
};
