import { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';

// An error that carries the HTTP status and the message the client may see. `cause` is only
// logged.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly cause?: unknown
  ) {
    super(message);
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
  if (err instanceof HttpError && err.cause !== undefined) {
    return `${err.message}: ${detail(err.cause)}`;
  }
  // Only the message: error objects from HTTP clients carry request config, including secrets.
  return err instanceof Error ? err.message : String(err);
};

// Logs the failure and answers with JSON. Only an HttpError's own message reaches the client;
// anything else is a generic 500.
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  console.error(`${req.method} ${req.path} failed: ${detail(err)}`);
  if (res.headersSent) return next(err);

  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
  } else {
    res.status(500).json({ error: 'Internal server error' });
  }
};
