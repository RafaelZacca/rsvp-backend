# RSVP Backend

[![CI](https://github.com/RafaelZacca/rsvp-backend/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/RafaelZacca/rsvp-backend/actions/workflows/ci.yml)

A GraphQL backend built with:
- 🚀 Apollo Server (TypeScript)
- 🧠 Hasura (instant GraphQL engine on PostgreSQL)
- 🐘 PostgreSQL (relational database)
- 🔐 Google OAuth for authentication
- 📦 Docker for local infrastructure

## 📁 Project Structure

```bash
rsvp-backend/
├── .github/                   # CI workflow and coverage comparison script
├── apollo/
│   ├── src/                   # Apollo server source code
│   ├── Dockerfile             # Multi-stage image (tsc build, then node dist/index.js)
│   ├── package.json           # Local scripts + dependencies
│   └── .env.example           # Host-mode env (only when running Apollo outside Docker)
├── hasura/
│   ├── migrations/            # Hasura migrations (applied automatically on start)
│   └── metadata/              # Hasura metadata (applied automatically on start)
├── docker-compose.yml         # Postgres + Hasura + Apollo
├── .env.example               # Root env for docker compose (copy to .env)
├── .nvmrc                     # Node version for host-mode development and CI (nvm)
└── README.md
```

## 🚀 Getting Started

You need Docker with Compose v2 (Docker Desktop, or Colima with the `docker` CLI). Node is not required to run the stack.

### 1. Clone the repository and navigate into the project folder

```bash
git clone <repo-url> rsvp-backend
cd rsvp-backend
```

### 2. Create the environment file

```bash
cp .env.example .env
```

The defaults are for local development only and work as they are. The Google OAuth values are only needed for the `/auth/google` login flow (see below).

### 3. Start the whole stack

```bash
docker compose up -d --build --wait
```

`--build` rebuilds the Apollo image from the current source, so a `git pull` is never served from a stale image. `--wait` returns once `postgres`, `hasura` and `apollo` are all healthy, and exits with an error if one of them fails its healthcheck. The first run pulls and builds images, so it takes longer. `docker compose ps` shows the status at any time. The services start in order: Hasura waits for a healthy Postgres, and Apollo waits for a healthy Hasura. Hasura applies the migrations and metadata in `hasura/` on every start, so no Hasura CLI step is needed.

| Service  | URL                                        | Notes                                              |
|----------|--------------------------------------------|----------------------------------------------------|
| Postgres | `localhost:15432`                          | User, password and database from `.env`            |
| Hasura   | `http://localhost:8080`                    | Console and API; admin secret is `HASURA_GRAPHQL_ADMIN_SECRET` in `.env`. API requests need a user JWT (see [How Hasura enforces it](#how-hasura-enforces-it)) |
| Apollo   | `http://localhost:4000/graphql`            | Public GraphQL API; health at `/.well-known/apollo/server-health` |

Postgres and Hasura are published on `127.0.0.1` only, because `.env.example` ships well-known local credentials and the Hasura admin API is protected only by that secret. They are not reachable from other machines on your network. Apollo is published on all interfaces.

The Apollo image runs with `NODE_ENV=production`, which turns introspection and the Apollo landing page off by default. `docker-compose.yml` turns them back on for this local stack with `APOLLO_INTROSPECTION=true` and `APOLLO_LANDING_PAGE=true`.

### 4. Stop or reset

```bash
docker compose down                          # stop; data in the pgdata volume is kept
docker compose down -v && docker compose up -d --build --wait   # wipe the database and start fresh
```

### 5. Run Apollo on the host (optional, for development)

Keep Postgres and Hasura in Docker and run Apollo with Node from [nvm](https://github.com/nvm-sh/nvm):

```bash
docker compose stop apollo
cd apollo
nvm use                  # reads ../.nvmrc (Node 24); run `nvm install` first if needed
cp .env.example .env     # points at http://localhost:8080/v1/graphql
npm ci
npm start
```

Apollo Server will be running at: `http://localhost:4000/graphql`

### Which env file is for what

| File                | Used by                                  |
|---------------------|------------------------------------------|
| `.env` (root)       | `docker compose`, for all three services |
| `apollo/.env`       | Only Apollo on the host (`npm start` in `apollo/`) |

Keep `HASURA_GRAPHQL_ADMIN_SECRET` and `JWT_SECRET` the same in both files. Inside compose, Apollo reaches Hasura at `http://hasura:8080/v1/graphql`; that URL is set in `docker-compose.yml`, not in `.env`.

### Troubleshooting

- **Hasura keeps restarting and its logs say `key "tables" not found` (or no migrations are found).** Hasura reads `hasura/migrations` and `hasura/metadata` through bind mounts. If the clone is in a folder the Docker VM cannot see, the mounts are empty. Colima shares only your home directory by default, and Docker Desktop shares `/Users`. Clone the repo under your home directory (not under `/tmp`), or add the folder to the VM's shared folders.
- **Postgres login fails after changing `.env`.** Postgres creates its user only the first time the `pgdata` volume is initialised. Reset with `docker compose down -v && docker compose up -d --build --wait`.
- **A port is already in use.** Ports `15432`, `8080` and `4000` must be free. Stop the other stack that uses them.

## 🧪 Useful Scripts

Apollo scripts (`apollo/package.json`, run from `apollo/`):

| Script                     | Description                                              |
|----------------------------|----------------------------------------------------------|
| `npm run start`            | Run Apollo server on the host with ts-node               |
| `npm run build`            | Compile TypeScript to `dist/`                            |
| `npm test`                 | Run the unit tests with Node's built-in test runner      |
| `npm run lint`             | Run ESLint with the Prettier check (config in `eslint.config.mjs`) |
| `npm run format`           | Format code using Prettier                               |
| `npm run compose:up`       | Build and start the whole stack and wait until all services are healthy (root `docker-compose.yml`) |
| `npm run compose:down`     | Stop the stack                                           |
| `npm run compose:logs`     | Follow logs from all services                            |
| `npm run compose:reset`    | Stop, wipe volumes, start again and wait until all services are healthy |
| `npm run hasura:console`   | Open the Hasura console with the Hasura CLI (installed separately) |
| `npm run hasura:migrate`   | Apply migrations and metadata by hand with the Hasura CLI |

## ✅ Continuous Integration

Every pull request into `main` and every push to `main` runs the [CI workflow](.github/workflows/ci.yml) in `apollo/`, with Node from `.nvmrc`: `npm ci`, lint with no warnings allowed (`npm run lint -- --max-warnings=0`), the unit tests with Node's built-in coverage, and `npm run build`. It also checks that `docker-compose.yml` is valid and that `.env.example` sets every variable it uses.

On a pull request, the workflow also checks out the base branch, measures its coverage with the same command, and fails if line, branch or function coverage drops by more than 0.1 percentage points ([`.github/scripts/coverage-compare.js`](.github/scripts/coverage-compare.js)). On `main` it only prints the numbers. Node reports coverage only for files the tests load, so a new file that no test imports does not lower the numbers: give it a test that imports it.

## 🔐 Google OAuth Flow

The flow is made for a web app such as [rsvp-web](https://github.com/RafaelZacca/rsvp-web): the browser returns to the app with a one-time code, and the app exchanges that code for a JWT. The token itself never appears in a URL. If you have only this backend, see [Getting a token without the web app](#getting-a-token-without-the-web-app).

1. The web app creates a random `code_verifier`, keeps it, and sends the browser to `/auth/google?code_challenge=<BASE64URL(SHA-256(code_verifier))>`
2. The API sets a short-lived cookie and redirects to Google's sign-in page with a signed `state`, which carries the challenge
3. Google redirects back to `/auth/google/callback`. The server:
   - Checks that the `state` is valid and belongs to this browser, before calling Google
   - Exchanges the authorization code and fetches the user's Google profile
   - Finds the user by Google account id (`users.external_id`), or creates it on the first sign-in. Later sign-ins don't change the stored `username` or `email`
   - Redirects to `<WEB_APP_URL>/auth/callback#code=<one-time code>`
4. The web app sends the code and its `code_verifier` to `POST /auth/token` and gets a **JWT token** with the internal `user.id`, valid for 1 hour

Every sign-in asks Google to show its account chooser (`prompt=select_account`), so that a returning user picks an account instead of silently getting the last one. This doesn't sign anyone out of Google: on a shared device, the previous account can still be picked, normally without a password, until it is signed out of Google there.

### Setup

The stack starts with the placeholder values. To sign in for real, create an OAuth client of type "Web application" in the [Google Cloud console](https://console.cloud.google.com/apis/credentials), add `http://localhost:4000/auth/google/callback` as an authorized redirect URI, and set these in `.env` (or `apollo/.env` on the host):

| Variable               | Value                                                        |
|------------------------|--------------------------------------------------------------|
| `GOOGLE_CLIENT_ID`     | The client's ID                                              |
| `GOOGLE_CLIENT_SECRET` | The client's secret                                          |
| `GOOGLE_REDIRECT_URI`  | The callback URL, exactly as authorized in the Google client |
| `WEB_APP_URL`          | Where the web app is served: an absolute `http` or `https` URL without query, fragment or user info. Default: `http://localhost:5173`. Apollo doesn't start with any other kind of value |

`WEB_APP_URL` is the only place the browser can return to; nothing in a request changes it. Open the web app at exactly that host and port, because `localhost` and `127.0.0.1` are different origins. For rsvp-web:

| How rsvp-web runs           | `WEB_APP_URL`                     |
|-----------------------------|-----------------------------------|
| In Docker                   | `http://localhost:5173` (default) |
| With its development server | `http://localhost:5174`           |

Only one of them works at a time. After changing the value, run `docker compose up -d apollo`, or restart `npm start` if Apollo runs on the host.

Start the sign-in on the same host name as `GOOGLE_REDIRECT_URI`. With the default, use `http://localhost:4000/auth/google`, not `http://127.0.0.1:4000/auth/google`: the cookie belongs to one host name, so the callback would not receive it.

### State and browser binding

A forged callback could sign someone into an account that isn't theirs (login CSRF). Two checks prevent it:

- **The state** is a JWT signed by the API that expires after 10 minutes. It is signed with the same key as access tokens, but neither works as the other. The state has its own audience: the callback requires it, and Apollo refuses a token that has it. Hasura doesn't check the audience; it refuses a state because it carries no Hasura claims.
- **The cookie** (`rsvp_sign_in`: `HttpOnly`, `SameSite=Lax`, 10 minutes, and `Secure` when the redirect URI is `https`) holds a random key, and the state holds that key's SHA-256 hash. The callback accepts a state only from the browser that has its key.

Neither is stored on the server. The callback clears the cookie once the state is accepted, so each sign-in gets one attempt, and starting a second sign-in in the same browser replaces the first.

### Exchanging the code

```
POST /auth/token
Content-Type: application/json

{"code": "<one-time code>", "code_verifier": "<the verifier from step 1>"}
```

The answer is `200 {"token": "..."}`. A code lasts 60 seconds and works once: the first request that presents it spends it, even with a wrong verifier. A code that leaks is useless without the verifier, and a code from someone else's sign-in doesn't match the verifier of the browser it is planted in.

| Status | When |
|--------|------|
| `400` `Invalid or expired sign-in code` | The code is unknown, used or expired, or the verifier is not the one it was issued for |
| `400`, `413` or `415` `Invalid sign-in code request` | The body is not JSON, is larger than 1 kB or lacks a valid `code` or `code_verifier` (43 to 128 characters of `A-Z a-z 0-9 - . _ ~`) |

Browsers may call it only from the origin of `WEB_APP_URL`, without credentials.

Codes are kept in Apollo's memory, so a restart loses the ones from the last 60 seconds (those users sign in again) and **only one Apollo instance is supported**. Running more needs a shared store.

### Errors

If a step fails, the callback redirects to `<WEB_APP_URL>/auth/callback#error=<reason>` and logs the cause on the server:

| Reason | When |
|--------|------|
| `cancelled`   | The user cancelled on Google's page |
| `expired`     | The state is missing, invalid, expired or from another browser, or Google refused the authorization code |
| `unavailable` | Google or Hasura fails or can't be reached (for example, Google rejects the client secret or throttles the request), the profile has no account id or no usable name, or the account can't be created |
| `failed`      | Google reports another error or sends no usable code, or something unexpected goes wrong |

A start without a valid `code_challenge` (43 base64url characters) answers `400` with a JSON body `{ "error": "..." }`.

### Getting a token without the web app

This needs only the backend, set up with a real Google client as described above. Print the address that starts the sign-in:

```bash
VERIFIER=$(openssl rand -hex 32)
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
echo "http://localhost:4000/auth/google?code_challenge=$CHALLENGE"
```

If the web app is running, stop it, or its page may use the code first. Then open the address in a private window, where no service worker left by the web app can answer in its place, and sign in. The browser ends on a page that doesn't load, with `#code=...` in the address bar. Within 60 seconds, in the same terminal:

```bash
curl http://localhost:4000/auth/token -H 'Content-Type: application/json' \
  -d "{\"code\":\"<code>\",\"code_verifier\":\"$VERIFIER\"}"
```

### Using the token

**Authorization header format for GraphQL requests:**

```
Authorization: Bearer <your-token>
```

## 🛡️ Who Can Change What

Mutations act as the signed-in user, identified by the `x-hasura-user-id` claim of the JWT:

- **Events** can be updated or deleted only by the user who created them.
- **RSVPs** are always created for the caller (`createRsvp(event_id, status)` has no `user_id` argument), and can be updated or deleted only by that attendee. The event's creator cannot change other people's RSVPs.
- **Accounts** can be updated (`username`, `email`) or deleted only by their owner. Users are created only through the Google sign-in flow, so there is no `createUser` mutation, and `external_id` is set only by that flow.
- An event that still has RSVPs, or an account that still has events or RSVPs, cannot be deleted. Delete those first.

Errors carry one of these codes in `extensions.code`:

| Code               | When                                                         |
|--------------------|--------------------------------------------------------------|
| `UNAUTHENTICATED`  | No token, an invalid or expired token, or a token without a user id |
| `FORBIDDEN`        | The record is visible to you but belongs to another user (another user's event, or another user's RSVP on your event) |
| `NOT_FOUND`        | No record with that id, or one you can't see (another user's account, or an RSVP on an event you neither attend nor created) |
| `BAD_USER_INPUT`   | A malformed id (ids are UUIDs), `null` for a required field (`title`, `date`, `username`), or another invalid value |
| `CONFLICT`         | The record is still referenced by other records, or the change conflicts with existing data |

### How Hasura enforces it

Apollo checks these rules itself, and Hasura enforces them again. Every GraphQL request reaches Hasura with the caller's own JWT (`Authorization: Bearer …`), so it runs under Hasura's `user` role with the permissions in `hasura/metadata/databases/default/tables/`:

| Table    | The `user` role can read                                   | The `user` role can change                                  |
|----------|------------------------------------------------------------|-------------------------------------------------------------|
| `events` | All events                                                 | Create events (`creator_id` is set from the token); update and delete only events it created |
| `rsvps`  | Its own RSVPs, and the RSVPs on events it created          | Create RSVPs (`user_id` is set from the token); update the `status` of, and delete, only its own RSVPs |
| `users`  | Only its own account (`id`, `username`, `email`, `external_id`) | Update `username` and `email`, and delete, only its own account; it cannot create accounts |

- `users` has no password column: sign-in is Google only, and a migration in `hasura/migrations/default/` dropped the old unused column.
- Requests without a valid JWT get no data from Hasura: there is no anonymous role.
- The admin secret is used only by the sign-in flow (`callHasuraAsAdmin` in `apollo/src/auth.ts`), which runs before the caller has a JWT and has to find or create the account.
- Hasura verifies the tokens Apollo signs, so the `key` in `HASURA_GRAPHQL_JWT_SECRET` must equal `JWT_SECRET`. If they differ, sign-in still works but every GraphQL request answers `UNAUTHENTICATED`, and Apollo logs Hasura's `invalid-jwt` error.

## 📬 Example GraphQL Query

```graphql
query {
  users {
    id
    email
    username
  }
}

mutation {
  createEvent(
    title: "Tech Meetup"
    description: "Open source talk"
    date: "2025-06-01T18:00:00Z"
    location: "Online"
  ) {
    id
    title
  }
}
```

## 📝 License

MIT