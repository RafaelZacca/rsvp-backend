# RSVP Backend

[![CI](https://github.com/RafaelZacca/rsvp-backend/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/RafaelZacca/rsvp-backend/actions/workflows/ci.yml)

A GraphQL backend built with:
- 🚀 Apollo Server (TypeScript)
- 🧠 Hasura (instant GraphQL engine on PostgreSQL)
- 🐘 PostgreSQL (relational database)
- 🔐 Microsoft OAuth for authentication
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

The defaults are for local development only and work as they are. The Microsoft OAuth values are only needed for the `/auth/microsoft` login flow (see below).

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

## 🔐 Microsoft OAuth Flow

1. User hits `/auth/microsoft` endpoint
2. They are redirected to Microsoft login
3. On success, the server:
   - Fetches the user's profile from Microsoft Graph API
   - Upserts the user in Hasura
   - Signs a **JWT token** with the internal `user.id`
4. JWT token is returned for frontend to use

If a step fails, the callback answers with a JSON body `{ "error": "..." }` and logs the cause on the server: `400` when the authorization code is missing, invalid or expired, and `502` when Microsoft or Hasura fails or can't be reached (for example, Microsoft rejects the app's client secret or throttles the request) or the account can't be created.

**Authorization header format for GraphQL requests:**

```
Authorization: Bearer <your-token>
```

## 🛡️ Who Can Change What

Mutations act as the signed-in user, identified by the `x-hasura-user-id` claim of the JWT:

- **Events** can be updated or deleted only by the user who created them.
- **RSVPs** are always created for the caller (`createRsvp(event_id, status)` has no `user_id` argument), and can be updated or deleted only by that attendee. The event's creator cannot change other people's RSVPs.
- **Accounts** can be updated (`username`, `email`) or deleted only by their owner. Users are created only through the Microsoft sign-in flow, so there is no `createUser` mutation, and `external_id` is set only by that flow.
- An event that still has RSVPs, or an account that still has events or RSVPs, cannot be deleted. Delete those first.

Errors carry one of these codes in `extensions.code`:

| Code               | When                                                         |
|--------------------|--------------------------------------------------------------|
| `UNAUTHENTICATED`  | No token, an invalid or expired token, or a token without a user id |
| `FORBIDDEN`        | The record is visible to you but belongs to another user (another user's event, or another user's RSVP on your event) |
| `NOT_FOUND`        | No record with that id, or one you can't see (another user's account, or an RSVP on an event you neither attend nor created) |
| `BAD_USER_INPUT`   | A malformed id (ids are UUIDs), `null` for a required field (`title`, `date`, `username`), a `status` that isn't an allowed answer, an RSVP to your own event, or another invalid value |
| `CONFLICT`         | The record is still referenced by other records, or the change conflicts with existing data, such as a second RSVP to the same event |

### RSVP statuses

| Status     | Meaning          | Can a user set it on their own RSVP? |
|------------|------------------|--------------------------------------|
| `pending`  | Not answered yet | No                                   |
| `accepted` | Going            | Yes                                  |
| `declined` | Not going        | Yes                                  |
| `maybe`    | Undecided        | Yes                                  |

Statuses are exact lowercase strings. Each person has at most one RSVP per event: a second `createRsvp` answers `CONFLICT`, so change the first one with `updateRsvp`. The creator of an event is its host, not a guest, and cannot RSVP to it.

The migration that added these rules (`hasura/migrations/default/*_rsvp_status_and_uniqueness`) **changes and deletes existing RSVPs, and this cannot be undone**:

1. Statuses are lowercased, and whitespace at either end is removed: every Unicode whitespace character, including the non-breaking space, and the zero-width characters U+200B to U+200D, U+2060 and U+FEFF. Any value outside the four, such as `going`, becomes `pending`.
2. RSVPs that people made to their own events are deleted.
3. Several RSVPs from one person to one event are merged into one. It keeps their answer if they agree (`pending` doesn't count as an answer) and becomes `pending` if they don't.

Its down migration removes only the two database constraints. To keep a copy of the old rows, back up the table before starting this version. The backup needs Postgres running, but not Hasura, which applies the migration when it starts. The first command starts only Postgres, and does nothing if it is already running:

```bash
docker compose up -d --wait postgres
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -t public.rsvps' > rsvps-backup.sql < /dev/null
grep "database dump complete" rsvps-backup.sql
```

If `grep` prints nothing, the backup is empty or incomplete: don't continue until it prints the line. Then start this version with `docker compose up -d --build --wait`. If the stack was already running, also run `docker compose restart hasura`, because `up` doesn't restart an unchanged Hasura.

### How Hasura enforces it

Apollo checks these rules itself, and Hasura enforces them again. Every GraphQL request reaches Hasura with the caller's own JWT (`Authorization: Bearer …`), so it runs under Hasura's `user` role with the permissions in `hasura/metadata/databases/default/tables/`:

| Table    | The `user` role can read                                   | The `user` role can change                                  |
|----------|------------------------------------------------------------|-------------------------------------------------------------|
| `events` | All events                                                 | Create events (`creator_id` is set from the token); update and delete only events it created |
| `rsvps`  | Its own RSVPs, and the RSVPs on events it created          | Create RSVPs (`user_id` is set from the token) on events it didn't create; update the `status` of, and delete, only its own RSVPs. It can set `status` only to `accepted`, `declined` or `maybe` |
| `users`  | Only its own account (`id`, `username`, `email`, `external_id`) | Update `username` and `email`, and delete, only its own account; it cannot create accounts |

- `users` has no password column: sign-in is Microsoft only, and a migration in `hasura/migrations/default/` dropped the old unused column.
- Requests without a valid JWT get no data from Hasura: there is no anonymous role.
- The database itself allows only the four statuses and one RSVP per person per event, even with the admin secret.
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